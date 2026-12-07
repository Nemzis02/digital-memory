import { request } from 'node:http';
import type { Server } from 'node:http';
import { afterEach, describe, expect, it } from 'vitest';
import { closeServer, createHttpServer, listenOn, readBody } from './server.ts';

const LIMIT = 16;

describe('readBody', () => {
  const servers: Server[] = [];

  afterEach(async () => {
    await Promise.all(servers.splice(0).map((server) => closeServer(server)));
  });

  /** A server that answers 204 with what it read, or 413 when the body passed the limit. */
  async function reading() {
    const bodies: (string | undefined)[] = [];

    const server = createHttpServer([
      {
        method: 'POST',
        path: '/b',
        async handle(req, res) {
          const body = await readBody(req, LIMIT);

          bodies.push(body?.toString());
          req.resume();
          res.writeHead(body === undefined ? 413 : 204).end();
        },
      },
    ]);

    servers.push(server);

    return { port: await listenOn(server, 0), bodies };
  }

  function post(port: number, headers: Record<string, string>, chunks: string[], end = true) {
    return new Promise<number>((resolve, reject) => {
      const req = request(
        { port, host: '127.0.0.1', path: '/b', method: 'POST', headers },
        (res) => {
          res.resume();
          resolve(res.statusCode ?? 0);

          if (!end) {
            req.destroy();
          }
        },
      );

      req.on('error', reject);

      for (const chunk of chunks) {
        req.write(chunk);
      }

      if (end) {
        req.end();
      } else {
        req.flushHeaders();
      }
    });
  }

  it('returns a body of exactly the limit, and an empty body', async () => {
    const { port, bodies } = await reading();

    expect(await post(port, {}, ['x'.repeat(LIMIT)])).toBe(204);
    expect(await post(port, {}, [])).toBe(204);
    expect(bodies).toStrictEqual(['x'.repeat(LIMIT), '']);
  });

  it('refuses a body that passes the limit in a stream with no declared length', async () => {
    const { port, bodies } = await reading();
    const chunked = { 'transfer-encoding': 'chunked' };

    expect(await post(port, chunked, ['x'.repeat(LIMIT), 'y'])).toBe(413);
    expect(await post(port, chunked, ['x'.repeat(LIMIT - 1), 'y'])).toBe(204);
    expect(bodies).toStrictEqual([undefined, `${'x'.repeat(LIMIT - 1)}y`]);
  });

  it('refuses a declared length over the limit before the body arrives', async () => {
    const { port, bodies } = await reading();

    // The client sends the header and no body, so only the declared length can give the answer.
    const status = await post(port, { 'content-length': String(LIMIT + 1) }, [], false);

    expect(status).toBe(413);
    expect(bodies).toStrictEqual([undefined]);
  });

  it('gives nothing when the client goes away in the middle of the body', async () => {
    const { port, bodies } = await reading();

    await new Promise<void>((resolve) => {
      const req = request({
        port,
        host: '127.0.0.1',
        path: '/b',
        method: 'POST',
        headers: { 'content-length': String(LIMIT) },
      });

      req.on('error', () => {
        resolve();
      });

      req.write('half', () => {
        req.destroy();
      });

      req.on('close', () => {
        resolve();
      });
    });

    await expect.poll(() => bodies).toStrictEqual([undefined]);
  });
});
