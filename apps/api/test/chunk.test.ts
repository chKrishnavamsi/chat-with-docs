import { describe, expect, test } from 'vitest';
import { chunk, type Chunk } from '../src/ingest/chunk.js';
import { extract, type Unit } from '../src/ingest/extract.js';
import { pdf, rows } from './fixtures.js';

const prose = (text: string, page: number | null = null, section: string | null = null): Unit => ({ text, page, section });
const header = 'Plan | Price | Seats';
const row = (text: string, page: number | null = null): Unit => ({ text, page, section: null, table: { header } });
const tokens = (c: Chunk) => Math.ceil(c.text.length / 3.5);

function check(units: Unit[], chunks: Chunk[]) {
  const all = units.map((u) => u.text).join('');
  chunks.forEach((c, i) => {
    expect(c.ordinal).toBe(i);
    expect(c.text).toBe(c.blocks.join('\n'));
    expect(tokens(c)).toBeLessThanOrEqual(480);
    expect(c.charStart).toBe(i === 0 ? 0 : chunks[i - 1]!.charEnd);
  });
  expect(chunks.at(-1)!.charEnd).toBe(all.length);
  return all;
}

describe('chunk', () => {
  test('packs sentences up to about 400 tokens', () => {
    const units = Array.from({ length: 60 }, (_, i) => prose(`Sentence number ${i} says something modest.`));
    const out = chunk(units);
    check(units, out);
    expect(out.length).toBeGreaterThan(1);
    for (const c of out) expect(tokens(c)).toBeLessThanOrEqual(400);
    expect(out.flatMap((c) => c.blocks)).toEqual(units.map((u) => u.text));
  });

  test('never spans two PDF pages or two sections', () => {
    const units = [prose('One.', 1, null), prose('Two.', 2, null), prose('Three.', 2, 'B')];
    expect(chunk(units).map((c) => [c.page, c.section, c.text])).toEqual([[1, null, 'One.'], [2, null, 'Two.'], [2, 'B', 'Three.']]);
  });

  test('keeps a lone heading with the text under it', () => {
    const units = [prose('Guide', null, 'Guide'), prose('Setup', null, 'Setup'), prose('Plug it in.', null, 'Setup')];
    expect(chunk(units).map((c) => [c.section, c.text])).toEqual([['Setup', 'Guide\nSetup\nPlug it in.']]);
  });

  test('splits a 100-row table only between rows and repeats the header', () => {
    const units = [row(header), ...Array.from({ length: 100 }, (_, i) => row(`Plan ${i} | $${i} per month | ${i * 10} seats`))];
    const out = chunk(units);
    expect(out.length).toBeGreaterThan(1);
    for (const c of out) {
      expect(c.blocks[0]).toBe(header);
      expect(tokens(c)).toBeLessThanOrEqual(480);
      expect(c.text).toBe(c.blocks.join('\n'));
    }
    expect(out.flatMap((c, i) => (i ? c.blocks.slice(1) : c.blocks))).toEqual(units.map((u) => u.text));
    const all = units.map((u) => u.text).join('');
    expect(out.map((c) => all.slice(c.charStart, c.charEnd)).join('')).toBe(all);
  });

  test('does not leave a header orphaned at the foot of a chunk', () => {
    const units = [prose('x'.repeat(1370)), row(header), row('Free | $0 | 1')];
    expect(chunk(units).map((c) => c.blocks.length)).toEqual([1, 2]);
  });

  test('repeats the header when a table continues on the next page', () => {
    const units = [row(header, 1), row('Free | $0 | 1', 1), row('Team | $12 | 10', 2)];
    const out = chunk(units);
    expect(out[1]!.blocks).toEqual([header, 'Team | $12 | 10']);
    expect(out[1]!.page).toBe(2);
    expect(out[1]!.charStart).toBe(out[0]!.charEnd);
  });

  test('does the same from a real PDF', async () => {
    const bytes = await pdf([
      [...rows([['Plan', 'Price', 'Seats']], 700, undefined, 18, true), ...rows([['Free', '$0', '1']], 718)],
      rows([['Team', '$12', '10'], ['Max', '$99', '500']], 60),
    ]);
    const out = chunk((await extract(bytes, 'pdf', { maxPages: 5 })).units);
    expect(out[1]!.blocks).toEqual([header, 'Team | $12 | 10', 'Max | $99 | 500']);
  });

  test.each([
    ['no spaces', 'a'.repeat(3000)],
    ['spaces', 'lorem ipsum '.repeat(250)],
    ['astral characters', '\u{1F600}'.repeat(1500)],
  ])('hard-splits a 3000-character sentence with %s', (_name, text) => {
    const units = [prose(text)];
    const out = chunk(units);
    expect(out.length).toBeGreaterThan(1);
    const all = check(units, out);
    for (const c of out) {
      expect(c.text).not.toMatch(/\p{Surrogate}/u);
      expect(all.slice(c.charStart, c.charEnd).trim()).toBe(c.text);
    }
  });

  test('splits an oversized table row and keeps the header on each piece', () => {
    const units = [row(header), row('word '.repeat(800).trim())];
    const out = chunk(units);
    for (const c of out) {
      expect(c.blocks[0]).toBe(header);
      expect(tokens(c)).toBeLessThanOrEqual(480);
    }
  });

  test('survives an absurdly long header', () => {
    const long = 'h '.repeat(2000).trim();
    const out = chunk([{ text: long, page: 1, section: null, table: { header: long } }, { text: 'a | b', page: 1, section: null, table: { header: long } }]);
    for (const c of out) expect(tokens(c)).toBeLessThanOrEqual(480);
  });

  test('stays fast on a huge unbroken string', { timeout: 3000 }, () => {
    const out = chunk([prose('a'.repeat(8_000_000))]);
    expect(out.at(-1)!.charEnd).toBe(8_000_000);
  });

  test('returns nothing for nothing', () => {
    expect(chunk([])).toEqual([]);
  });
});
