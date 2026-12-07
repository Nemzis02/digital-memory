import { afterEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { SAVED, memoryFakes, tapas } from '../../core/agent/fixtures.ts';
import type { FileSource } from '../../core/ingestion/file-source.ts';
import { memoryId } from '../../core/memory/id.ts';
import type { MemoryPayload } from '../../core/memory/payload.ts';
import type { IngestionPipeline } from '../../core/pipeline/graph.ts';
import type { IngestionInput } from '../../core/pipeline/state.ts';
import { createMcpFiles } from '../files.ts';
import { CALLER, base64 } from '../fixtures.ts';
import { CLIENT_ID, USER } from '../oauth/fixtures.ts';
import {
  BAD_BASE64,
  ONE_INPUT,
  base64Length,
  saveMemoryTool,
  sourceRef,
  tooLarge,
} from './save.ts';

const FILED = {
  id: SAVED.id,
  summary: 'Tapas bar on Calle Ruzafa',
  category: 'food',
  kind: 'recommendation',
  tags: ['#tapas'],
};

const UNUSED: FileSource = { download: () => Promise.reject(new Error('not an MCP id')) };

function harness(maxFileBytes = 1024, parents: readonly MemoryPayload[] = []) {
  const fakes = memoryFakes({ parents });
  const files = createMcpFiles();

  const tool = saveMemoryTool({
    store: fakes.store,
    pipeline: fakes.pipeline,
    files,
    maxFileBytes,
  });

  return { ...fakes, files, tool };
}

/** A pipeline that reads the file as the file handler node does, then succeeds or fails. */
function reading(source: FileSource, outcome: 'saved' | 'failed') {
  const read: Uint8Array[] = [];
  const inputs: IngestionInput[] = [];

  const pipeline: Pick<IngestionPipeline, 'ingest'> = {
    async ingest(input) {
      inputs.push(input);
      read.push(await source.download(input.message.file?.fileId ?? ''));

      if (outcome === 'failed') {
        throw new Error('index unavailable');
      }

      return SAVED;
    },
  };

  return { pipeline, read, inputs };
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe('save_memory', () => {
  it('saves a text under the client and the user, with a note before it', async () => {
    const box = harness();
    const input = box.tool.input.parse({ text: '  const a = 1;  ', note: 'the fix' });

    await expect(box.tool.run(input, CALLER)).resolves.toStrictEqual({ output: FILED });

    expect(box.ingested).toStrictEqual([
      {
        source: 'mcp',
        message: {
          sourceRef: expect.stringMatching(/^[0-9a-f-]{36}$/) as string,
          chatRef: CLIENT_ID,
          userRef: USER,
          type: 'text',
          text: 'the fix\n\nconst a = 1;',
        },
      },
    ]);

    await box.tool.run({ text: 'alone' }, CALLER);

    expect(box.ingested[1]?.message.text).toBe('alone');
  });

  it('saves a URL with its link, and keeps a note as the text', async () => {
    const box = harness();
    const url = 'https://example.com/paella';

    await box.tool.run({ url }, CALLER);
    await box.tool.run({ url, note: 'for Sunday' }, CALLER);

    expect(box.ingested.map((input) => input.message)).toMatchObject([
      { type: 'url', text: url, sourceUrl: url },
      { type: 'url', text: 'for Sunday', sourceUrl: url },
    ]);
  });

  it('bounds every text field, and refuses a key it does not know', () => {
    const { input } = harness().tool;
    const file = { mime_type: 'image/png', data: 'AQID' };
    const ok = (value: unknown) => input.safeParse(value).success;

    expect(input.parse({ text: '  keep  ' })).toStrictEqual({ text: 'keep' });
    expect(ok({ text: '   ' })).toBe(false);
    expect(ok({ text: 'x'.repeat(100_000) })).toBe(true);
    expect(ok({ text: 'x'.repeat(100_001) })).toBe(false);
    expect(ok({ url: `https://example.com/${'a'.repeat(2028)}` })).toBe(true);
    expect(ok({ url: `https://example.com/${'a'.repeat(2029)}` })).toBe(false);
    expect(ok({ text: 'a', note: 'n'.repeat(4096) })).toBe(true);
    expect(ok({ text: 'a', note: 'n'.repeat(4097) })).toBe(false);
    expect(ok({ file: { ...file, name: 'n'.repeat(255) } })).toBe(true);
    expect(ok({ file: { ...file, name: 'n'.repeat(256) } })).toBe(false);
    expect(ok({ file: { ...file, mime_type: 'm'.repeat(256) } })).toBe(false);
    expect(ok({ file: { ...file, data: '' } })).toBe(false);
    expect(ok({ text: 'a', key: 'k' })).toBe(false);
    expect(ok({ file: { ...file, mimeType: 'image/png' } })).toBe(false);
  });

  it('states the size limit of a file where the model reads it', () => {
    const schema = z.toJSONSchema(harness(4096).tool.input, { io: 'input' });

    expect(JSON.stringify(schema)).toContain('The maximum file size is 4096 bytes.');
  });

  it('accepts only an http or https URL and a key of 1 to 128 characters', () => {
    const { input } = harness().tool;

    expect(input.safeParse({ url: 'file:///etc/passwd' }).success).toBe(false);
    expect(input.safeParse({ url: 'javascript:alert(1)' }).success).toBe(false);
    expect(input.safeParse({ url: 'http://example.com/a' }).success).toBe(true);
    expect(input.safeParse({ text: 'a', idempotency_key: 'k'.repeat(128) }).success).toBe(true);
    expect(input.safeParse({ text: 'a', idempotency_key: 'k'.repeat(129) }).success).toBe(false);
    expect(input.safeParse({ text: 'a', idempotency_key: '' }).success).toBe(false);
  });

  it('uses the idempotency key as the source ref, and a new id without one', async () => {
    const box = harness();

    await box.tool.run({ text: 'a', idempotency_key: 'save-1' }, CALLER);
    await box.tool.run({ text: 'a', idempotency_key: 'save-1' }, CALLER);
    await box.tool.run({ text: 'a' }, CALLER);
    await box.tool.run({ text: 'a' }, CALLER);

    const refs = box.ingested.map((input) => input.message.sourceRef);

    expect(refs.slice(0, 2)).toStrictEqual([`${CLIENT_ID}:save-1`, `${CLIENT_ID}:save-1`]);
    expect(refs[2]).not.toBe(refs[3]);
    expect(refs[2]).toMatch(/^[0-9a-f-]{36}$/);
  });

  it('gives the first memory back for a used key, and saves nothing', async () => {
    const first: MemoryPayload = {
      ...tapas,
      id: memoryId('mcp', `${CLIENT_ID}:save-1`),
      source: 'mcp',
      source_ref: `${CLIENT_ID}:save-1`,
      metadata: { category: 'food', kind: 'recommendation', tags: ['#tapas'] },
    };

    const box = harness(1024, [first]);
    const hold = vi.spyOn(box.files, 'hold');

    const repeated = {
      output: {
        id: first.id,
        summary: 'Tapas bar on Calle Ruzafa',
        category: 'food',
        kind: 'recommendation',
        tags: ['#tapas'],
      },
    };

    await expect(
      box.tool.run({ text: 'another text', idempotency_key: 'save-1' }, CALLER),
    ).resolves.toStrictEqual(repeated);

    await expect(
      box.tool.run(
        { file: { mime_type: 'image/png', data: '$not base64$' }, idempotency_key: 'save-1' },
        CALLER,
      ),
    ).resolves.toStrictEqual(repeated);

    expect(box.ingested).toStrictEqual([]);
    expect(hold).not.toHaveBeenCalled();
    expect(() => box.tool.output.parse(repeated.output)).not.toThrow();
  });

  it('finds the first save under the id that the pipeline gives it', async () => {
    const saved: MemoryPayload[] = [];
    const fakes = memoryFakes();

    const tool = saveMemoryTool({
      store: {
        ...fakes.store,
        fetch: (ids) => Promise.resolve(saved.filter((memory) => ids.includes(memory.id))),
      },
      // The receiver node derives the id from the source and the source ref in the same way.
      pipeline: {
        ingest({ source, message }) {
          const id = memoryId(source, message.sourceRef);

          saved.push({ ...tapas, id, source: 'mcp', original_text: message.text });

          return Promise.resolve({ ...SAVED, id });
        },
      },
      files: createMcpFiles(),
      maxFileBytes: 1024,
    });

    const first = await tool.run({ text: 'a long first text', idempotency_key: 'k1' }, CALLER);
    const second = await tool.run({ text: 'short', idempotency_key: 'k1' }, CALLER);

    expect(saved.map((memory) => memory.original_text)).toStrictEqual(['a long first text']);
    expect(second).toMatchObject({ output: { id: saved[0]?.id } });
    expect(first).toMatchObject({ output: { id: saved[0]?.id } });
  });

  it('saves under a key that is new, or that only another client used', async () => {
    const first: MemoryPayload = {
      ...tapas,
      id: memoryId('mcp', `${CLIENT_ID}:save-1`),
      source: 'mcp',
    };

    const box = harness(1024, [first]);
    const other = { ...CALLER, clientId: 'https://other.example/client.json' };

    await box.tool.run({ text: 'a', idempotency_key: 'save-2' }, CALLER);
    await box.tool.run({ text: 'a', idempotency_key: 'save-1' }, other);
    await box.tool.run({ text: 'a' }, CALLER);

    expect(box.ingested).toHaveLength(3);
  });

  it('keeps the key of one client apart from the same key of another client', () => {
    const other = { ...CALLER, clientId: 'https://other.example/client.json' };

    expect(sourceRef(CALLER, 'note-1')).toBe(`${CLIENT_ID}:note-1`);
    expect(sourceRef(other, 'note-1')).toBe('https://other.example/client.json:note-1');
    expect(sourceRef(CALLER, 'note-1')).not.toBe(sourceRef(other, 'note-1'));
  });

  it('refuses no input and more than one input, and saves nothing', async () => {
    const box = harness();
    const file = { mime_type: 'image/png', data: base64([1]) };

    await expect(box.tool.run({}, CALLER)).resolves.toStrictEqual({ error: ONE_INPUT });

    await expect(box.tool.run({ note: 'alone' }, CALLER)).resolves.toStrictEqual({
      error: ONE_INPUT,
    });

    await expect(
      box.tool.run({ text: 'a', url: 'https://example.com' }, CALLER),
    ).resolves.toStrictEqual({ error: ONE_INPUT });

    await expect(box.tool.run({ text: 'a', file }, CALLER)).resolves.toStrictEqual({
      error: ONE_INPUT,
    });

    expect(box.ingested).toStrictEqual([]);
  });

  it('holds a file for the ingest and drops it after', async () => {
    const files = createMcpFiles();
    const source = files.routed(UNUSED);
    const { pipeline, read, inputs } = reading(source, 'saved');

    const tool = saveMemoryTool({
      store: memoryFakes().store,
      pipeline,
      files,
      maxFileBytes: 1024,
    });

    await expect(
      tool.run(
        {
          file: { name: 'card.jpg', mime_type: 'IMAGE/JPEG; q=1', data: base64([1, 2, 3]) },
          note: 'dentist',
          idempotency_key: 'card',
        },
        CALLER,
      ),
    ).resolves.toStrictEqual({ output: FILED });

    expect(read).toStrictEqual([Buffer.from([1, 2, 3])]);

    const message = inputs[0]?.message;

    expect(message).toStrictEqual({
      sourceRef: `${CLIENT_ID}:card`,
      chatRef: CLIENT_ID,
      userRef: USER,
      type: 'photo',
      text: 'dentist',
      file: {
        fileId: expect.stringMatching(/^mcp:/) as string,
        mimeType: 'IMAGE/JPEG; q=1',
        fileName: 'card.jpg',
      },
    });

    await expect(source.download(message?.file?.fileId ?? '')).rejects.toThrow('not held');
  });

  it('saves any other MIME type as a document with an empty text', async () => {
    const files = createMcpFiles();
    const { pipeline, inputs } = reading(files.routed(UNUSED), 'saved');

    const tool = saveMemoryTool({
      store: memoryFakes().store,
      pipeline,
      files,
      maxFileBytes: 1024,
    });

    await tool.run({ file: { mime_type: 'application/pdf', data: base64([1]) } }, CALLER);

    expect(inputs[0]?.message).toMatchObject({ type: 'document', text: '' });
    expect(inputs[0]?.message.file).not.toHaveProperty('fileName');
  });

  it('drops the file when the ingest fails', async () => {
    const files = createMcpFiles();
    const source = files.routed(UNUSED);
    const { pipeline, inputs } = reading(source, 'failed');

    const tool = saveMemoryTool({
      store: memoryFakes().store,
      pipeline,
      files,
      maxFileBytes: 1024,
    });

    await expect(
      tool.run({ file: { mime_type: 'application/pdf', data: base64([1]) } }, CALLER),
    ).rejects.toThrow('index unavailable');

    await expect(source.download(inputs[0]?.message.file?.fileId ?? '')).rejects.toThrow(
      'not held',
    );
  });

  it('accepts a file of exactly the limit and refuses one byte more', async () => {
    const box = harness(4);
    const hold = vi.spyOn(box.files, 'hold');
    const file = (bytes: number[]) => ({ mime_type: 'application/pdf', data: base64(bytes) });

    await expect(box.tool.run({ file: file([1, 2, 3, 4]) }, CALLER)).resolves.toStrictEqual({
      output: FILED,
    });

    await expect(box.tool.run({ file: file([1, 2, 3, 4, 5]) }, CALLER)).resolves.toStrictEqual({
      error: tooLarge(4),
    });

    expect(tooLarge(4)).toBe('The file is too large. The maximum is 4 bytes.');
    expect(hold).toHaveBeenCalledTimes(1);
    expect(box.ingested).toHaveLength(1);
  });

  it('refuses a string over the base64 length of the limit before any decode', async () => {
    const box = harness(4);
    const decode = vi.spyOn(Buffer, 'from');
    const data = '$'.repeat(base64Length(4) + 1);

    await expect(
      box.tool.run({ file: { mime_type: 'application/pdf', data } }, CALLER),
    ).resolves.toStrictEqual({ error: tooLarge(4) });

    expect(decode).not.toHaveBeenCalled();
    expect(base64Length(4)).toBe(8);
    expect(base64Length(10_485_760)).toBe(13_981_016);
  });

  it('refuses data that is not base64, and accepts base64 with or without padding', async () => {
    const box = harness();
    const run = (data: string) => box.tool.run({ file: { mime_type: 'text/plain', data } }, CALLER);

    await expect(run('ab$d')).resolves.toStrictEqual({ error: BAD_BASE64 });
    await expect(run('AQID\nAQID')).resolves.toStrictEqual({ error: BAD_BASE64 });
    await expect(run('A')).resolves.toStrictEqual({ error: BAD_BASE64 });
    await expect(run('====')).resolves.toStrictEqual({ error: BAD_BASE64 });
    await expect(run('AQI=')).resolves.toStrictEqual({ output: FILED });
    await expect(run('AQI')).resolves.toStrictEqual({ output: FILED });

    expect(box.ingested).toHaveLength(2);
  });
});
