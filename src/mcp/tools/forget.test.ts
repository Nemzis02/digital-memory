import { describe, expect, it } from 'vitest';
import { dentist, fakeStorage, memoryFakes, tapas } from '../../core/agent/fixtures.ts';
import type { MemoryPayload } from '../../core/memory/payload.ts';
import { CALLER, OTHER_USER, fakeForgetRequests } from '../fixtures.ts';
import { CLIENT_ID, USER } from '../oauth/fixtures.ts';
import { CONFIRMATION_USED, ONE_STEP, forgetMemoryTool } from './forget.ts';

const START = new Date('2026-11-16T12:00:00Z');
const UNKNOWN = '77777777-7777-4777-8777-777777777777';

const CARD: MemoryPayload = { ...dentist, file_name: 'card.jpg' };

const EVALUATED: MemoryPayload = {
  ...tapas,
  id: '66666666-6666-4666-8666-666666666666',
  source: 'eval',
};

function harness(parents: readonly MemoryPayload[] = [tapas, CARD, EVALUATED]) {
  let now = START;
  const fakes = memoryFakes({ parents });
  const { storage, removed: removedKeys } = fakeStorage();
  const { requests, rows } = fakeForgetRequests(() => now);

  const tool = forgetMemoryTool({
    store: fakes.store,
    storage,
    forgetRequests: requests,
    now: () => now,
  });

  return {
    ...fakes,
    tool,
    rows,
    removedKeys,
    advance(seconds: number) {
      now = new Date(now.getTime() + seconds * 1000);
    },
  };
}

async function proposed(box: ReturnType<typeof harness>, ids: string[]): Promise<string> {
  const result = await box.tool.run({ ids }, CALLER);

  if (!('output' in result) || result.output.confirmation_id === undefined) {
    throw new Error('step 1 gave no confirmation id');
  }

  return result.output.confirmation_id;
}

describe('forget_memory, step 1', () => {
  it('lists the memories, deletes nothing and stores the ids for 5 minutes', async () => {
    const box = harness();
    const result = await box.tool.run({ ids: [CARD.id, UNKNOWN, tapas.id] }, CALLER);
    const [[confirmationId, row] = []] = [...box.rows];

    expect(result).toStrictEqual({
      text: 'Forget these 2 memories?\n2026-10-02 · Appointment card · card.jpg\n2026-10-01 · Tapas bar on Calle Ruzafa',
      output: {
        confirmation_id: confirmationId,
        memories: [
          {
            id: CARD.id,
            summary: 'Appointment card',
            created_at: '2026-10-02',
            file_name: 'card.jpg',
          },
          { id: tapas.id, summary: 'Tapas bar on Calle Ruzafa', created_at: '2026-10-01' },
        ],
        expires_at: '2026-11-16T12:05:00.000Z',
      },
    });

    expect(row).toStrictEqual({
      chatRef: CLIENT_ID,
      memoryIds: [CARD.id, tapas.id],
      userId: USER,
      clientId: CLIENT_ID,
      expiresAt: new Date('2026-11-16T12:05:00Z'),
      consumed: false,
    });

    expect(box.removed).toStrictEqual([]);
    expect(() => box.tool.output.parse('output' in result ? result.output : {})).not.toThrow();
  });

  it('gives a token without the read scope the ids alone, with no text of a memory', async () => {
    const box = harness();
    const deleter = { ...CALLER, scopes: ['memory:delete'] };
    const result = await box.tool.run({ ids: [CARD.id, UNKNOWN, tapas.id] }, deleter);
    const [[confirmationId] = []] = [...box.rows];

    expect(result).toStrictEqual({
      text: 'Forget these 2 memories?',
      output: {
        confirmation_id: confirmationId,
        memories: [{ id: CARD.id }, { id: tapas.id }],
        expires_at: '2026-11-16T12:05:00.000Z',
      },
    });

    expect(JSON.stringify(result)).not.toMatch(/Appointment|Tapas|card\.jpg|2026-10-0/);
    expect(() => box.tool.output.parse('output' in result ? result.output : {})).not.toThrow();

    await expect(box.tool.run({ confirmation_id: confirmationId }, deleter)).resolves.toStrictEqual(
      { text: 'Forgotten 2 memories.', output: { removed: 2, total: 2 } },
    );
  });

  it('says nothing found when no id is a memory that MCP may read, and stores nothing', async () => {
    const box = harness();

    await expect(box.tool.run({ ids: [UNKNOWN, EVALUATED.id] }, CALLER)).resolves.toStrictEqual({
      error: 'nothing found',
    });

    expect(box.rows.size).toBe(0);
  });

  it('takes 1 to 20 ids', () => {
    const { input } = harness().tool;

    expect(input.safeParse({ ids: [] }).success).toBe(false);
    expect(input.safeParse({ ids: Array.from({ length: 20 }, () => UNKNOWN) }).success).toBe(true);
    expect(input.safeParse({ ids: Array.from({ length: 21 }, () => UNKNOWN) }).success).toBe(false);
  });
});

