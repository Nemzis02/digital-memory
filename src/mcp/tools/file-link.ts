import type { UUID } from 'node:crypto';
import { z } from 'zod';
import { fileLink, getMemory } from '../../core/memory/read.ts';
import type { ObjectStorage } from '../../core/storage/object-storage.ts';
import type { VectorStore } from '../../core/vector/vector-store.ts';
import { NOT_FOUND, READ_ONLY, memoryIdInput, type McpTool, type MemoryIdInput } from './tool.ts';

export const NO_FILE = 'This memory has no file.';

const fileLinkOutput = z.object({
  url: z.string(),
  file_name: z.string().optional(),
  expires_at: z.iso.datetime().describe('The time when the link stops working.'),
});

export interface FileLinkToolDeps {
  store: VectorStore;
  storage: ObjectStorage;
  ttlSeconds: number;
  now?: () => Date;
}

export function getFileLinkTool(
  deps: FileLinkToolDeps,
): McpTool<MemoryIdInput, z.infer<typeof fileLinkOutput>> {
  return {
    name: 'get_file_link',
    description:
      'Get a download link for the file of a photo memory or a document memory. The link stops working at the time in "expires_at". A text memory or a URL memory has no file.',
    input: memoryIdInput,
    output: fileLinkOutput,
    annotations: READ_ONLY,
    outcome: 'answer',
    async run(input) {
      const memory = await getMemory({ store: deps.store, source: 'mcp' }, input.id as UUID);

      if (memory === undefined) {
        return { error: NOT_FOUND };
      }

      const link = await fileLink(deps.storage, memory, deps.ttlSeconds, deps.now);

      if (link === undefined) {
        return { error: NO_FILE };
      }

      return {
        output: {
          url: link.url,
          ...(link.fileName === undefined ? {} : { file_name: link.fileName }),
          expires_at: link.expiresAt.toISOString(),
        },
        // The payload stores no MIME type, so the link claims none.
        link: { uri: link.url, name: link.fileName ?? 'file' },
      };
    },
  };
}
