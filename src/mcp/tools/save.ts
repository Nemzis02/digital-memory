import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import type { InboundMessage } from '../../core/ingestion/inbound.ts';
import { filed, filedMemory } from '../../core/ingestion/reply.ts';
import { logger } from '../../core/logging/logger.ts';
import { memoryId } from '../../core/memory/id.ts';
import { MEMORY_CATEGORIES, MEMORY_KINDS } from '../../core/memory/payload.ts';
import { getMemory } from '../../core/memory/read.ts';
import type { IngestionPipeline } from '../../core/pipeline/graph.ts';
import type { VectorStore } from '../../core/vector/vector-store.ts';
import type { McpFiles } from '../files.ts';
import type { Caller, McpTool, ToolResult } from './tool.ts';

const log = logger.child({ module: 'mcp' });

export const ONE_INPUT = 'Give exactly one of "text", "url" or "file".';
export const BAD_BASE64 = 'The file data is not valid base64. Give base64 with no line breaks.';

export function tooLarge(maxBytes: number): string {
  return `The file is too large. The maximum is ${String(maxBytes)} bytes.`;
}

const TEXT_MAX = 100_000;

function saveInput(maxFileBytes: number) {
  return z.strictObject({
    text: z
      .string()
      .trim()
      .min(1)
      .max(TEXT_MAX)
      .optional()
      .describe('A note or a snippet to save.'),
    url: z
      .url({ protocol: /^https?$/ })
      .max(2048)
      .optional()
      .describe(
        'The http or https address of a web page to save. The server reads the page. If the server cannot read the page, it saves the address only.',
      ),
    file: z
      .strictObject({
        name: z.string().min(1).max(255).optional().describe('The file name with its extension.'),
        mime_type: z
          .string()
          .min(1)
          .max(255)
          .describe('The MIME type of the file. Examples: image/jpeg, application/pdf.'),
        data: z
          .string()
          .min(1)
          .describe(
            `The content of the file in base64, with no line breaks. The maximum file size is ${String(maxFileBytes)} bytes.`,
          ),
      })
      .optional()
      .describe('A photo or a document to save.'),
    note: z
      .string()
      .trim()
      .min(1)
      .max(4096)
      .optional()
      .describe('A comment from the user. The server keeps it at the start of the memory text.'),
    idempotency_key: z
      .string()
      .min(1)
      .max(128)
      .optional()
      .describe(
        'A key that identifies this one save. Use a new key for each new memory. If you give a key again, the server saves nothing and returns the memory of the first call.',
      ),
  });
}

type SaveInput = z.infer<ReturnType<typeof saveInput>>;

const saveOutput = z.object({
  id: z.uuid(),
  summary: z.string(),
  category: z.enum(MEMORY_CATEGORIES),
  kind: z.enum(MEMORY_KINDS),
  tags: z.array(z.string()),
});

type SaveOutput = z.infer<typeof saveOutput>;

export interface SaveToolDeps {
  store: VectorStore;
  pipeline: Pick<IngestionPipeline, 'ingest'>;
  files: Pick<McpFiles, 'hold'>;
  maxFileBytes: number;
}

/** The length of the base64 text of `bytes` bytes, with padding. */
export function base64Length(bytes: number): number {
  return Math.ceil(bytes / 3) * 4;
}

function decoded(data: string, maxBytes: number): Uint8Array | string {
  // The length bounds the size, so a file over the limit costs no decode.
  if (data.length > base64Length(maxBytes)) {
    return tooLarge(maxBytes);
  }

  const bytes = Buffer.from(data, 'base64');
  const digits = data.replace(/=+$/, '').length;

  // The decoder skips a character that is not base64, so a bad string gives fewer bytes.
  if (digits === 0 || digits % 4 === 1 || bytes.byteLength !== Math.floor((digits * 3) / 4)) {
    return BAD_BASE64;
  }

  return bytes.byteLength > maxBytes ? tooLarge(maxBytes) : bytes;
}

function fileType(mimeType: string): 'photo' | 'document' {
  const base = mimeType.split(';')[0]?.trim().toLowerCase() ?? '';

  return base.startsWith('image/') ? 'photo' : 'document';
}

/** A key names a save of one client only, so no client can reach the memory of another by its key. */
export function sourceRef(caller: Caller, key: string | undefined): string {
  return key === undefined ? randomUUID() : `${caller.clientId}:${key}`;
}

export function saveMemoryTool(deps: SaveToolDeps): McpTool<SaveInput, SaveOutput> {
  async function ingest(message: InboundMessage): Promise<ToolResult<SaveOutput>> {
    const result = await deps.pipeline.ingest({ source: 'mcp', message });

    log.info('saved', { id: result.id, type: message.type, points: result.points });

    return { output: filed(result) };
  }

  async function saveFile(
    file: NonNullable<SaveInput['file']>,
    base: Pick<InboundMessage, 'sourceRef' | 'chatRef' | 'userRef'>,
    note: string | undefined,
  ): Promise<ToolResult<SaveOutput>> {
    const bytes = decoded(file.data, deps.maxFileBytes);

    if (typeof bytes === 'string') {
      return { error: bytes };
    }

    const held = deps.files.hold(bytes);

    try {
      return await ingest({
        ...base,
        type: fileType(file.mime_type),
        text: note ?? '',
        file: {
          fileId: held.fileId,
          mimeType: file.mime_type,
          ...(file.name === undefined ? {} : { fileName: file.name }),
        },
      });
    } finally {
      held.drop();
    }
  }

  async function save(input: SaveInput, caller: Caller): Promise<ToolResult<SaveOutput>> {
    const { text, url, file, note } = input;

    const base = {
      sourceRef: sourceRef(caller, input.idempotency_key),
      chatRef: caller.clientId,
      userRef: caller.userId,
    };

    if (input.idempotency_key !== undefined) {
      // A second save under one id replaces the first memory and leaves its old chunks in the
      // index, so a used key gives the first memory back and changes nothing.
      const first = await getMemory(
        { store: deps.store, source: 'mcp' },
        memoryId('mcp', base.sourceRef),
      );

      if (first !== undefined) {
        log.info('save repeated', { id: first.id });

        return { output: filedMemory(first) };
      }
    }

    if (file !== undefined) {
      return saveFile(file, base, note);
    }

    if (url !== undefined) {
      // The pipeline keeps the text of a link as a note only when it is not the link itself.
      return ingest({ ...base, type: 'url', text: note ?? url, sourceUrl: url });
    }

    return ingest({
      ...base,
      type: 'text',
      text: [note, text].filter((part) => part !== undefined).join('\n\n'),
    });
  }

  return {
    name: 'save_memory',
    description:
      'Save a new memory. Give exactly one of "text", "url" or "file". Call this tool only when the user wants to keep something. The result shows how the server filed the memory.',
    input: saveInput(deps.maxFileBytes),
    output: saveOutput,
    annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: true },
    outcome: 'saved',
    run(input: SaveInput, caller: Caller) {
      const { text, url, file } = input;

      if ([text, url, file].filter((value) => value !== undefined).length !== 1) {
        return Promise.resolve({ error: ONE_INPUT });
      }

      return save(input, caller);
    },
  };
}
