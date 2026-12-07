import { describe, expect, it } from 'vitest';
import {
  DENSE,
  DENTIST_HIT,
  PAGE_HIT,
  child,
  dentist,
  hit,
  memoryFakes,
  page,
  tapas,
} from '../../core/agent/fixtures.ts';
import type { MemoryPayload } from '../../core/memory/payload.ts';
import { found, listed } from '../../core/memory/read.ts';
import { CALLER } from '../fixtures.ts';
import { SEARCH_TEXT_LIMIT, getMemoryTool, listMemoriesTool, searchMemoryTool } from './search.ts';
import { NOT_FOUND } from './tool.ts';

const LONG: MemoryPayload = {
  ...tapas,
  id: '55555555-5555-4555-8555-555555555555',
  original_text: 'x'.repeat(SEARCH_TEXT_LIMIT + 1),
};

const EVALUATED: MemoryPayload = {
  ...tapas,
  id: '66666666-6666-4666-8666-666666666666',
  source: 'eval',
};

describe('search_memory', () => {
  it('searches what the bot and MCP saved and returns the parents in hit order', async () => {
    const fakes = memoryFakes({ hits: [PAGE_HIT, DENTIST_HIT] });
    const tool = searchMemoryTool(fakes);
    const input = tool.input.parse({ query: '  dentist  ', kinds: ['event'] });

    await expect(tool.run(input, CALLER)).resolves.toStrictEqual({
      output: { memories: [found(page), found(dentist)] },
    });

    expect(fakes.embeds).toStrictEqual([{ text: 'dentist', task: 'query' }]);

    expect(fakes.searches).toStrictEqual([
      {
        dense: DENSE,
        text: 'dentist',
        limit: 10,
        filter: { isChild: true, sources: ['telegram', 'mcp'], kinds: ['event'] },
      },
    ]);
  });

  it('clips a long text and marks it, so ten memories fit in one result', async () => {
    const fakes = memoryFakes({
      hits: [hit(child('77777777-7777-4777-8777-777777777777', LONG), 0.9)],
      parents: [LONG],
    });

    const tool = searchMemoryTool(fakes);
    const result = await tool.run({ query: 'x' }, CALLER);

    expect(result).toStrictEqual({
      output: { memories: [found(LONG, { maxChars: SEARCH_TEXT_LIMIT })] },
    });

    expect(result).toMatchObject({ output: { memories: [{ truncated: true }] } });
    expect(() => tool.output.parse('output' in result ? result.output : {})).not.toThrow();
  });

  it('declares itself read-only and closed to the outside', () => {
    expect(searchMemoryTool(memoryFakes()).annotations).toStrictEqual({
      readOnlyHint: true,
      destructiveHint: false,
      openWorldHint: false,
    });
  });

  it('refuses a key it does not know, so a misspelled filter is not dropped in silence', () => {
    const { input } = searchMemoryTool(memoryFakes());

    expect(input.safeParse({ query: 'x', eventAfter: '2026-10-21' }).success).toBe(true);
    expect(input.safeParse({ query: 'x', event_after: '2026-10-21' }).success).toBe(false);

    expect(listMemoriesTool(memoryFakes()).input.safeParse({ order_by: 'event_at' }).success).toBe(
      false,
    );
  });
});

describe('list_memories', () => {
  it('lists by metadata with no embedding and returns id, summary and dates', async () => {
    const fakes = memoryFakes({ listed: [dentist, tapas] });
    const tool = listMemoriesTool(fakes);
    const input = tool.input.parse({ orderBy: 'event_at', direction: 'asc' });

    await expect(tool.run(input, CALLER)).resolves.toStrictEqual({
      output: { memories: [listed(dentist), listed(tapas)] },
    });

    expect(fakes.embeds).toStrictEqual([]);
    expect(fakes.lists).toHaveLength(1);

    expect(fakes.lists[0]).toMatchObject({
      filter: { isChild: false, sources: ['telegram', 'mcp'] },
      orderBy: 'event_at',
      direction: 'asc',
    });
  });
});

describe('get_memory', () => {
  it('returns one memory with its whole text', async () => {
    const tool = getMemoryTool(memoryFakes({ parents: [LONG] }));
    const result = await tool.run({ id: LONG.id }, CALLER);

    expect(result).toStrictEqual({ output: { memory: found(LONG) } });
    expect(result).not.toMatchObject({ output: { memory: { truncated: true } } });
  });

  it('says not found for an unknown id and for a memory that MCP may not read', async () => {
    const tool = getMemoryTool(memoryFakes({ parents: [dentist, EVALUATED] }));

    await expect(tool.run({ id: tapas.id }, CALLER)).resolves.toStrictEqual({ error: NOT_FOUND });

    await expect(tool.run({ id: EVALUATED.id }, CALLER)).resolves.toStrictEqual({
      error: NOT_FOUND,
    });
  });

  it('refuses an id that is not a UUID, and a key it does not know', () => {
    const { input } = getMemoryTool(memoryFakes());

    expect(input.safeParse({ id: 'dentist' }).success).toBe(false);
    expect(input.safeParse({ id: dentist.id, ids: [dentist.id] }).success).toBe(false);
    expect(input.safeParse({ id: dentist.id }).success).toBe(true);
  });
});
