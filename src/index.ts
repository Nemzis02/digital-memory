import './config/load-env.ts';
import { Api } from 'grammy';
import { getEnv } from './config/env.ts';
import { createConversationLog } from './core/conversation/store.ts';
import { closeDatabase, ping } from './core/db/client.ts';
import { createForgetRequests } from './core/forget/requests.ts';
import { runTurn } from './core/agent/turn.ts';
import { embeddings } from './core/llm/embeddings.ts';
import { llmRouter } from './core/llm/router.ts';
import { logger } from './core/logging/logger.ts';
import { ingestionPipeline } from './core/pipeline/graph.ts';
import { forgetMany } from './core/retrieval/query.ts';
import { r2Storage } from './core/storage/r2.ts';
import { startTelemetry, stopTelemetry } from './core/telemetry/telemetry.ts';
import { qdrantStore } from './core/vector/qdrant.ts';
import { serve } from './app.ts';
import { createBot } from './bot/bot.ts';
import { telegramFileSource } from './bot/files.ts';
import { createMcpFiles } from './mcp/files.ts';
import { mcpApp } from './mcp/routes.ts';

const log = logger.child({ module: 'app' });

async function shutdown(close: () => Promise<void>, signal: NodeJS.Signals): Promise<void> {
  log.info('shutting down', { signal });
  await close();
  await stopTelemetry();
  await closeDatabase();
}

async function main(): Promise<void> {
  const env = getEnv();

  startTelemetry(env);

  const mcpFiles = createMcpFiles();

  const pipeline = ingestionPipeline(
    mcpFiles.routed(telegramFileSource(new Api(env.TELEGRAM_BOT_TOKEN), env.TELEGRAM_BOT_TOKEN)),
  );

  await pipeline.init();

  const router = llmRouter();
  const store = qdrantStore();
  const embedded = embeddings();
  const storage = r2Storage();

  const forgetRequests = createForgetRequests();

  const bot = createBot({
    token: env.TELEGRAM_BOT_TOKEN,
    adminId: env.TELEGRAM_ADMIN_ID,
    pipeline,
    conversations: createConversationLog(),
    forgetRequests,
    turn: (message, context, options) =>
      runTurn(
        {
          model: router.model('strong'),
          store,
          embeddings: embedded,
          pipeline,
          source: 'telegram',
        },
        message,
        context,
        options,
      ),
    forget: (parentIds) => forgetMany({ store, storage }, parentIds),
    storage,
  });

  const mcp =
    env.PUBLIC_URL === undefined
      ? undefined
      : mcpApp({
          publicUrl: env.PUBLIC_URL,
          botToken: env.TELEGRAM_BOT_TOKEN,
          adminId: env.TELEGRAM_ADMIN_ID,
          oidcClientSecret: env.TELEGRAM_OIDC_CLIENT_SECRET,
          accessTtlSeconds: env.OAUTH_ACCESS_TTL_SECONDS,
          refreshTtlSeconds: env.OAUTH_REFRESH_TTL_SECONDS,
          presignTtlSeconds: env.R2_PRESIGN_TTL_SECONDS,
          maxFileBytes: env.MCP_MAX_FILE_BYTES,
          store,
          embeddings: embedded,
          pipeline,
          storage,
          files: mcpFiles,
          forgetRequests,
        });

  const running = await serve(bot, {
    port: env.PORT,
    publicUrl: env.PUBLIC_URL,
    webhookSecret: env.TELEGRAM_WEBHOOK_SECRET,
    checks: { postgres: () => ping(), qdrant: () => store.ping() },
    ...(mcp === undefined ? {} : { routes: mcp.routes }),
  });

  let stopping = false;

  const stop = (signal: NodeJS.Signals) => {
    if (stopping) {
      return;
    }

    stopping = true;

    void shutdown(async () => {
      await mcp?.close();
      await running.close();
    }, signal);
  };

  process.once('SIGINT', () => {
    stop('SIGINT');
  });

  process.once('SIGTERM', () => {
    stop('SIGTERM');
  });
}

main().catch(async (error: unknown) => {
  log.error('failed to start', { error });
  process.exitCode = 1;
  await stopTelemetry();
});
