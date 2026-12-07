import { randomUUID, type UUID } from 'node:crypto';
import { request, type IncomingHttpHeaders } from 'node:http';
import type { ForgetRequestInput, ForgetRequests } from '../core/forget/requests.ts';
import type { AccessGrant, OAuthTokens } from '../core/oauth/tokens.ts';
import { SCOPES } from './oauth/scopes.ts';
import { CLIENT_ID, ORIGIN, USER } from './oauth/fixtures.ts';
import type { Caller } from './tools/tool.ts';

// Test data and fakes shared by the MCP tool and server tests; not built or covered.

export const PUBLIC_HOST = new URL(ORIGIN).host;

export const CALLER: Caller = { userId: USER, clientId: CLIENT_ID, scopes: [...SCOPES] };

export const OTHER_USER = '88888888-8888-4888-8888-888888888888' as UUID;

/** Confirmations in memory under the rules of the real store: one take, same user and client, not expired. */
export function fakeForgetRequests(now: () => Date) {
  const rows = new Map<UUID, ForgetRequestInput & { consumed: boolean }>();

  const requests: ForgetRequests = {
    create(input) {
      const id = randomUUID();

      rows.set(id, { ...input, consumed: false });

      return Promise.resolve(id);
    },

    take(id, scope) {
      const row = rows.get(id);

      if (
        row === undefined ||
        row.consumed ||
        (row.expiresAt !== undefined && row.expiresAt <= now()) ||
        !('userId' in scope) ||
        row.userId !== scope.userId ||
        row.clientId !== scope.clientId
      ) {
        return Promise.resolve(undefined);
      }

      row.consumed = true;

      return Promise.resolve([...row.memoryIds]);
    },
  };

  return { requests, rows };
}

export function base64(bytes: readonly number[]): string {
  return Buffer.from(bytes).toString('base64');
}

export const GRANT: AccessGrant = {
  clientId: CLIENT_ID,
  userId: USER,
  scopes: [...SCOPES],
  resource: `${ORIGIN}/mcp`,
};

export const GOOD_TOKEN = 'good-token';
export const READER_TOKEN = 'reader-token';

/** A token store that knows a full token and a read-only token, and counts what it is asked. */
export function fakeTokens() {
  const asked: string[] = [];

  const tokens: Pick<OAuthTokens, 'authenticate'> = {
    authenticate(token) {
      asked.push(token);

      if (token === GOOD_TOKEN) {
        return Promise.resolve(GRANT);
      }

      return Promise.resolve(
        token === READER_TOKEN ? { ...GRANT, scopes: ['memory:read'] } : undefined,
      );
    },
  };

  return { tokens, asked };
}

export const MODERN_META = {
  'io.modelcontextprotocol/protocolVersion': '2026-07-28',
  'io.modelcontextprotocol/clientInfo': { name: 'test', version: '1' },
  'io.modelcontextprotocol/clientCapabilities': {},
};

export type Era = 'legacy' | 'modern';

export interface RpcRequest {
  headers: Record<string, string>;
  body: string;
}

/** One JSON-RPC request as a 2025-era client or a 2026-07-28 client sends it. */
export function rpc(era: Era, method: string, params: Record<string, unknown> = {}): RpcRequest {
  const name = typeof params['name'] === 'string' ? params['name'] : undefined;

  const headers = {
    'content-type': 'application/json',
    accept: 'application/json, text/event-stream',
  };

  if (era === 'legacy') {
    return { headers, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }) };
  }

  return {
    headers: {
      ...headers,
      'mcp-protocol-version': '2026-07-28',
      'mcp-method': method,
      ...(name === undefined ? {} : { 'mcp-name': name }),
    },
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method,
      params: { ...params, _meta: MODERN_META },
    }),
  };
}

export function toolCall(era: Era, name: string, args: Record<string, unknown>): RpcRequest {
  return rpc(era, 'tools/call', { name, arguments: args });
}

interface RpcResult {
  content?: { type: string; text?: string; uri?: string; name?: string }[];
  structuredContent?: unknown;
  isError?: boolean;
  tools?: {
    name: string;
    annotations?: unknown;
    inputSchema?: { type?: string };
    outputSchema?: { type?: string };
  }[];
  [key: string]: unknown;
}

/** The result of the one JSON-RPC answer in an SSE body. */
export function rpcResult(sse: string): RpcResult {
  const data = sse.split('\n').find((line) => line.startsWith('data: '));

  if (data === undefined) {
    throw new Error(`No JSON-RPC answer in: ${sse}`);
  }

  const message = JSON.parse(data.slice('data: '.length)) as { result?: RpcResult };

  if (message.result === undefined) {
    throw new Error(`The answer is not a result: ${data}`);
  }

  return message.result;
}

export interface Sent {
  status: number;
  headers: IncomingHttpHeaders;
  text: string;
}

export interface SendOptions {
  method?: string;
  path?: string;
  headers?: Record<string, string>;
  body?: string;
}

/** One request with a chosen `Host`, which `fetch` does not let a caller set. */
export function send(base: string, options: SendOptions = {}): Promise<Sent> {
  return new Promise((resolve, reject) => {
    const req = request(
      new URL(options.path ?? '/mcp', base),
      { method: options.method ?? 'POST', headers: { host: PUBLIC_HOST, ...options.headers } },
      (res) => {
        const chunks: Buffer[] = [];

        res.on('data', (chunk: Buffer) => chunks.push(chunk));

        res.on('end', () => {
          resolve({
            status: res.statusCode ?? 0,
            headers: res.headers,
            text: Buffer.concat(chunks).toString('utf8'),
          });
        });
      },
    );

    req.on('error', reject);
    req.end(options.body);
  });
}

export function bearer(token: string): Record<string, string> {
  return { authorization: `Bearer ${token}` };
}

/** The request with the bearer token added. */
export function authed(request: RpcRequest, token: string = GOOD_TOKEN): RpcRequest {
  return { headers: { ...request.headers, ...bearer(token) }, body: request.body };
}

export const TOOL_NAMES = [
  'search_memory',
  'list_memories',
  'get_memory',
  'get_file_link',
  'save_memory',
  'forget_memory',
];
