import type { Database } from '../core/db/client.ts';
import { createOAuthClients } from '../core/oauth/clients.ts';
import { createAuthorizationCodes } from '../core/oauth/codes.ts';
import { createLoginSessions } from '../core/oauth/login-sessions.ts';
import { createOAuthTokens } from '../core/oauth/tokens.ts';
import type { HttpRoute } from '../http/server.ts';
import { authorizeRoute } from './oauth/authorize.ts';
import { createBearerCheck } from './oauth/bearer.ts';
import { callbackRoute } from './oauth/callback.ts';
import { createClientResolver } from './oauth/cimd.ts';
import { consentRoutes } from './oauth/consent.ts';
import { metadataRoutes, publicOrigin } from './oauth/metadata.ts';
import { createTelegramOidc, oidcClientId } from './oauth/telegram-oidc.ts';
import { tokenRoute } from './oauth/token.ts';
import { createMcpEndpoint, maxBodyBytes, mcpRoutes, type McpEndpointDeps } from './server.ts';

export interface McpAppOptions extends Omit<McpEndpointDeps, 'trace' | 'now' | 'keepAliveMs'> {
  publicUrl: string;
  botToken: string;
  adminId: number;
  oidcClientSecret: string | undefined;
  accessTtlSeconds: number;
  refreshTtlSeconds: number;
  db?: Database;
}

export interface McpApp {
  routes: HttpRoute[];
  close(): Promise<void>;
}

/** The OAuth issuer and the MCP endpoint of one public URL, on the stores of one database. */
export function mcpApp(options: McpAppOptions): McpApp {
  const { db, oidcClientSecret } = options;

  if (oidcClientSecret === undefined) {
    throw new Error('TELEGRAM_OIDC_CLIENT_SECRET is required once PUBLIC_URL is set');
  }

  const origin = publicOrigin(options.publicUrl);
  const sessions = createLoginSessions(db);
  const codes = createAuthorizationCodes(db);

  const tokens = createOAuthTokens(db, {
    accessTtlSeconds: options.accessTtlSeconds,
    refreshTtlSeconds: options.refreshTtlSeconds,
  });

  const provider = createTelegramOidc({
    clientId: oidcClientId(options.botToken),
    clientSecret: oidcClientSecret,
  });

  const handler = createMcpEndpoint(options);

  return {
    routes: [
      ...metadataRoutes(origin),
      authorizeRoute({
        origin,
        resolver: createClientResolver({ clients: createOAuthClients(db) }),
        sessions,
        provider,
      }),
      callbackRoute({ origin, sessions, provider, adminId: options.adminId }),
      ...consentRoutes({ origin, sessions, codes }),
      tokenRoute({ origin, codes, tokens }),
      ...mcpRoutes({
        origin,
        bearer: createBearerCheck({ origin, tokens }),
        handler,
        maxBodyBytes: maxBodyBytes(options.maxFileBytes),
      }),
    ],
    close: () => handler.close(),
  };
}