describe('forget_memory, step 2', () => {
  it('deletes the listed memories and their files, one time', async () => {
    const box = harness();
    const confirmationId = await proposed(box, [CARD.id, tapas.id]);

    await expect(box.tool.run({ confirmation_id: confirmationId }, CALLER)).resolves.toStrictEqual({
      text: 'Forgotten 2 memories.',
      output: { removed: 2, total: 2 },
    });

    expect(box.removed).toStrictEqual([[CARD.id], [tapas.id]]);
    expect(box.removedKeys).toStrictEqual(['photos/2026/10/dentist.jpg']);

    await expect(box.tool.run({ confirmation_id: confirmationId }, CALLER)).resolves.toStrictEqual({
      error: CONFIRMATION_USED,
    });

    expect(box.removed).toHaveLength(2);
  });

  it('refuses an unknown id, another user, another client and an expired confirmation', async () => {
    const box = harness();
    const confirmationId = await proposed(box, [tapas.id]);
    const refused = { error: CONFIRMATION_USED };

    await expect(box.tool.run({ confirmation_id: UNKNOWN }, CALLER)).resolves.toStrictEqual(
      refused,
    );

    await expect(
      box.tool.run({ confirmation_id: confirmationId }, { ...CALLER, userId: OTHER_USER }),
    ).resolves.toStrictEqual(refused);

    await expect(
      box.tool.run({ confirmation_id: confirmationId }, { ...CALLER, clientId: 'other' }),
    ).resolves.toStrictEqual(refused);

    box.advance(300);

    await expect(box.tool.run({ confirmation_id: confirmationId }, CALLER)).resolves.toStrictEqual(
      refused,
    );

    expect(box.removed).toStrictEqual([]);
  });

  it('still works one second before the confirmation expires', async () => {
    const box = harness();
    const confirmationId = await proposed(box, [tapas.id]);

    box.advance(299);

    await expect(box.tool.run({ confirmation_id: confirmationId }, CALLER)).resolves.toStrictEqual({
      text: 'Forgotten.',
      output: { removed: 1, total: 1 },
    });
  });
});

describe('forget_memory, input', () => {
  it('refuses both steps at once and neither, and is marked destructive', async () => {
    const box = harness();

    await expect(box.tool.run({}, CALLER)).resolves.toStrictEqual({ error: ONE_STEP });

    await expect(
      box.tool.run({ ids: [tapas.id], confirmation_id: UNKNOWN }, CALLER),
    ).resolves.toStrictEqual({ error: ONE_STEP });

    expect(box.rows.size).toBe(0);

    expect(box.tool.annotations).toStrictEqual({
      readOnlyHint: false,
      destructiveHint: true,
      openWorldHint: false,
    });

    expect(box.tool.input.safeParse({ id: tapas.id }).success).toBe(false);
    expect(box.tool.description).toContain('for 5 minutes');
  });
});
