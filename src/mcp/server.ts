import type { UUID } from 'node:crypto';
import { toNodeHandler, type NodeIncomingMessageLike } from '@modelcontextprotocol/node';
import {
  createMcpHandler,
  McpServer,
  type AuthInfo,
  type CallToolResult,
  type McpHttpHandler,
} from '@modelcontextprotocol/server';
import type { ForgetRequests } from '../core/forget/requests.ts';
import type { Embeddings } from '../core/llm/embeddings.ts';
import { logger } from '../core/logging/logger.ts';
import type { AccessGrant } from '../core/oauth/tokens.ts';
import type { IngestionPipeline } from '../core/pipeline/graph.ts';
import type { ObjectStorage } from '../core/storage/object-storage.ts';
import { traceTurn } from '../core/telemetry/telemetry.ts';
import type { VectorStore } from '../core/vector/vector-store.ts';
import { finish, oneHeader, readBody, type HttpRoute } from '../http/server.ts';
import type { McpFiles } from './files.ts';
import {
  sendChallenge,
  toolCallsFromBody,
  toolCallsFromHeaders,
  type BearerCheck,
} from './oauth/bearer.ts';
import { sendJson } from './oauth/browser.ts';
import { MCP_PATH } from './oauth/metadata.ts';
import { TOOL_SCOPES, type Scope } from './oauth/scopes.ts';
import { getFileLinkTool } from './tools/file-link.ts';
import { forgetMemoryTool } from './tools/forget.ts';
import { base64Length, saveMemoryTool } from './tools/save.ts';
import { getMemoryTool, listMemoriesTool, searchMemoryTool } from './tools/search.ts';
import type { Caller, McpTool, ToolSuccess } from './tools/tool.ts';

const log = logger.child({ module: 'mcp' });

export const KEEP_ALIVE_MS = 15_000;

export const NO_SCOPE = 'The token does not have the scope for this tool.';
export const TOOL_FAILED = 'The tool failed. The cause is in the server log.';

// The JSON-RPC envelope and the other arguments of a save, around the base64 of the file. It is
// also the limit for a token that cannot save, because only a save carries a file.
export const SMALL_BODY_BYTES = 64 * 1024;

/** The largest `POST /mcp` body: a file of `maxFileBytes` in base64, inside one tool call. */
export function maxBodyBytes(maxFileBytes: number): number {
  return base64Length(maxFileBytes) + SMALL_BODY_BYTES;
}

export interface McpEndpointDeps {
  store: VectorStore;
  embeddings: Embeddings;
  pipeline: Pick<IngestionPipeline, 'ingest'>;
  storage: ObjectStorage;
  files: Pick<McpFiles, 'hold'>;
  forgetRequests: ForgetRequests;
  presignTtlSeconds: number;
  maxFileBytes: number;
  keepAliveMs?: number;
  trace?: typeof traceTurn;
  now?: () => Date;
}

/** The grant as the SDK carries it to the tools. */
export function authInfo(grant: AccessGrant): AuthInfo {
  return {
    // The tools need no token, so the secret stops at the bearer check.
    token: '',
    clientId: grant.clientId,
    scopes: [...grant.scopes],
    extra: { userId: grant.userId },
  };
}

function callerOf(auth: AuthInfo | undefined): Caller | undefined {
  const userId = auth?.extra?.['userId'];

  if (auth === undefined || typeof userId !== 'string') {
    return undefined;
  }

  return { userId: userId as UUID, clientId: auth.clientId, scopes: auth.scopes };
}

function failure(text: string): CallToolResult {
  return { content: [{ type: 'text', text }], isError: true };
}

function success<O>(result: ToolSuccess<O>): CallToolResult {
  const { text, link } = result;

  return {
    content: [
      ...(text === undefined ? [] : [{ type: 'text' as const, text }]),
      { type: 'text', text: JSON.stringify(result.output) },
      ...(link === undefined ? [] : [{ type: 'resource_link' as const, ...link }]),
    ],
    structuredContent: result.output,
  };
}

