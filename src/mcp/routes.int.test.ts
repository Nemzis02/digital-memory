import { describe, expect, it } from 'vitest';
import { fakeStorage, memoryFakes, tapas } from '../core/agent/fixtures.ts';
import { runMigrations } from '../core/db/migrate.ts';
import { upsertUser } from '../core/db/users.ts';
import { createForgetRequests } from '../core/forget/requests.ts';
import { createOAuthClients } from '../core/oauth/clients.ts';
import { createOAuthTokens } from '../core/oauth/tokens.ts';
import { withTempDatabase } from '../test/integration.ts';
import { createMcpFiles } from './files.ts';
import { TOOL_NAMES, authed, rpc, rpcResult, send, toolCall } from './fixtures.ts';
import { ORIGIN, serving } from './oauth/fixtures.ts';
import { mcpApp } from './routes.ts';

const TOKEN = '123456789:AAHxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx'; // gitleaks:allow

const TTL = { accessTtlSeconds: 3600, refreshTtlSeconds: 86_400 };

describe('the MCP and OAuth routes against Postgres', () => {
  it('serves the metadata, guards /mcp and runs a tool for an issued token', async () => {
    await withTempDatabase(async ({ db }) => {
      await runMigrations(db);

      const fakes = memoryFakes();

      const app = mcpApp({
        publicUrl: `${ORIGIN}/`,
        botToken: TOKEN,
        adminId: 123456789,
        oidcClientSecret: 'oidc-secret',
        ...TTL,
        presignTtlSeconds: 900,
        maxFileBytes: 1024,
        store: fakes.store,
        embeddings: fakes.embeddings,
        pipeline: fakes.pipeline,
        storage: fakeStorage().storage,
        files: createMcpFiles(),
        forgetRequests: createForgetRequests(db),
        db,
      });

      const server = await serving(app.routes);

      try {
        const resource = await send(server.base, {
          method: 'GET',
          path: '/.well-known/oauth-protected-resource',
        });

        expect(resource.status).toBe(200);

        expect(JSON.parse(resource.text)).toMatchObject({
          resource: `${ORIGIN}/mcp`,
          authorization_servers: [ORIGIN],
        });

        const issuer = await send(server.base, {
          method: 'GET',
          path: '/.well-known/oauth-authorization-server',
        });

        expect(JSON.parse(issuer.text)).toMatchObject({
          issuer: ORIGIN,
          token_endpoint: `${ORIGIN}/oauth/token`,
        });

        const anonymous = await send(server.base, rpc('legacy', 'tools/list'));

        expect(anonymous.status).toBe(401);

        expect(anonymous.headers['www-authenticate']).toBe(
          `Bearer resource_metadata="${ORIGIN}/.well-known/oauth-protected-resource"`,
        );

        expect((await send(server.base, { method: 'GET' })).status).toBe(405);
        expect((await send(server.base, { method: 'DELETE' })).status).toBe(405);

        const client = await createOAuthClients(db).register({
          name: 'Cursor',
          redirectUris: ['https://cursor.example/callback'],
        });

        const userId = await upsertUser(db, 123456789);

        const issue = (scopes: string[], resource = `${ORIGIN}/mcp`) =>
          createOAuthTokens(db, TTL).issue({ clientId: client.clientId, userId, scopes, resource });

        const full = await issue(['memory:read', 'memory:write', 'memory:delete']);
        const reader = await issue(['memory:read']);
        const foreign = await issue(['memory:read'], 'https://other.example/mcp');

        const listTools = rpc('legacy', 'tools/list');

        const crossSite = authed(listTools, full.accessToken);

        const blocked = await send(server.base, {
          ...crossSite,
          headers: { ...crossSite.headers, origin: 'https://evil.example' },
        });

        expect(blocked.status).toBe(403);
        expect((await send(server.base, authed(listTools, foreign.accessToken))).status).toBe(401);

        const list = await send(server.base, authed(listTools, full.accessToken));

        expect(list.status).toBe(200);
        expect(rpcResult(list.text).tools?.map((tool) => tool.name)).toStrictEqual(TOOL_NAMES);

        const forget = toolCall('legacy', 'forget_memory', { ids: [tapas.id] });
        const denied = await send(server.base, authed(forget, reader.accessToken));

        expect(denied.status).toBe(403);
        expect(denied.headers['www-authenticate']).toContain('scope="memory:delete"');

        const listed = rpcResult((await send(server.base, authed(forget, full.accessToken))).text);

        const confirmation = (listed.structuredContent as { confirmation_id: string })
          .confirmation_id;

        const confirm = toolCall('legacy', 'forget_memory', { confirmation_id: confirmation });
        const done = rpcResult((await send(server.base, authed(confirm, full.accessToken))).text);

        expect(done.structuredContent).toStrictEqual({ removed: 1, total: 1 });
        expect(fakes.removed).toStrictEqual([[tapas.id]]);

        const again = rpcResult((await send(server.base, authed(confirm, full.accessToken))).text);

        expect(again).toStrictEqual({
          content: [{ type: 'text', text: 'This confirmation was already used or has expired.' }],
          isError: true,
        });
      } finally {
        await app.close();
        await server.close();
      }
    });
  });
});
