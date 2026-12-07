import { describe, expect, it } from 'vitest';
import type { FileSource } from '../core/ingestion/file-source.ts';
import { createMcpFiles } from './files.ts';

const BYTES = new Uint8Array([1, 2, 3]);
const TELEGRAM = new Uint8Array([9]);

function telegram() {
  const asked: string[] = [];

  const source: FileSource = {
    download(fileId) {
      asked.push(fileId);

      return Promise.resolve(TELEGRAM);
    },
  };

  return { source, asked };
}

describe('createMcpFiles', () => {
  it('serves a held file by its id until the file is dropped', async () => {
    const files = createMcpFiles();
    const other = telegram();
    const source = files.routed(other.source);
    const held = files.hold(BYTES);

    expect(held.fileId).toMatch(/^mcp:[0-9a-f-]{36}$/);
    await expect(source.download(held.fileId)).resolves.toBe(BYTES);
    await expect(source.download(held.fileId)).resolves.toBe(BYTES);

    held.drop();

    await expect(source.download(held.fileId)).rejects.toThrow('The MCP file is not held any more');
    expect(other.asked).toStrictEqual([]);
  });

  it('gives each held file its own id and drops only the one asked', async () => {
    const files = createMcpFiles();
    const source = files.routed(telegram().source);
    const first = files.hold(BYTES);
    const second = files.hold(TELEGRAM);

    expect(first.fileId).not.toBe(second.fileId);

    first.drop();

    await expect(source.download(second.fileId)).resolves.toBe(TELEGRAM);
  });

  it('sends every other id to the other source', async () => {
    const other = telegram();
    const source = createMcpFiles().routed(other.source);

    await expect(source.download('AgACAgIAAxkBAAIB')).resolves.toBe(TELEGRAM);
    expect(other.asked).toStrictEqual(['AgACAgIAAxkBAAIB']);
  });
});
