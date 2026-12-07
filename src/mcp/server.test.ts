import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  dentist,
  fakeStorage,
  memoryFakes,
  tapas,
  type FakeOptions,
} from '../core/agent/fixtures.ts';
import type { IngestionPipeline } from '../core/pipeline/graph.ts';
import type { TurnIdentity, TurnOutcome } from '../core/telemetry/attributes.ts';
import type { traceTurn } from '../core/telemetry/telemetry.ts';
import { createMcpFiles } from './files.ts';
import {
  GOOD_TOKEN,
  GRANT,
  READER_TOKEN,
  TOOL_NAMES,
  authed,
  bearer,
  fakeForgetRequests,
  fakeTokens,
  rpc,
  rpcResult,
  send,
  toolCall,
  type Era,
  type RpcRequest,
} from './fixtures.ts';
import { createBearerCheck } from './oauth/bearer.ts';
import { CLIENT_ID, ORIGIN, USER, serving, type Serving } from './oauth/fixtures.ts';
import {
  NO_SCOPE,
  SMALL_BODY_BYTES,
  TOOL_FAILED,
  authInfo,
  createMcpEndpoint,
  maxBodyBytes,
  mcpRoutes,
} from './server.ts';

const ERAS: Era[] = ['legacy', 'modern'];

const NOW = new Date('2026-11-16T12:00:00Z');

const CHALLENGE = 'resource_metadata="https://memory.example/.well-known/oauth-protected-resource"';

interface EndpointOptions extends FakeOptions {
  pipeline?: Pick<IngestionPipeline, 'ingest'>;
  keepAliveMs?: number;
  realTrace?: boolean;
}

