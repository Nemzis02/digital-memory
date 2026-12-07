import type { LookupAddress } from 'node:dns';
import { createServer, type Server } from 'node:http';
import type { AddressInfo, LookupFunction } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import { createPublicFetch, createPublicLookup } from './public-fetch.ts';

type Resolve = NonNullable<Parameters<typeof createPublicLookup>[0]>;

/** A resolver that answers every name with the given addresses, in the shape the caller asks for. */
function resolving(addresses: LookupAddress[], asked: string[] = []): Resolve {
  const resolve = (
    hostname: string,
    options: { all?: boolean },
    callback: (error: Error | null, address: unknown, family?: number) => void,
  ) => {
    asked.push(hostname);

    if (options.all === true) {
      callback(null, addresses);
      return;
    }

    callback(null, addresses[0]?.address, addresses[0]?.family);
  };

  return resolve as unknown as Resolve;
}

function look(lookup: LookupFunction, all: boolean): Promise<unknown> {
  return new Promise((resolve, reject) => {
    lookup('page.example', { all }, (error, address) => {
      if (error === null) {
        resolve(address);
      } else {
        reject(error);
      }
    });
  });
}

const PUBLIC: LookupAddress = { address: '93.184.216.34', family: 4 };
const LOOPBACK: LookupAddress = { address: '127.0.0.1', family: 4 };

describe('createPublicLookup', () => {
  it('passes public addresses on, as a list or as one address', async () => {
    const lookup = createPublicLookup(resolving([PUBLIC]));

    await expect(look(lookup, true)).resolves.toStrictEqual([PUBLIC]);
    await expect(look(lookup, false)).resolves.toBe('93.184.216.34');
  });

  it('fails when any address of the name is not public', async () => {
    const refused = 'page.example resolves to an address that is not public';

    await expect(look(createPublicLookup(resolving([LOOPBACK])), false)).rejects.toThrow(refused);
    await expect(look(createPublicLookup(resolving([LOOPBACK])), true)).rejects.toThrow(refused);

    await expect(
      look(createPublicLookup(resolving([PUBLIC, { address: 'fd00::1', family: 6 }])), true),
    ).rejects.toThrow(refused);
  });

  it('passes a resolver error on unchanged', async () => {
    const failing = ((_hostname: string, _options: unknown, callback: (error: Error) => void) => {
      callback(new Error('ENOTFOUND'));
    }) as unknown as Resolve;

    await expect(look(createPublicLookup(failing), true)).rejects.toThrow('ENOTFOUND');
  });
});

describe('createPublicFetch', () => {
  const servers: Server[] = [];

  afterEach(() => {
    for (const server of servers.splice(0)) {
      server.closeAllConnections();
      server.close();
    }
  });

  async function loopbackServer(): Promise<{ port: number; requests: string[] }> {
    const requests: string[] = [];

    const server = createServer((req, res) => {
      requests.push(req.url ?? '');
      res.end('internal');
    });

    servers.push(server);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));

    return { port: (server.address() as AddressInfo).port, requests };
  }

  it('does not connect when the name resolves to a private address at connect time', async () => {
    const { port, requests } = await loopbackServer();
    const asked: string[] = [];
    const guarded = createPublicFetch(resolving([LOOPBACK], asked));

    await expect(guarded(`http://rebind.example:${String(port)}/secret`)).rejects.toThrow();

    expect(asked).toContain('rebind.example');
    expect(requests).toStrictEqual([]);
  });
});
