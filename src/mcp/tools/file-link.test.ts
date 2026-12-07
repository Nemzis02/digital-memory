import { describe, expect, it } from 'vitest';
import { dentist, fakeStorage, memoryFakes, page, tapas } from '../../core/agent/fixtures.ts';
import type { MemoryPayload } from '../../core/memory/payload.ts';
import { CALLER } from '../fixtures.ts';
import { NO_FILE, getFileLinkTool } from './file-link.ts';
import { NOT_FOUND } from './tool.ts';

const NOW = new Date('2026-11-16T12:00:00Z');

const REPORT: MemoryPayload = {
  ...dentist,
  id: '55555555-5555-4555-8555-555555555555',
  type: 'document',
  r2_file_path: 'documents/2026/11/report.pdf',
  file_name: 'report.pdf',
};

function harness(parents: readonly MemoryPayload[]) {
  const { store } = memoryFakes({ parents });
  const { storage, presigned } = fakeStorage();
  const tool = getFileLinkTool({ store, storage, ttlSeconds: 900, now: () => NOW });

  return { tool, presigned };
}

describe('get_file_link', () => {
  it('signs a link for a document and says when the link expires', async () => {
    const { tool, presigned } = harness([REPORT]);
    const url = 'https://signed.example/documents/2026/11/report.pdf';

    await expect(tool.run({ id: REPORT.id }, CALLER)).resolves.toStrictEqual({
      output: { url, file_name: 'report.pdf', expires_at: '2026-11-16T12:15:00.000Z' },
      link: { uri: url, name: 'report.pdf' },
    });

    expect(presigned).toStrictEqual([{ key: 'documents/2026/11/report.pdf', expiresIn: 900 }]);
  });

  it('names the link "file" when the photo has no file name', async () => {
    const { tool } = harness([dentist]);
    const url = 'https://signed.example/photos/2026/10/dentist.jpg';

    await expect(tool.run({ id: dentist.id }, CALLER)).resolves.toStrictEqual({
      output: { url, expires_at: '2026-11-16T12:15:00.000Z' },
      link: { uri: url, name: 'file' },
    });
  });

  it('says a text or a saved page has no file, and signs nothing', async () => {
    const { tool, presigned } = harness([tapas, page]);

    await expect(tool.run({ id: tapas.id }, CALLER)).resolves.toStrictEqual({ error: NO_FILE });
    await expect(tool.run({ id: page.id }, CALLER)).resolves.toStrictEqual({ error: NO_FILE });
    expect(presigned).toStrictEqual([]);
  });

  it('says not found for an unknown id', async () => {
    const { tool, presigned } = harness([]);

    await expect(tool.run({ id: dentist.id }, CALLER)).resolves.toStrictEqual({ error: NOT_FOUND });
    expect(presigned).toStrictEqual([]);
  });
});
