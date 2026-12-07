import { lookup as dnsLookup, type LookupAddress } from 'node:dns';
import type { LookupFunction } from 'node:net';
import { Agent, fetch as undiciFetch } from 'undici';
import { isSpecialUseAddress } from './address.ts';

type Resolve = typeof dnsLookup;

/**
 * A socket lookup that fails when the name resolves to a special-use address. A check before the
 * request is not enough: the name can resolve to another address when the socket connects.
 */
export function createPublicLookup(resolve: Resolve = dnsLookup): LookupFunction {
  return (hostname, options, callback) => {
    resolve(hostname, options, (error, address, family) => {
      if (error !== null) {
        callback(error, address, family);
        return;
      }

      const found: readonly (string | LookupAddress)[] = Array.isArray(address)
        ? address
        : [address];

      const special = found.some((entry) =>
        isSpecialUseAddress(typeof entry === 'string' ? entry : entry.address),
      );

      callback(
        special ? new Error(`${hostname} resolves to an address that is not public`) : null,
        address,
        family,
      );
    });
  };
}

/**
 * A `fetch` that connects to public addresses only. A literal address needs no lookup, so the
 * caller must check a literal itself.
 */
export function createPublicFetch(resolve: Resolve = dnsLookup): typeof fetch {
  const dispatcher = new Agent({ connect: { lookup: createPublicLookup(resolve) } });

  // The types of the undici package and of the global `fetch` are separate declarations of one API.
  const guarded = undiciFetch as unknown as (
    input: Parameters<typeof fetch>[0],
    init: Omit<RequestInit, 'dispatcher'> & { dispatcher: Agent },
  ) => Promise<Response>;

  return (input, init) => guarded(input, { ...init, dispatcher });
}

export const publicFetch = createPublicFetch();
