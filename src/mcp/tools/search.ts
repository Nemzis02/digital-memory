import type { UUID } from 'node:crypto';
import { z } from 'zod';
import {
  listMemoriesInput,
  searchMemoryInput,
  toQueryInput,
  type ListMemoriesInput,
  type SearchMemoryInput,
} from '../../core/agent/schemas.ts';
import type { Embeddings } from '../../core/llm/embeddings.ts';
import { MEMORY_TYPES, readableSources } from '../../core/memory/payload.ts';
import { found, getMemory, listed } from '../../core/memory/read.ts';
import { recall, search } from '../../core/retrieval/query.ts';
import type { VectorStore } from '../../core/vector/vector-store.ts';
import {
  DATA_NOTE,
  NOT_FOUND,
  READ_ONLY,
  memoryIdInput,
  type McpTool,
  type MemoryIdInput,
} from './tool.ts';

// Ten whole documents in one result exceed the size that a client accepts for a tool result.
export const SEARCH_TEXT_LIMIT = 4000;

const day = z.iso.date();

const listedMemory = z.object({
  id: z.uuid(),
  summary: z.string(),
  type: z.enum(MEMORY_TYPES),
  created_at: day.describe('The day the memory was saved.'),
  event_at: day.optional().describe('The day the memory is about.'),
});

const foundMemory = listedMemory.extend({
  has_file: z.boolean().describe('True when get_file_link can give a link to a file.'),
  url: z.string().optional(),
  text: z.string(),
  truncated: z
    .literal(true)
    .optional()
    .describe('True when the text is not complete. get_memory gives the full text.'),
});

const searchInput = z.strictObject(searchMemoryInput.shape);
const listInput = z.strictObject(listMemoriesInput.shape);

const foundList = z.object({ memories: z.array(foundMemory) });
const listedList = z.object({ memories: z.array(listedMemory) });
const oneMemory = z.object({ memory: foundMemory });

export interface ReadToolDeps {
  store: VectorStore;
  embeddings: Embeddings;
}

export function searchMemoryTool(
  deps: ReadToolDeps,
): McpTool<SearchMemoryInput, z.infer<typeof foundList>> {
  return {
    name: 'search_memory',
    description: `Search the text of the saved memories. Use this tool for a question that the content of a memory can answer. The result has a maximum of 10 memories, best match first. Each memory has its text in a <memory> block. ${DATA_NOTE} When "truncated" is true, the text is not complete: call get_memory with the id to get the full text.`,
    input: searchInput,
    output: foundList,
    annotations: READ_ONLY,
    outcome: 'answer',
    async run(input) {
      const parents = await search(deps, {
        ...toQueryInput(input),
        sources: readableSources('mcp'),
      });

      return {
        output: {
          memories: parents.map((parent) => found(parent, { maxChars: SEARCH_TEXT_LIMIT })),
        },
      };
    },
  };
}

export function listMemoriesTool(
  deps: Pick<ReadToolDeps, 'store'>,
): McpTool<ListMemoriesInput, z.infer<typeof listedList>> {
  return {
    name: 'list_memories',
    description: `List memories by their metadata, with no text search. Examples: the next events, the receipts of one month, the latest memories with one tag. The result has a maximum of 10 memories, each with its id, summary and dates. ${DATA_NOTE}`,
    input: listInput,
    output: listedList,
    annotations: READ_ONLY,
    outcome: 'answer',
    async run(input) {
      const memories = await recall(deps.store, {
        ...toQueryInput(input),
        sources: readableSources('mcp'),
      });

      return { output: { memories: memories.map(listed) } };
    },
  };
}

export function getMemoryTool(
  deps: Pick<ReadToolDeps, 'store'>,
): McpTool<MemoryIdInput, z.infer<typeof oneMemory>> {
  return {
    name: 'get_memory',
    description: `Get one memory by its id, with its full text in a <memory> block. ${DATA_NOTE}`,
    input: memoryIdInput,
    output: oneMemory,
    annotations: READ_ONLY,
    outcome: 'answer',
    async run(input) {
      const memory = await getMemory({ store: deps.store, source: 'mcp' }, input.id as UUID);

      return memory === undefined ? { error: NOT_FOUND } : { output: { memory: found(memory) } };
    },
  };
}
