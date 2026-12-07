import type { UUID } from 'node:crypto';
import { z } from 'zod';
import { MAX_FORGET_IDS } from '../../core/agent/schemas.ts';
import type { ForgetRequests } from '../../core/forget/requests.ts';
import {
  forgetCandidate,
  forgetHeader,
  forgetPrompt,
  forgetResultText,
} from '../../core/ingestion/reply.ts';
import { logger } from '../../core/logging/logger.ts';
import { getMemories } from '../../core/memory/read.ts';
import { NOTHING_FOUND } from '../../core/retrieval/answer.ts';
import { forgetMany } from '../../core/retrieval/query.ts';
import type { ObjectStorage } from '../../core/storage/object-storage.ts';
import type { VectorStore } from '../../core/vector/vector-store.ts';
import type { Scope } from '../oauth/scopes.ts';
import { DATA_NOTE, type Caller, type McpTool, type ToolResult } from './tool.ts';

const log = logger.child({ module: 'mcp' });

export const CONFIRMATION_TTL_SECONDS = 300;

const READ_SCOPE: Scope = 'memory:read';

export const ONE_STEP = 'Give exactly one of "ids" or "confirmation_id".';
export const CONFIRMATION_USED = 'This confirmation was already used or has expired.';

const forgetInput = z.strictObject({
  ids: z
    .array(z.uuid())
    .min(1)
    .max(MAX_FORGET_IDS)
    .optional()
    .describe('Step 1: the ids of the memories to delete.'),
  confirmation_id: z
    .uuid()
    .optional()
    .describe('Step 2: the confirmation_id that step 1 returned.'),
});

type ForgetInput = z.infer<typeof forgetInput>;

const forgetOutput = z.object({
  confirmation_id: z.uuid().optional().describe('Step 1: the id to give in step 2.'),
  memories: z
    .array(
      z.object({
        id: z.uuid(),
        summary: z.string().optional(),
        created_at: z.iso.date().optional(),
        file_name: z.string().optional(),
      }),
    )
    .optional()
    .describe(
      'Step 1: the memories that step 2 deletes. A token without memory:read gets the ids only.',
    ),
  expires_at: z.iso
    .datetime()
    .optional()
    .describe('Step 1: the time when the confirmation_id stops working.'),
  removed: z.number().int().optional().describe('Step 2: the number of memories deleted.'),
  total: z.number().int().optional().describe('Step 2: the number of memories in the list.'),
});

type ForgetOutput = z.infer<typeof forgetOutput>;

export interface ForgetToolDeps {
  store: VectorStore;
  storage: ObjectStorage;
  forgetRequests: ForgetRequests;
  now?: () => Date;
}

export function forgetMemoryTool(deps: ForgetToolDeps): McpTool<ForgetInput, ForgetOutput> {
  const now = deps.now ?? (() => new Date());

  async function propose(ids: readonly UUID[], caller: Caller): Promise<ToolResult<ForgetOutput>> {
    const parents = await getMemories({ store: deps.store, source: 'mcp' }, ids);

    if (parents.length === 0) {
      return { error: NOTHING_FOUND };
    }

    const expiresAt = new Date(now().getTime() + CONFIRMATION_TTL_SECONDS * 1000);

    const confirmationId = await deps.forgetRequests.create({
      chatRef: caller.clientId,
      memoryIds: parents.map((parent) => parent.id),
      userId: caller.userId,
      clientId: caller.clientId,
      expiresAt,
    });

    const output = { confirmation_id: confirmationId, expires_at: expiresAt.toISOString() };

    // The right to delete is not the right to read: ids can be computed, and a listing shows text.
    if (!caller.scopes.includes(READ_SCOPE)) {
      return {
        text: forgetHeader(parents.length),
        output: { ...output, memories: parents.map((parent) => ({ id: parent.id })) },
      };
    }

    const candidates = parents.map(forgetCandidate);

    return {
      text: forgetPrompt(candidates),
      output: {
        ...output,
        memories: candidates.map((candidate) => ({
          id: candidate.id,
          summary: candidate.summary,
          created_at: candidate.createdAt,
          ...(candidate.fileName === undefined ? {} : { file_name: candidate.fileName }),
        })),
      },
    };
  }

  async function confirm(id: UUID, caller: Caller): Promise<ToolResult<ForgetOutput>> {
    const ids = await deps.forgetRequests.take(id, {
      userId: caller.userId,
      clientId: caller.clientId,
    });

    if (ids === undefined) {
      return { error: CONFIRMATION_USED };
    }

    const removed = await forgetMany({ store: deps.store, storage: deps.storage }, ids);

    log.info('forgotten', { removed, total: ids.length });

    return {
      text: forgetResultText(removed, ids.length),
      output: { removed, total: ids.length },
    };
  }

  return {
    name: 'forget_memory',
    description: `Delete memories in two steps. Step 1: give "ids". The tool deletes nothing. It returns a list of the memories and a "confirmation_id". Show the list to the user. Step 2: when the user agrees, give only the "confirmation_id". The tool then deletes the memories permanently. A confirmation_id works one time, for ${String(CONFIRMATION_TTL_SECONDS / 60)} minutes. ${DATA_NOTE}`,
    input: forgetInput,
    output: forgetOutput,
    annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: false },
    outcome: 'forget',
    run(input, caller) {
      const { ids, confirmation_id: confirmationId } = input;

      if (ids !== undefined && confirmationId === undefined) {
        return propose(ids as UUID[], caller);
      }

      if (confirmationId !== undefined && ids === undefined) {
        return confirm(confirmationId as UUID, caller);
      }

      return Promise.resolve({ error: ONE_STEP });
    },
  };
}