function endpoint(options: EndpointOptions = {}) {
  const fakes = memoryFakes(options);
  const forget = fakeForgetRequests(() => NOW);
  const { storage, presigned } = fakeStorage();
  const turns: { identity: TurnIdentity; outcomes: TurnOutcome[] }[] = [];

  const trace: typeof traceTurn = (identity, run) => {
    const outcomes: TurnOutcome[] = [];

    turns.push({ identity, outcomes });

    return run((outcome) => {
      outcomes.push(outcome);
    });
  };

  const handler = createMcpEndpoint({
    store: fakes.store,
    embeddings: fakes.embeddings,
    pipeline: options.pipeline ?? fakes.pipeline,
    storage,
    files: createMcpFiles(),
    forgetRequests: forget.requests,
    presignTtlSeconds: 600,
    maxFileBytes: 1024,
    now: () => NOW,
    ...(options.keepAliveMs === undefined ? {} : { keepAliveMs: options.keepAliveMs }),
    ...(options.realTrace === true ? {} : { trace }),
  });

  async function post(request: RpcRequest, auth = authInfo(GRANT)): Promise<Response> {
    return handler.fetch(
      new Request(`${ORIGIN}/mcp`, {
        method: 'POST',
        headers: request.headers,
        body: request.body,
      }),
      { authInfo: auth },
    );
  }

  return { ...fakes, handler, turns, rows: forget.rows, presigned, post };
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe('createMcpEndpoint', () => {
  it('answers a 2025-era initialize with no session', async () => {
    const response = await endpoint().post(
      rpc('legacy', 'initialize', {
        protocolVersion: '2025-06-18',
        capabilities: {},
        clientInfo: { name: 'test', version: '1' },
      }),
    );

    expect(response.status).toBe(200);
    expect(response.headers.get('mcp-session-id')).toBeNull();

    expect(rpcResult(await response.text())).toMatchObject({
      protocolVersion: '2025-06-18',
      serverInfo: { name: 'digital-memory' },
    });
  });

  it.each(ERAS)('lists the six tools with schemas and annotations (%s)', async (era) => {
    const response = await endpoint().post(rpc(era, 'tools/list'));
    const tools = rpcResult(await response.text()).tools ?? [];

    expect(tools.map((tool) => tool.name)).toStrictEqual(TOOL_NAMES);

    for (const tool of tools) {
      expect(tool.inputSchema?.type).toBe('object');
      expect(tool.outputSchema?.type).toBe('object');
    }

    const readOnly = { readOnlyHint: true, destructiveHint: false, openWorldHint: false };

    expect(tools.map((tool) => tool.annotations)).toStrictEqual([
      readOnly,
      readOnly,
      readOnly,
      readOnly,
      { readOnlyHint: false, destructiveHint: false, openWorldHint: true },
      { readOnlyHint: false, destructiveHint: true, openWorldHint: false },
    ]);
  });

  it('refuses an argument it does not know, and says which one', async () => {
    const box = endpoint();

    const response = await box.post(
      toolCall('legacy', 'search_memory', { query: 'dentist', event_after: '2026-10-21' }),
    );

    const result = rpcResult(await response.text());

    expect(result.isError).toBe(true);
    expect(result.content?.[0]?.text).toContain('event_after');
    expect(box.searches).toStrictEqual([]);
  });

  it.each(ERAS)('returns the output as structured content and as JSON text (%s)', async (era) => {
    const box = endpoint();
    const response = await box.post(toolCall(era, 'get_memory', { id: dentist.id }));
    const result = rpcResult(await response.text());

    expect(response.headers.get('content-type')).toBe('text/event-stream');
    expect(result.isError).toBeUndefined();
    expect(result.structuredContent).toMatchObject({ memory: { id: dentist.id, has_file: true } });

    expect(result.content).toStrictEqual([
      { type: 'text', text: JSON.stringify(result.structuredContent) },
    ]);

    expect(box.turns).toStrictEqual([
      {
        identity: { source: 'mcp', chatRef: CLIENT_ID, userRef: USER, tool: 'get_memory' },
        outcomes: ['answer'],
      },
    ]);
  });

  it('adds a resource link to a file link, signed for the configured lifetime', async () => {
    const box = endpoint();
    const response = await box.post(toolCall('legacy', 'get_file_link', { id: dentist.id }));
    const result = rpcResult(await response.text());
    const url = 'https://signed.example/photos/2026/10/dentist.jpg';

    expect(result.structuredContent).toStrictEqual({ url, expires_at: '2026-11-16T12:10:00.000Z' });
    expect(box.presigned).toStrictEqual([{ key: 'photos/2026/10/dentist.jpg', expiresIn: 600 }]);

    expect(result.content).toStrictEqual([
      { type: 'text', text: JSON.stringify(result.structuredContent) },
      { type: 'resource_link', uri: url, name: 'file' },
    ]);
  });

  it('puts the forget listing before the JSON, and keeps the caller on the request', async () => {
    const box = endpoint();
    const response = await box.post(toolCall('legacy', 'forget_memory', { ids: [tapas.id] }));
    const result = rpcResult(await response.text());

    expect(result.content).toStrictEqual([
      { type: 'text', text: 'Forget this memory?\n2026-10-01 · Tapas bar on Calle Ruzafa' },
      { type: 'text', text: JSON.stringify(result.structuredContent) },
    ]);

    expect([...box.rows.values()]).toMatchObject([
      {
        userId: USER,
        clientId: CLIENT_ID,
        memoryIds: [tapas.id],
        expiresAt: new Date('2026-11-16T12:05:00Z'),
      },
    ]);

    expect(box.turns[0]?.outcomes).toStrictEqual(['forget']);
  });

  it('answers a tool error as an error result with no structured content', async () => {
    const box = endpoint({ parents: [] });
    const response = await box.post(toolCall('legacy', 'get_memory', { id: dentist.id }));

    expect(rpcResult(await response.text())).toStrictEqual({
      content: [{ type: 'text', text: 'not found' }],
      isError: true,
    });

    expect(box.turns[0]?.outcomes).toStrictEqual(['error']);
  });

  it('refuses a tool whose scope the caller lacks, and runs nothing', async () => {
    const box = endpoint();
    const refused = { content: [{ type: 'text', text: NO_SCOPE }], isError: true };
    const save = toolCall('legacy', 'save_memory', { text: 'keep' });
    const reader = authInfo({ ...GRANT, scopes: ['memory:read'] });

    expect(rpcResult(await (await box.post(save, reader)).text())).toStrictEqual(refused);

    const anonymous = await box.handler.fetch(
      new Request(`${ORIGIN}/mcp`, { method: 'POST', headers: save.headers, body: save.body }),
    );

    expect(rpcResult(await anonymous.text())).toStrictEqual(refused);

    const noUser = await box.post(save, { token: '', clientId: CLIENT_ID, scopes: GRANT.scopes });

    expect(rpcResult(await noUser.text())).toStrictEqual(refused);
    expect(box.ingested).toStrictEqual([]);
    expect(box.turns).toStrictEqual([]);

    const read = await box.post(toolCall('legacy', 'get_memory', { id: dentist.id }), reader);

    expect(rpcResult(await read.text()).isError).toBeUndefined();
  });

  it('hides the message of an internal failure and records an error', async () => {
    const stderr = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);

    const box = endpoint({
      pipeline: { ingest: () => Promise.reject(new Error('connect to db.internal:5432 failed')) },
    });

    const response = await box.post(toolCall('legacy', 'save_memory', { text: 'keep' }));
    const text = await response.text();

    expect(rpcResult(text)).toStrictEqual({
      content: [{ type: 'text', text: TOOL_FAILED }],
      isError: true,
    });

    expect(text).not.toContain('db.internal');
    expect(box.turns[0]?.outcomes).toStrictEqual(['error']);
    expect(String(stderr.mock.calls[0]?.[0])).toContain('"tool":"save_memory"');
  });

  it('carries no token to the tools', () => {
    expect(authInfo(GRANT)).toStrictEqual({
      token: '',
      clientId: CLIENT_ID,
      scopes: GRANT.scopes,
      extra: { userId: USER },
    });
  });

  it.each(ERAS)('sends a keepalive comment while a slow save runs (%s)', async (era) => {
    // The save lasts 20 intervals, so one late timer does not remove every comment.
    const box = endpoint({ ingestMs: 400, keepAliveMs: 20 });
    const response = await box.post(toolCall(era, 'save_memory', { text: 'keep' }));
    const text = await response.text();

    expect(text.startsWith(': keepalive\n\n')).toBe(true);

    expect(rpcResult(text).structuredContent).toMatchObject({
      summary: 'Tapas bar on Calle Ruzafa',
    });

    expect(box.turns[0]?.outcomes).toStrictEqual(['saved']);
  });
});

