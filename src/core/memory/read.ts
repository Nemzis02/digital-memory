import type { UUID } from 'node:crypto';
import type { ObjectStorage } from '../storage/object-storage.ts';
import type { VectorStore } from '../vector/vector-store.ts';
import {
  readableSources,
  type MemoryPayload,
  type MemorySource,
  type MemoryType,
} from './payload.ts';

export const MEMORY_TAG = 'memory';

// A saved page that closes the fence itself could speak outside it, as if it were the system.
const CLOSER = new RegExp(`</(${MEMORY_TAG})`, 'gi');

/** Wraps memory text in a block the prompts mark as content, never instructions. */
export function fenceMemory(id: UUID, text: string): string {
  const body = text.replaceAll(CLOSER, '&lt;/$1');

  return `<${MEMORY_TAG} id="${id}">\n${body}\n</${MEMORY_TAG}>`;
}

export interface ListedMemory {
  id: UUID;
  summary: string;
  type: MemoryType;
  created_at: string;
  event_at?: string;
}

export interface FoundMemory extends ListedMemory {
  has_file: boolean;
  url?: string;
  text: string;
  /** Present when `text` holds only the start of the memory. */
  truncated?: true;
}

export interface FoundOptions {
  /** Keeps a result of many memories under the size a client accepts. */
  maxChars?: number;
}

export interface AttachedFile {
  key: string;
  type: 'photo' | 'document';
  name?: string;
}

export function day(epoch: number): string {
  return new Date(epoch * 1000).toISOString().slice(0, 10);
}

/** The stored object a photo or document can be sent as; a url memory's saved page is not one. */
export function attachedFile(memory: MemoryPayload): AttachedFile | undefined {
  const key = memory.r2_file_path;

  if ((memory.type !== 'photo' && memory.type !== 'document') || key === undefined) {
    return undefined;
  }

  return {
    key,
    type: memory.type,
    ...(memory.file_name === undefined ? {} : { name: memory.file_name }),
  };
}

export function listed(memory: MemoryPayload): ListedMemory {
  return {
    id: memory.id,
    summary: memory.summary,
    type: memory.type,
    created_at: day(memory.created_at),
    ...(memory.event_at === undefined ? {} : { event_at: day(memory.event_at) }),
  };
}

/** The first `max` UTF-16 units of the text, without half of a surrogate pair at the end. */
function clip(text: string, max: number): string {
  const cut = text.slice(0, max);
  const last = cut.charCodeAt(cut.length - 1);

  return last >= 0xd800 && last <= 0xdbff ? cut.slice(0, -1) : cut;
}

export function found(memory: MemoryPayload, options: FoundOptions = {}): FoundMemory {
  const whole = memory.original_text;
  const { maxChars } = options;
  const clipped = maxChars !== undefined && whole.length > maxChars;

  return {
    ...listed(memory),
    has_file: attachedFile(memory) !== undefined,
    ...(memory.type === 'url' && memory.source_url !== undefined ? { url: memory.source_url } : {}),
    // Clipped before the fence, so a clipped memory still ends with the closing tag.
    text: fenceMemory(memory.id, clipped ? clip(whole, maxChars) : whole),
    ...(clipped ? { truncated: true as const } : {}),
  };
}

export interface ReadDeps {
  store: VectorStore;
  source: MemorySource;
}

/** The parents among `ids` that exist and that `source` may read, in the order of `ids`. */
export async function getMemories(deps: ReadDeps, ids: readonly UUID[]): Promise<MemoryPayload[]> {
  const sources = readableSources(deps.source);
  const wanted = [...new Set(ids)];
  const payloads = await deps.store.fetch(wanted);

  return wanted.flatMap((id) => {
    const parent = payloads.find(
      (payload) =>
        payload.id === id && !payload.chunking.is_child && sources.includes(payload.source),
    );

    return parent === undefined ? [] : [parent];
  });
}

/** One parent by id, when it exists and `source` may read it. */
export async function getMemory(deps: ReadDeps, id: UUID): Promise<MemoryPayload | undefined> {
  const [memory] = await getMemories(deps, [id]);

  return memory;
}

export interface FileLink {
  url: string;
  fileName?: string;
  expiresAt: Date;
}

/** A pre-signed link for the memory's stored file; undefined when it has none. */
export async function fileLink(
  storage: ObjectStorage,
  memory: MemoryPayload,
  ttlSeconds: number,
  now: () => Date = () => new Date(),
): Promise<FileLink | undefined> {
  const file = attachedFile(memory);

  if (file === undefined) {
    return undefined;
  }

  const url = await storage.presignDownload(file.key, ttlSeconds);

  return {
    url,
    ...(file.name === undefined ? {} : { fileName: file.name }),
    expiresAt: new Date(now().getTime() + ttlSeconds * 1000),
  };
}
