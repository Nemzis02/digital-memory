import { describe, expect, it, vi } from 'vitest';
import type { Lookup } from '../net/address.ts';
import { createUrlFetcher } from './url.ts';

function page(body: string, init?: ResponseInit & { url?: string }): Response {
  const response = new Response(body, {
    status: init?.status ?? 200,
    headers: init?.headers ?? { 'content-type': 'text/html; charset=utf-8' },
  });

  if (init?.url !== undefined) {
    Object.defineProperty(response, 'url', { value: init.url });
  }

  return response;
}

const PUBLIC: Lookup = () => Promise.resolve([{ address: '93.184.216.34', family: 4 }]);

function redirect(location: string, status = 302): Response {
  return new Response(null, { status, headers: { location } });
}

describe('createUrlFetcher', () => {
  it('sends a timeout and an accept header, and follows no redirect by itself', async () => {
    const impl = vi.fn<typeof fetch>(async () => page('<html><body>hola</body></html>'));

    const fetched = await createUrlFetcher(impl, PUBLIC).fetch('https://example.com/a');

    expect(fetched.url).toBe('https://example.com/a');
    expect(fetched.contentType).toBe('text/html; charset=utf-8');
    expect(new TextDecoder().decode(fetched.body)).toBe('<html><body>hola</body></html>');

    const options = impl.mock.calls[0]?.[1];
    const headers = options?.headers as Record<string, string>;

    expect(options?.redirect).toBe('manual');
    expect(options?.signal).toBeInstanceOf(AbortSignal);
    expect(headers.accept).toContain('text/html');
  });

  it.each([301, 302, 303, 307, 308])('follows a %i redirect', async (status) => {
    const impl = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(redirect('/moved', status))
      .mockResolvedValueOnce(page('done'));

    const fetched = await createUrlFetcher(impl, PUBLIC).fetch('https://example.com/a');

    expect(fetched.url).toBe('https://example.com/moved');
  });

  it('does not follow a location on an answer that is not a redirect', async () => {
    const impl = vi.fn<typeof fetch>(async () =>
      page('here', {
        headers: { location: 'http://169.254.169.254/', 'content-type': 'text/html' },
      }),
    );

    const fetched = await createUrlFetcher(impl, PUBLIC).fetch('https://example.com/a');

    expect(fetched.url).toBe('https://example.com/a');
    expect(impl).toHaveBeenCalledTimes(1);

    const multiple = vi.fn<typeof fetch>(
      async () => new Response(null, { status: 300, headers: { location: '/other' } }),
    );

    await expect(createUrlFetcher(multiple, PUBLIC).fetch('https://example.com/a')).rejects.toThrow(
      /answered 300/,
    );
  });

  it('drops the body of a redirect answer before the next hop', async () => {
    let cancelled = false;

    const body = new ReadableStream<Uint8Array>({
      cancel() {
        cancelled = true;
      },
    });

    const impl = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(new Response(body, { status: 302, headers: { location: '/moved' } }))
      .mockResolvedValueOnce(page('done'));

    await createUrlFetcher(impl, PUBLIC).fetch('https://example.com/a');

    expect(cancelled).toBe(true);
  });

  it('refuses a URL that carries credentials, and keeps them out of the error', async () => {
    const impl = vi.fn<typeof fetch>();
    const fetcher = createUrlFetcher(impl, PUBLIC);

    for (const url of ['https://user:hunter2@example.com/a', 'https://user@example.com/a']) {
      const error = await fetcher.fetch(url).catch((caught: unknown) => caught);

      expect(String(error)).toBe(
        'TypeError: Refusing to fetch a URL that carries a user name or a password',
      );
    }

    expect(impl).not.toHaveBeenCalled();

    const moved = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(redirect('https://user:hunter2@example.com/b'));

    await expect(createUrlFetcher(moved, PUBLIC).fetch('https://example.com/a')).rejects.toThrow(
      /carries a user name or a password/,
    );

    expect(moved).toHaveBeenCalledTimes(1);
  });

  it('follows a redirect hop by hop and reports the last url', async () => {
    const impl = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(redirect('/moved', 301))
      .mockResolvedValueOnce(redirect('https://other.example/final'))
      .mockResolvedValueOnce(page('done'));

    const asked: string[] = [];

    const lookup: Lookup = (hostname) => {
      asked.push(hostname);

      return PUBLIC(hostname);
    };

    const fetched = await createUrlFetcher(impl, lookup).fetch('https://example.com/a');

    expect(fetched.url).toBe('https://other.example/final');
    expect(new TextDecoder().decode(fetched.body)).toBe('done');
    expect(asked).toStrictEqual(['example.com', 'example.com', 'other.example']);

    expect(impl.mock.calls.map(([target]) => (target as URL).href)).toStrictEqual([
      'https://example.com/a',
      'https://example.com/moved',
      'https://other.example/final',
    ]);
  });

  it('refuses a host with a private, loopback or link-local address, and sends nothing', async () => {
    const impl = vi.fn<typeof fetch>();
    const privately: Lookup = () => Promise.resolve([{ address: '10.0.0.7', family: 4 }]);

    const mixed: Lookup = () =>
      Promise.resolve([
        { address: '93.184.216.34', family: 4 },
        { address: '::1', family: 6 },
      ]);

    const nowhere: Lookup = () => Promise.resolve([]);

    for (const [url, lookup] of [
      ['http://169.254.169.254/latest/meta-data/', PUBLIC],
      ['http://127.0.0.1:5432/', PUBLIC],
      ['http://[::1]/', PUBLIC],
      ['https://postgres.internal/', privately],
      ['https://rebind.example/', mixed],
      ['https://nowhere.example/', nowhere],
    ] as const) {
      await expect(createUrlFetcher(impl, lookup).fetch(url)).rejects.toThrow(
        /it is not a public address/,
      );
    }

    expect(impl).not.toHaveBeenCalled();
  });

  it('refuses a redirect from a public page to a private host', async () => {
    const impl = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(redirect('http://169.254.169.254/latest/meta-data/'));

    await expect(createUrlFetcher(impl, PUBLIC).fetch('https://example.com/a')).rejects.toThrow(
      'Refusing to fetch 169.254.169.254: it is not a public address',
    );

    expect(impl).toHaveBeenCalledTimes(1);
  });

  it('refuses a redirect to another scheme', async () => {
    const impl = vi.fn<typeof fetch>().mockResolvedValueOnce(redirect('file:///etc/passwd'));

    await expect(createUrlFetcher(impl, PUBLIC).fetch('https://example.com/a')).rejects.toThrow(
      /Refusing to fetch file:/,
    );
  });

  it('stops after 5 redirects', async () => {
    const impl = vi.fn<typeof fetch>(async () => redirect('/again'));

    await expect(createUrlFetcher(impl, PUBLIC).fetch('https://example.com/a')).rejects.toThrow(
      'https://example.com redirects more than 5 times',
    );

    expect(impl).toHaveBeenCalledTimes(6);
  });

  it('follows exactly 5 redirects', async () => {
    const impl = vi.fn<typeof fetch>();

    for (let hop = 0; hop < 5; hop += 1) {
      impl.mockResolvedValueOnce(redirect('/again'));
    }

    impl.mockResolvedValueOnce(page('done'));

    const fetched = await createUrlFetcher(impl, PUBLIC).fetch('https://example.com/a');

    expect(fetched.url).toBe('https://example.com/again');
  });

  it('treats a redirect status with no location as the answer', async () => {
    const impl = vi.fn<typeof fetch>(async () => new Response(null, { status: 302 }));

    await expect(createUrlFetcher(impl, PUBLIC).fetch('https://example.com/a')).rejects.toThrow(
      /answered 302/,
    );
  });

  it('refuses a non-http scheme before it reaches the network', async () => {
    const impl = vi.fn<typeof fetch>();

    await expect(createUrlFetcher(impl, PUBLIC).fetch('file:///etc/passwd')).rejects.toThrow(
      /Refusing to fetch file:/,
    );

    expect(impl).not.toHaveBeenCalled();
  });

  it('fails on a non-ok status', async () => {
    const impl = vi.fn<typeof fetch>(async () => page('nope', { status: 503, headers: {} }));

    await expect(createUrlFetcher(impl, PUBLIC).fetch('https://example.com/a')).rejects.toThrow(
      /answered 503/,
    );
  });

  it('rejects a body larger than the cap without buffering all of it', async () => {
    const chunk = new Uint8Array(1024 * 1024);
    let sent = 0;

    const stream = new ReadableStream<Uint8Array>({
      pull(controller) {
        sent += 1;
        controller.enqueue(chunk);
      },
      cancel() {
        // The fetcher cancels once the cap is passed; without this the stream never settles.
      },
    });

    const impl = vi.fn<typeof fetch>(
      async () => new Response(stream, { headers: { 'content-type': 'text/html' } }),
    );

    await expect(createUrlFetcher(impl, PUBLIC).fetch('https://example.com/big')).rejects.toThrow(
      /exceeds 5242880 bytes/,
    );

    expect(sent).toBeLessThan(10);
  });

  it('returns an empty body when the response has none', async () => {
    const impl = vi.fn<typeof fetch>(async () => new Response(null, { status: 204 }));

    const fetched = await createUrlFetcher(impl, PUBLIC).fetch('https://example.com/empty');

    expect(fetched.body).toHaveLength(0);
    expect(fetched.contentType).toBe('text/html');
    expect(fetched.url).toBe('https://example.com/empty');
  });
});