export function createMcpEndpoint(deps: McpEndpointDeps): McpHttpHandler {
  const trace = deps.trace ?? traceTurn;
  const { store, storage, now } = deps;
  const clock = now === undefined ? {} : { now };

  const search = searchMemoryTool(deps);
  const list = listMemoriesTool(deps);
  const get = getMemoryTool(deps);
  const link = getFileLinkTool({ store, storage, ttlSeconds: deps.presignTtlSeconds, ...clock });
  const save = saveMemoryTool(deps);

  const forget = forgetMemoryTool({
    store,
    storage,
    forgetRequests: deps.forgetRequests,
    ...clock,
  });

  function call<I, O>(
    tool: McpTool<I, O>,
    input: I,
    caller: Caller | undefined,
  ): Promise<CallToolResult> {
    // The route already refused a call without the scope; this holds if a call reaches a tool another way.
    if (caller === undefined || !caller.scopes.includes(TOOL_SCOPES[tool.name])) {
      return Promise.resolve(failure(NO_SCOPE));
    }

    const identity = {
      source: 'mcp',
      chatRef: caller.clientId,
      userRef: caller.userId,
      tool: tool.name,
    } as const;

    return trace(identity, async (setOutcome) => {
      try {
        const result = await tool.run(input, caller);

        if ('error' in result) {
          setOutcome('error');

          return failure(result.error);
        }

        setOutcome(tool.outcome);

        return success(result);
      } catch (error) {
        // The message of an internal error can name a host or a key, so the client gets a fixed text.
        log.error('tool failed', { tool: tool.name, error });
        setOutcome('error');

        return failure(TOOL_FAILED);
      }
    });
  }

  function register<I, O>(
    server: McpServer,
    tool: McpTool<I, O>,
    caller: Caller | undefined,
  ): void {
    server.registerTool(
      tool.name,
      {
        description: tool.description,
        inputSchema: tool.input,
        outputSchema: tool.output,
        annotations: tool.annotations,
      },
      (input) => call(tool, input, caller),
    );
  }

  return createMcpHandler(
    ({ authInfo: auth }) => {
      const server = new McpServer({ name: 'digital-memory', version: '1.0.0' });
      const caller = callerOf(auth);

      register(server, search, caller);
      register(server, list, caller);
      register(server, get, caller);
      register(server, link, caller);
      register(server, save, caller);
      register(server, forget, caller);

      return server;
    },
    {
      legacy: 'stateless',
      // A save can take a minute with no output; only a stream carries the keepalive comment.
      responseMode: 'sse',
      keepAliveMs: deps.keepAliveMs ?? KEEP_ALIVE_MS,
      onerror(error) {
        log.warn('mcp request failed', { error });
      },
    },
  );
}

/** The parsed JSON in a holder, so that a body of `null` differs from a body that is not JSON. */
function parseJson(body: Buffer): { value: unknown } | undefined {
  try {
    return { value: JSON.parse(body.toString('utf8')) };
  } catch {
    return undefined;
  }
}

const WRITE_SCOPE: Scope = 'memory:write';

/** True when the `Host` header names the public host. A proxy can add the default port. */
function isPublicHost(header: string | string[] | undefined, site: URL): boolean {
  const host = oneHeader(header);

  if (host === undefined || /[\s/\\@?#]/.test(host)) {
    return false;
  }

  try {
    return new URL(`${site.protocol}//${host}`).host === site.host;
  } catch {
    return false;
  }
}

export interface McpRoutesOptions {
  origin: string;
  bearer: BearerCheck;
  handler: Pick<McpHttpHandler, 'fetch'>;
  maxBodyBytes: number;
}

/** `POST /mcp` behind the origin check and the bearer check, and 405 for the session methods. */
export function mcpRoutes(options: McpRoutesOptions): HttpRoute[] {
  const { origin, bearer } = options;
  const site = new URL(origin);

  const node = toNodeHandler(options.handler, {
    onerror(error) {
      log.error('mcp handler failed', { error });
    },
  });

  const notAllowed: HttpRoute['handle'] = (req, res) => {
    req.resume();
    res.writeHead(405, { allow: 'POST' }).end();
  };

  return [
    {
      method: 'POST',
      path: MCP_PATH,
      async handle(req, res) {
        const from = req.headers.origin;

        // A page on another site can reach this server through the browser of a logged-in user.
        if (!isPublicHost(req.headers.host, site) || (from !== undefined && from !== origin)) {
          finish(req, res, 403);
          return;
        }

        const outcome = await bearer.authenticate(req.headers);

        if (outcome.kind === 'challenge') {
          sendChallenge(req, res, outcome.challenge);
          return;
        }

        // Read only after the token is good, so a caller without one cannot fill the memory.
        const body = await readBody(
          req,
          outcome.grant.scopes.includes(WRITE_SCOPE) ? options.maxBodyBytes : SMALL_BODY_BYTES,
        );

        if (body === undefined) {
          finish(req, res, 413);
          return;
        }

        const json = parseJson(body);

        if (json === undefined) {
          sendJson(req, res, 400, {
            jsonrpc: '2.0',
            error: { code: -32700, message: 'Parse error' },
            id: null,
          });

          return;
        }

        const challenge = bearer.authorize(outcome.grant, [
          ...toolCallsFromHeaders(req.headers),
          ...toolCallsFromBody(json.value),
        ]);

        if (challenge !== undefined) {
          sendChallenge(req, res, challenge);
          return;
        }

        // The SDK types `method` and `url` without `undefined`, which exactOptionalPropertyTypes refuses.
        const request = Object.assign(req, {
          auth: authInfo(outcome.grant),
        }) as NodeIncomingMessageLike;

        await node(request, res, json.value);
      },
    },
    { method: 'GET', path: MCP_PATH, handle: notAllowed },
    { method: 'DELETE', path: MCP_PATH, handle: notAllowed },
  ];
}