describe('mcpRoutes', () => {
  const servers: Serving[] = [];

  afterEach(async () => {
    await Promise.all(servers.splice(0).map((server) => server.close()));
  });

  async function harness(options: { maxBodyBytes?: number } & EndpointOptions = {}) {
    const box = endpoint({ realTrace: true, ...options });
    const { tokens, asked } = fakeTokens();
    const fetched = vi.spyOn(box.handler, 'fetch');

    const server = await serving(
      mcpRoutes({
        origin: ORIGIN,
        bearer: createBearerCheck({ origin: ORIGIN, tokens }),
        handler: box.handler,
        maxBodyBytes: options.maxBodyBytes ?? maxBodyBytes(1024),
      }),
    );

    servers.push(server);

    return { ...box, base: server.base, asked, fetched };
  }

  it.each(ERAS)('serves a tool call with a good token (%s)', async (era) => {
    const box = await harness();
    const list = await send(box.base, authed(rpc(era, 'tools/list')));

    expect(list.status).toBe(200);
    expect(rpcResult(list.text).tools?.map((tool) => tool.name)).toStrictEqual(TOOL_NAMES);

    const forget = await send(
      box.base,
      authed(toolCall(era, 'forget_memory', { ids: [tapas.id] })),
    );

    expect(rpcResult(forget.text).isError).toBeUndefined();
    expect([...box.rows.values()]).toMatchObject([{ userId: USER, clientId: CLIENT_ID }]);
  });

  it('answers 401 with the challenge when there is no token, and reads no body', async () => {
    const box = await harness({ maxBodyBytes: 10 });
    const sent = await send(box.base, rpc('legacy', 'tools/list'));

    expect(sent.status).toBe(401);
    expect(sent.headers['www-authenticate']).toBe(`Bearer ${CHALLENGE}`);

    expect(JSON.parse(sent.text)).toStrictEqual({
      error_description: 'A bearer token is required.',
    });

    expect(box.asked).toStrictEqual([]);
    expect(box.fetched).not.toHaveBeenCalled();
  });

  it('answers 401 with invalid_token for a token it does not know', async () => {
    vi.spyOn(process.stderr, 'write').mockImplementation(() => true);

    const box = await harness();
    const sent = await send(box.base, authed(rpc('legacy', 'tools/list'), 'unknown'));

    expect(sent.status).toBe(401);
    expect(sent.headers['www-authenticate']).toBe(`Bearer error="invalid_token", ${CHALLENGE}`);
    expect(box.fetched).not.toHaveBeenCalled();
  });

  it('answers 403 to a foreign Origin before it looks at the token', async () => {
    const box = await harness();
    const request = authed(rpc('legacy', 'tools/list'));

    for (const origin of ['https://evil.example', 'null', `${ORIGIN}.evil.example`]) {
      const sent = await send(box.base, { ...request, headers: { ...request.headers, origin } });

      expect(sent.status).toBe(403);
      expect(sent.headers['www-authenticate']).toBeUndefined();
    }

    expect(box.asked).toStrictEqual([]);
    expect(box.fetched).not.toHaveBeenCalled();

    const own = await send(box.base, {
      ...request,
      headers: { ...request.headers, origin: ORIGIN },
    });

    expect(own.status).toBe(200);
  });

  it('answers 403 to a Host that is not the public host', async () => {
    const box = await harness();
    const request = authed(rpc('legacy', 'tools/list'));

    for (const host of [
      'evil.example',
      'memory.example:8080',
      'memory.example:80',
      'localhost',
      'memory.example@evil.example',
      'evil.example/memory.example',
      'memory.example/',
      'memory.example evil.example',
    ]) {
      const sent = await send(box.base, { ...request, headers: { ...request.headers, host } });

      expect(sent.status, host).toBe(403);
    }

    expect(box.asked).toStrictEqual([]);

    for (const host of ['MEMORY.example', 'memory.example:443']) {
      const sent = await send(box.base, { ...request, headers: { ...request.headers, host } });

      expect(sent.status, host).toBe(200);
    }
  });

  it.each(ERAS)('answers 403 insufficient_scope and runs no tool (%s)', async (era) => {
    const box = await harness();

    const sent = await send(
      box.base,
      authed(toolCall(era, 'forget_memory', { ids: [tapas.id] }), READER_TOKEN),
    );

    expect(sent.status).toBe(403);

    expect(sent.headers['www-authenticate']).toBe(
      `Bearer error="insufficient_scope", scope="memory:delete", ${CHALLENGE}`,
    );

    expect(box.fetched).not.toHaveBeenCalled();
    expect(box.rows.size).toBe(0);

    const read = await send(
      box.base,
      authed(toolCall(era, 'get_memory', { id: dentist.id }), READER_TOKEN),
    );

    expect(read.status).toBe(200);
  });

  it('checks the tool in the body when the header names a tool that needs less', async () => {
    const box = await harness();
    const call = toolCall('modern', 'save_memory', { text: 'keep' });

    const sent = await send(box.base, {
      headers: { ...call.headers, 'mcp-name': 'get_memory', ...bearer(READER_TOKEN) },
      body: call.body,
    });

    expect(sent.status).toBe(403);
    expect(sent.headers['www-authenticate']).toContain('scope="memory:write"');
    expect(box.ingested).toStrictEqual([]);
  });

  it('checks the tool in the header when the body names a tool that needs less', async () => {
    const box = await harness();
    const call = toolCall('legacy', 'get_memory', { id: dentist.id });

    const sent = await send(box.base, {
      headers: {
        ...call.headers,
        'mcp-method': 'tools/call',
        'mcp-name': 'forget_memory',
        ...bearer(READER_TOKEN),
      },
      body: call.body,
    });

    expect(sent.status).toBe(403);
    expect(sent.headers['www-authenticate']).toContain('scope="memory:delete"');
    expect(box.fetched).not.toHaveBeenCalled();
  });

  it.each(['GET', 'DELETE'])('answers 405 to %s', async (method) => {
    const box = await harness();
    const sent = await send(box.base, { method, headers: bearer(GOOD_TOKEN) });

    expect(sent.status).toBe(405);
    expect(sent.headers.allow).toBe('POST');
    expect(box.asked).toStrictEqual([]);
  });

  it('answers 413 to a body over the limit, declared or not', async () => {
    const request = authed(toolCall('legacy', 'save_memory', { text: 'x'.repeat(200) }));
    const box = await harness({ maxBodyBytes: request.body.length - 1 });
    const declared = await send(box.base, request);

    const chunked = await send(box.base, {
      ...request,
      headers: { ...request.headers, 'transfer-encoding': 'chunked' },
    });

    expect(declared.status).toBe(413);
    expect(chunked.status).toBe(413);
    expect(box.fetched).not.toHaveBeenCalled();
    expect(box.ingested).toStrictEqual([]);
  });

  it('accepts a body of exactly the limit', async () => {
    const request = authed(toolCall('legacy', 'save_memory', { text: 'x'.repeat(200) }));
    const box = await harness({ maxBodyBytes: request.body.length });

    expect((await send(box.base, request)).status).toBe(200);
    expect(box.ingested).toHaveLength(1);
  });

  it('gives a token that cannot save the small body limit only', async () => {
    const box = await harness({ maxBodyBytes: SMALL_BODY_BYTES * 4 });

    const call = toolCall('legacy', 'get_memory', {
      id: dentist.id,
      pad: 'x'.repeat(SMALL_BODY_BYTES),
    });

    expect(call.body.length).toBeGreaterThan(SMALL_BODY_BYTES);
    expect((await send(box.base, authed(call, READER_TOKEN))).status).toBe(413);
    expect(box.fetched).not.toHaveBeenCalled();
    expect((await send(box.base, authed(call))).status).toBe(200);

    const small = toolCall('legacy', 'get_memory', { id: dentist.id });

    expect((await send(box.base, authed(small, READER_TOKEN))).status).toBe(200);
    expect(SMALL_BODY_BYTES).toBe(65_536);
  });

  it('passes a body of JSON null to the handler, which refuses it as a request', async () => {
    const box = await harness();
    const request = authed(rpc('legacy', 'tools/list'));
    const sent = await send(box.base, { ...request, body: 'null' });

    expect(sent.status).toBe(400);
    expect((JSON.parse(sent.text) as { error: { code: number } }).error.code).toBe(-32600);
    expect(box.fetched).toHaveBeenCalledTimes(1);
  });

  it('answers 400 with a JSON-RPC parse error to a body that is not JSON', async () => {
    const box = await harness();
    const request = authed(rpc('legacy', 'tools/list'));
    const sent = await send(box.base, { ...request, body: '{"jsonrpc":' });

    expect(sent.status).toBe(400);

    expect(JSON.parse(sent.text)).toStrictEqual({
      jsonrpc: '2.0',
      error: { code: -32700, message: 'Parse error' },
      id: null,
    });

    expect(box.fetched).not.toHaveBeenCalled();
  });

  it('sizes the body limit for the largest file in base64', () => {
    expect(maxBodyBytes(10_485_760)).toBe(13_981_016 + 65_536);
  });
});
