import { describe, expect, it } from 'vitest';
import { SAVED, dentist } from '../agent/fixtures.ts';
import {
  filed,
  filedMemory,
  forgetCandidate,
  forgetHeader,
  forgetPrompt,
  forgetResultText,
  formatAnswer,
  present,
  savedReply,
} from './reply.ts';

const PARENT = '6b1e8a2c-9d4f-4c7a-8e1b-3a5d7c9e0f12';
const OTHER = 'a1b2c3d4-e5f6-4a7b-8c9d-0e1f2a3b4c5d';
const KEY = 'documents/2026/10/11111111-1111-4111-8111-111111111111.txt';

describe('formatAnswer', () => {
  it('attaches cited files and links cited pages, keeping keys out of the text', () => {
    const reply = formatAnswer({
      answer: 'Tuesday at 10.',
      citations: [
        {
          id: PARENT,
          summary: 'Appointment card',
          file: { key: 'photos/2026/03/dentist.jpg', type: 'photo' },
        },
        { id: OTHER, summary: 'Paella page', url: 'https://example.com/paella' },
      ],
    });

    expect(reply).toStrictEqual({
      text: 'Tuesday at 10.\n\nPaella page',
      html: 'Tuesday at 10.\n\n<a href="https://example.com/paella">Paella page</a>',
      files: [{ key: 'photos/2026/03/dentist.jpg', type: 'photo', summary: 'Appointment card' }],
    });
  });

  it('renders markdown as telegram html and keeps the text as markdown', () => {
    const reply = formatAnswer({ answer: '**Tuesday** at 10.\n\n- card', citations: [] });

    expect(reply.text).toBe('**Tuesday** at 10.\n\n- card');
    expect(reply.html).toBe('<b>Tuesday</b> at 10.\n\n• card');
  });

  it('escapes the answer and the summary inside the link', () => {
    const reply = formatAnswer({
      answer: 'a < b & c',
      citations: [
        {
          id: PARENT,
          summary: 'card</a><a href="https://evil.example">',
          url: 'https://signed.example/a.jpg?q="1"',
        },
      ],
    });

    expect(reply.text).toBe('a < b & c\n\ncard</a><a href="https://evil.example">');
    expect(reply.text).not.toContain('signed.example');

    expect(reply.html).toBe(
      [
        'a &lt; b &amp; c',
        '',
        '<a href="https://signed.example/a.jpg?q=&quot;1&quot;">card&lt;/a&gt;&lt;a href="https://evil.example"&gt;</a>',
      ].join('\n'),
    );
  });
});

describe('present', () => {
  it('clips the text at the telegram limit and leaves the html for the bot to split', () => {
    const reply = present({
      text: 'a'.repeat(5000),
      html: 'a'.repeat(5000),
      keyboard: 'none',
    });

    expect(reply.text).toHaveLength(4096);
    expect(reply.html).toHaveLength(5000);
  });

  it('returns a reply within the limit unchanged', () => {
    const reply = { text: 'short', keyboard: 'none' } as const;

    expect(present(reply)).toBe(reply);
  });
});

describe('forgetPrompt', () => {
  const card = {
    id: '6b1e8a2c-9d4f-4c7a-8e1b-3a5d7c9e0f12' as const,
    summary: 'Appointment card',
    createdAt: '2026-10-02',
  };

  it('lists one memory with its date, summary and file name', () => {
    expect(forgetPrompt([{ ...card, fileName: 'card.jpg' }])).toBe(
      'Forget this memory?\n2026-10-02 · Appointment card · card.jpg',
    );
  });

  it('counts several memories and leaves out the file part when there is no file', () => {
    expect(
      forgetPrompt([
        card,
        {
          id: 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee',
          summary: 'Programa oficial de les Falles 2023',
          createdAt: '2026-10-23',
          fileName: 'las fallas.pdf',
        },
      ]),
    ).toBe(
      'Forget these 2 memories?\n2026-10-02 · Appointment card\n2026-10-23 · Programa oficial de les Falles 2023 · las fallas.pdf',
    );
  });
});

describe('forgetCandidate', () => {
  it('carries the id, summary and saved day, and the file name only when there is one', () => {
    expect(forgetCandidate(dentist)).toStrictEqual({
      id: dentist.id,
      summary: 'Appointment card',
      createdAt: '2026-10-02',
    });

    expect(forgetCandidate({ ...dentist, file_name: 'card.jpg' })).toStrictEqual({
      id: dentist.id,
      summary: 'Appointment card',
      createdAt: '2026-10-02',
      fileName: 'card.jpg',
    });
  });
});

describe('forgetResultText', () => {
  it('says what went for one, for all, for some and for none', () => {
    expect(forgetResultText(1, 1)).toBe('Forgotten.');
    expect(forgetResultText(0, 1)).toBe('nothing found');
    expect(forgetResultText(3, 3)).toBe('Forgotten 3 memories.');
    expect(forgetResultText(0, 3)).toBe('nothing found');

    expect(forgetResultText(2, 3)).toBe('Forgotten 2 of 3 memories. The others were already gone.');
  });
});

describe('forgetHeader', () => {
  it('counts the memories, with one form for a single memory', () => {
    expect(forgetHeader(1)).toBe('Forget this memory?');
    expect(forgetHeader(3)).toBe('Forget these 3 memories?');
  });
});

describe('filedMemory', () => {
  it('reads how a saved memory was filed from its payload', () => {
    expect(filedMemory(dentist)).toStrictEqual({
      id: dentist.id,
      summary: 'Appointment card',
      category: 'health',
      kind: 'event',
      tags: ['#dentist'],
    });
  });
});

describe('filed', () => {
  it('keeps how the save was filed and leaves out the storage key', () => {
    expect(filed(SAVED)).toStrictEqual({
      id: SAVED.id,
      summary: 'Tapas bar on Calle Ruzafa',
      category: 'food',
      kind: 'recommendation',
      tags: ['#tapas'],
    });
  });
});

describe('savedReply', () => {
  it('leads with the kind and category, then the summary and the tags', () => {
    const text = savedReply({
      id: '22222222-2222-4222-8222-222222222222',
      summary: 'Tapas at Bar Pepe.',
      category: 'food',
      kind: 'recommendation',
      tags: ['#tapas', '#valencia'],
      key: KEY,
      points: 2,
    });

    expect(text).toBe('Saved recommendation · food\nTapas at Bar Pepe.\n#tapas #valencia');
  });

  it('omits the tag line when nothing was tagged', () => {
    const text = savedReply({
      id: '22222222-2222-4222-8222-222222222222',
      summary: 'A note.',
      category: 'other',
      kind: 'note',
      tags: [],
      key: KEY,
      points: 2,
    });

    expect(text).toBe('Saved note · other\nA note.');
  });
});
