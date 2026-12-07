import { logger } from '../logging/logger.ts';
import {
  isSpecialUseAddress,
  resolveAddresses,
  systemLookup,
  type Lookup,
} from '../net/address.ts';
import { publicFetch } from '../net/public-fetch.ts';

const log = logger.child({ module: 'pipeline/url' });

const TIMEOUT_MS = 10_000;
const MAX_BYTES = 5 * 1024 * 1024;
const MAX_REDIRECTS = 5;
const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);
const USER_AGENT = 'digital-memory/0.1 (+personal archive bot)';

export interface FetchedPage {
  url: string;
  contentType: string;
  body: Uint8Array;
}

export interface UrlFetcher {
  fetch(url: string): Promise<FetchedPage>;
}

/** Buffers the stream and cancels it once the size passes the cap. */
export async function readCapped(
  body: ReadableStream<Uint8Array>,
  maxBytes: number,
): Promise<Uint8Array> {
  const chunks: Uint8Array[] = [];
  let size = 0;

  const reader = body.getReader();

  for (;;) {
    const { done, value } = await reader.read();

    if (done) {
      break;
    }

    size += value.byteLength;

    if (size > maxBytes) {
      await reader.cancel();
      throw new Error(`Body exceeds ${String(maxBytes)} bytes`);
    }

    chunks.push(value);
  }

  const merged = new Uint8Array(size);
  let offset = 0;

  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.byteLength;
  }

  return merged;
}

async function requirePublic(target: URL, lookup: Lookup): Promise<void> {
  if (target.protocol !== 'http:' && target.protocol !== 'https:') {
    throw new TypeError(`Refusing to fetch ${target.protocol}`);
  }

  // `fetch` refuses such a URL with an error that quotes it, and the error goes to the log.
  if (target.username !== '' || target.password !== '') {
    throw new TypeError('Refusing to fetch a URL that carries a user name or a password');
  }

  const addresses = await resolveAddresses(target.hostname, lookup);

  if (addresses.length === 0 || addresses.some(({ address }) => isSpecialUseAddress(address))) {
    throw new Error(`Refusing to fetch ${target.host}: it is not a public address`);
  }
}

export function createUrlFetcher(
  impl: typeof fetch = publicFetch,
  lookup: Lookup = systemLookup,
): UrlFetcher {
  return {
    async fetch(url) {
      const signal = AbortSignal.timeout(TIMEOUT_MS);
      let target = new URL(url);

      // A saved link can come from a model that read untrusted text, and a public page can
      // redirect to a private host, so each hop is checked before the request goes out. This
      // check covers a literal address; `publicFetch` covers a name when the socket connects.
      for (let hop = 0; ; hop += 1) {
        await requirePublic(target, lookup);

        const response = await impl(target, {
          redirect: 'manual',
          signal,
          headers: {
            accept: 'text/html,application/xhtml+xml,text/plain',
            'user-agent': USER_AGENT,
          },
        });

        const location = REDIRECT_STATUSES.has(response.status)
          ? response.headers.get('location')
          : null;

        if (location !== null) {
          await response.body?.cancel();

          if (hop === MAX_REDIRECTS) {
            throw new Error(`${target.origin} redirects more than ${String(MAX_REDIRECTS)} times`);
          }

          target = new URL(location, target);
          continue;
        }

        if (!response.ok) {
          throw new Error(`${target.origin} answered ${String(response.status)}`);
        }

        const body =
          response.body === null ? new Uint8Array() : await readCapped(response.body, MAX_BYTES);

        log.debug('fetched', { host: target.host, bytes: body.byteLength });

        return {
          url: target.href,
          contentType: response.headers.get('content-type') ?? 'text/html',
          body,
        };
      }
    },
  };
}
