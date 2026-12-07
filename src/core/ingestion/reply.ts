import type { UUID } from 'node:crypto';
import { toTelegramHTML } from 'md-to-telegram';
import type { MemoryPayload } from '../memory/payload.ts';
import { day } from '../memory/read.ts';
import type { IngestResult } from '../pipeline/graph.ts';
import { NOTHING_FOUND, type Answer, type CitationFile } from '../retrieval/answer.ts';

// sendMessage rejects anything longer, and a synthesised answer can exceed it.
const TELEGRAM_TEXT_LIMIT = 4096;

export interface ReplyFile extends CitationFile {
  summary: string;
}

export interface ForgetCandidate {
  id: UUID;
  summary: string;
  createdAt: string;
  fileName?: string;
}

interface PlainReply {
  text: string;
  html?: string;
  files?: ReplyFile[];
  keyboard: 'undo' | 'none';
}

export type TurnReply =
  | PlainReply
  | { text: string; html?: string; keyboard: 'forget'; candidates: readonly ForgetCandidate[] };

export type RouteReply =
  PlainReply | { text: string; html?: string; keyboard: 'forget'; requestId: UUID };

function clip(text: string): string {
  return text.length <= TELEGRAM_TEXT_LIMIT ? text : text.slice(0, TELEGRAM_TEXT_LIMIT);
}

/** Clips the plain text to what sendMessage accepts; the HTML is split by the bot instead. */
export function present<T extends TurnReply | RouteReply>(reply: T): T {
  const text = clip(reply.text);

  return text === reply.text ? reply : { ...reply, text };
}

export function forgetHeader(count: number): string {
  return count === 1 ? 'Forget this memory?' : `Forget these ${String(count)} memories?`;
}

/** The confirmation lists each memory, so the user sees what goes before the press. */
export function forgetPrompt(candidates: readonly ForgetCandidate[]): string {
  const header = forgetHeader(candidates.length);

  const lines = candidates.map((candidate) =>
    [
      candidate.createdAt,
      candidate.summary,
      ...(candidate.fileName === undefined ? [] : [candidate.fileName]),
    ].join(' · '),
  );

  return [header, ...lines].join('\n');
}

export function forgetCandidate(memory: MemoryPayload): ForgetCandidate {
  return {
    id: memory.id,
    summary: memory.summary,
    createdAt: day(memory.created_at),
    ...(memory.file_name === undefined ? {} : { fileName: memory.file_name }),
  };
}

/** What a confirmed forget did, when `removed` of the `total` listed memories still existed. */
export function forgetResultText(removed: number, total: number): string {
  if (removed === 0) {
    return NOTHING_FOUND;
  }

  if (total === 1) {
    return 'Forgotten.';
  }

  if (removed === total) {
    return `Forgotten ${String(total)} memories.`;
  }

  return `Forgotten ${String(removed)} of ${String(total)} memories. The others were already gone.`;
}

export type FiledMemory = Pick<IngestResult, 'id' | 'summary' | 'category' | 'kind' | 'tags'>;

/** How a save was filed, without the storage key. */
export function filed(result: IngestResult): FiledMemory {
  return {
    id: result.id,
    summary: result.summary,
    category: result.category,
    kind: result.kind,
    tags: result.tags,
  };
}

/** The same shape for a memory that is already saved. */
export function filedMemory(memory: MemoryPayload): FiledMemory {
  return {
    id: memory.id,
    summary: memory.summary,
    category: memory.metadata.category,
    kind: memory.metadata.kind,
    tags: memory.metadata.tags,
  };
}

export function savedReply(result: IngestResult): string {
  return [`Saved ${result.kind} · ${result.category}`, result.summary, result.tags.join(' ')]
    .filter((line) => line !== '')
    .join('\n');
}

export function escapeHtml(value: string): string {
  return value.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');
}

/** Renders an answer as plain text and Telegram HTML; cited files ride along instead of a line. */
export function formatAnswer(answer: Answer): { text: string; html: string; files?: ReplyFile[] } {
  const lines = [answer.answer];
  const htmlLines = [toTelegramHTML(answer.answer).text];
  const files: ReplyFile[] = [];

  for (const citation of answer.citations) {
    const file = citation.file;

    if (file !== undefined) {
      files.push({ ...file, summary: citation.summary });
      continue;
    }

    lines.push('', citation.summary);

    const url = citation.url;

    if (url === undefined) {
      htmlLines.push('', escapeHtml(citation.summary));
      continue;
    }

    const href = escapeHtml(url).replaceAll('"', '&quot;');

    htmlLines.push('', `<a href="${href}">${escapeHtml(citation.summary)}</a>`);
  }

  return {
    text: lines.join('\n'),
    html: htmlLines.join('\n'),
    ...(files.length === 0 ? {} : { files }),
  };
}
