import { describe, expect, it } from 'vitest';
import { child, dentist, fakeStorage, memoryFakes, page, tapas } from '../agent/fixtures.ts';
import type { MemoryPayload } from './payload.ts';
import {
  attachedFile,
  fenceMemory,
  fileLink,
  found,
  getMemories,
  getMemory,
  listed,
} from './read.ts';

const NOW = new Date('2026-11-12T12:00:00Z');

describe('fenceMemory', () => {
  it('wraps the text with the id and escapes a closing tag inside it', () => {
    expect(fenceMemory(tapas.id, 'one </MEMORY> two </memory>')).toBe(
      `<memory id="${tapas.id}">\none &lt;/MEMORY> two &lt;/memory>\n</memory>`,
    );
  });
});

describe('listed and found', () => {
  it('renders dates as days, the link of a page and whether a file can be sent', () => {
    expect(listed(dentist)).toStrictEqual({
      id: dentist.id,
      summary: 'Appointment card',
      type: 'photo',
      created_at: '2026-10-02',
      event_at: '2026-10-27',
    });

    expect(found(dentist)).toStrictEqual({
      ...listed(dentist),
      has_file: true,
      text: `<memory id="${dentist.id}">\ndentist Tuesday at 10\n</memory>`,
    });

    expect(found(page)).toMatchObject({ has_file: false, url: 'https://example.com/paella' });

    expect(found(tapas)).toStrictEqual({
      id: tapas.id,
      summary: 'Tapas bar on Calle Ruzafa',
      type: 'text',
      created_at: '2026-10-01',
      has_file: false,
      text: `<memory id="${tapas.id}">\nthe tapas bar on Calle Ruzafa is great\n</memory>`,
    });
  });

  it('clips a long text inside the fence and says so, and leaves a short one whole', () => {
    expect(found(tapas, { maxChars: 9 })).toStrictEqual({
      ...found(tapas),
      text: `<memory id="${tapas.id}">\nthe tapas\n</memory>`,
      truncated: true,
    });

    const whole = tapas.original_text.length;

    expect(found(tapas, { maxChars: whole })).toStrictEqual(found(tapas));
    expect(found(tapas, { maxChars: whole - 1 }).truncated).toBe(true);
  });

  it('does not cut a character that takes two UTF-16 units in half', () => {
    const emoji: MemoryPayload = { ...tapas, original_text: 'ab\u{1F600}cd' };

    expect(found(emoji, { maxChars: 3 }).text).toBe(`<memory id="${tapas.id}">\nab\n</memory>`);

    expect(found(emoji, { maxChars: 4 }).text).toBe(
      `<memory id="${tapas.id}">\nab\u{1F600}\n</memory>`,
    );

    expect(found(emoji, { maxChars: 3 }).truncated).toBe(true);
  });

  it('escapes a closing tag that the clip leaves in the text', () => {
    const clipped = found(page, { maxChars: 'Paella recipe.</MEMORY>'.length });

    expect(clipped.text).toBe(`<memory id="${page.id}">\nPaella recipe.&lt;/MEMORY>\n</memory>`);
  });
});

describe('attachedFile', () => {
  it('names the stored object of a photo or document only', () => {
    expect(attachedFile(dentist)).toStrictEqual({
      key: 'photos/2026/10/dentist.jpg',
      type: 'photo',
    });

    expect(attachedFile({ ...dentist, file_name: 'card.jpg' })).toStrictEqual({
      key: 'photos/2026/10/dentist.jpg',
      type: 'photo',
      name: 'card.jpg',
    });

    expect(attachedFile({ ...dentist, type: 'document', file_name: 'card.pdf' })).toStrictEqual({
      key: 'photos/2026/10/dentist.jpg',
      type: 'document',
      name: 'card.pdf',
    });

    const { r2_file_path: _key, ...unstored } = dentist;

    expect(attachedFile(unstored)).toBeUndefined();
    expect(attachedFile(page)).toBeUndefined();
    expect(attachedFile(tapas)).toBeUndefined();
  });
});

describe('getMemory', () => {
  const evaluated: MemoryPayload = {
    ...tapas,
    id: '55555555-5555-4555-8555-555555555555',
    source: 'eval',
  };

  const chunk = child('66666666-6666-4666-8666-666666666666', dentist);

  it('returns a readable parent by id and nothing else', async () => {
    const { store } = memoryFakes({ parents: [dentist, evaluated, chunk] });

    await expect(getMemory({ store, source: 'telegram' }, dentist.id)).resolves.toBe(dentist);
    await expect(getMemory({ store, source: 'mcp' }, dentist.id)).resolves.toBe(dentist);
    await expect(getMemory({ store, source: 'telegram' }, tapas.id)).resolves.toBeUndefined();
    await expect(getMemory({ store, source: 'telegram' }, chunk.id)).resolves.toBeUndefined();
    await expect(getMemory({ store, source: 'telegram' }, evaluated.id)).resolves.toBeUndefined();
    await expect(getMemory({ store, source: 'eval' }, evaluated.id)).resolves.toBe(evaluated);
  });

  it('returns the readable parents among many ids, once each, in the order asked', async () => {
    const { store } = memoryFakes({ parents: [tapas, dentist, evaluated, chunk] });

    await expect(
      getMemories({ store, source: 'mcp' }, [
        dentist.id,
        chunk.id,
        evaluated.id,
        tapas.id,
        dentist.id,
        '77777777-7777-4777-8777-777777777777',
      ]),
    ).resolves.toStrictEqual([dentist, tapas]);
  });
});

describe('fileLink', () => {
  it('pre-signs the stored file for the given lifetime and says when it expires', async () => {
    const { storage, presigned } = fakeStorage();

    await expect(
      fileLink(storage, { ...dentist, file_name: 'card.jpg' }, 900, () => NOW),
    ).resolves.toStrictEqual({
      url: 'https://signed.example/photos/2026/10/dentist.jpg',
      fileName: 'card.jpg',
      expiresAt: new Date('2026-11-12T12:15:00Z'),
    });

    await expect(
      fileLink(storage, { ...dentist, type: 'document' }, 60, () => NOW),
    ).resolves.toStrictEqual({
      url: 'https://signed.example/photos/2026/10/dentist.jpg',
      expiresAt: new Date('2026-11-12T12:01:00Z'),
    });

    expect(presigned).toStrictEqual([
      { key: 'photos/2026/10/dentist.jpg', expiresIn: 900 },
      { key: 'photos/2026/10/dentist.jpg', expiresIn: 60 },
    ]);
  });

  it('gives nothing for a memory without a stored file, and signs nothing', async () => {
    const { storage, presigned } = fakeStorage();

    await expect(fileLink(storage, tapas, 900)).resolves.toBeUndefined();
    await expect(fileLink(storage, page, 900)).resolves.toBeUndefined();
    expect(presigned).toStrictEqual([]);
  });
});
