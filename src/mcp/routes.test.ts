import { describe, expect, it } from 'vitest';
import { fakeStorage, memoryFakes } from '../core/agent/fixtures.ts';
import { createMcpFiles } from './files.ts';
import { fakeForgetRequests } from './fixtures.ts';
import { ORIGIN } from './oauth/fixtures.ts';
import { mcpApp } from './routes.ts';

describe('mcpApp', () => {
  it('refuses to start without the OIDC client secret, before it opens a store', () => {
    const fakes = memoryFakes();

    expect(() =>
      mcpApp({
        publicUrl: ORIGIN,
        botToken: '123456789:token',
        adminId: 123456789,
        oidcClientSecret: undefined,
        accessTtlSeconds: 3600,
        refreshTtlSeconds: 86_400,
        presignTtlSeconds: 900,
        maxFileBytes: 1024,
        store: fakes.store,
        embeddings: fakes.embeddings,
        pipeline: fakes.pipeline,
        storage: fakeStorage().storage,
        files: createMcpFiles(),
        forgetRequests: fakeForgetRequests(() => new Date()).requests,
      }),
    ).toThrow('TELEGRAM_OIDC_CLIENT_SECRET is required once PUBLIC_URL is set');
  });
});
