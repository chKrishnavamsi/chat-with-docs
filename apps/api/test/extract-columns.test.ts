// Pages set in columns are read one column at a time, and tables are still read across.
// All the content is made up.
import { readFile } from 'node:fs/promises';
import { describe, expect, test } from 'vitest';
import { chunk } from '../src/ingest/chunk.js';
import { extract } from '../src/ingest/extract.js';
import { pdf, rows, type Line } from './fixtures.js';

const read = async (lines: Line[]) => (await extract(await pdf([lines]), 'pdf', { maxPages: 5 })).units;
const texts = (units: { text: string }[]) => units.map((u) => u.text);

/** A column of lines. A line starting with "#" is a heading: bold and larger. */
const column = (x: number, top: number, step: number, content: string[]): Line[] =>
  content.map((raw, i) => {
    const heading = raw.startsWith('#');
    return { x, y: top + i * step, text: raw.replace(/^#/, ''), size: heading ? 13 : 9, bold: heading };
  });

/** The column's lines come out in order, with nothing from elsewhere among them or inside them. */
function expectTogether(all: string[], content: string[]) {
  const joined = all.join(' ');
  expect(joined).toContain(content.map((c) => c.replace(/^#/, '')).join(' '));
}

const side = ['#Abilities', 'Welding', 'Rigging', 'Forklift', '#Tongues', 'Dutch', 'Swahili', '#Pastimes', 'Rowing', 'Pottery'];
const main = [
  '#Experience',
  'Harbour crew lead at Quillon Docks',
  'Planned the weekly unloading rota for the night shift',
  'Checked the lifting gear before every single use',
  'Wrote the incident notes and sent them to the port',
  '#Training',
  'Crane ticket from the Meridian yard college',
  'First aid refresher taken every second spring',
  'Fire marshal course for the bonded warehouse',
  '#Referees',
  'Available from the dock office on request',
];
const header: Line[] = [
  { x: 36, y: 50, text: 'Rowan Placeholder', size: 22, bold: true },
  { x: 36, y: 76, text: 'A made-up person who loads and unloads imaginary ships in a harbour that does not exist anywhere', size: 9 },
];

describe('a sidebar beside a main column', () => {
  const page = [...header, ...column(25, 130, 21, side), ...column(172, 133, 16, main)];

  test('is read one column at a time, under the full-width header', async () => {
    const all = texts(await read(page));
    expectTogether(all, side);
    expectTogether(all, main);
    expect(all.join(' ').indexOf('imaginary ships')).toBeLessThan(all.join(' ').indexOf('Abilities'));
  });

  test('does not put the two columns in one passage', async () => {
    const chunks = chunk(await read(page));
    const mixed = chunks.filter((c) => /Welding|Pottery/.test(c.text) && /Harbour crew|Crane ticket/.test(c.text));
    expect(mixed).toEqual([]);
  });

  test('does not join an unfinished sidebar line to a main-column line in lower case', async () => {
    const lower = [...main];
    lower[0] = 'also answers the radio';
    const all = texts(await read([...column(25, 130, 21, side), ...column(172, 133, 16, lower)]));
    expect(all.some((t) => /Pottery.*radio/.test(t))).toBe(false);
  });

  test('keeps a bullet set apart from its text with that text, in its own column', async () => {
    const bullets: Line[] = [
      ...column(172, 100, 15, ['#Duties']),
      ...['Sweeps the quay', 'Counts the pallets', 'Locks the gate', 'Logs the tides'].flatMap((text, i) => [
        { x: 172, y: 120 + i * 15, text: '-', size: 9 },
        { x: 190, y: 120 + i * 15, text, size: 9 },
      ]),
    ];
    const units = await read([...column(25, 105, 22, side), ...bullets]);
    expect(units.some((u) => u.table)).toBe(false);
    expect(texts(units).join(' ')).toContain('- Sweeps the quay - Counts the pallets - Locks the gate - Logs the tides');
    expectTogether(texts(units), side);
  });

  test('still reads a table in the main column across', async () => {
    const plans = [['Vessel', 'Berth', 'Crew'], ['Auk', 'North', '4'], ['Tern', 'South', '6'], ['Skua', 'East', '5']];
    const units = await read([
      ...column(25, 100, 23, side),
      ...column(172, 100, 15, ['#Roster', 'The vessels handled this month are listed below.']),
      ...rows(plans, 140, [172, 300, 420]),
      ...column(172, 240, 15, ['#Notes', 'Berths change with the tide.', 'Crews are fixed.']),
    ]);
    expect(texts(units.filter((u) => u.table))).toEqual(plans.map((r) => r.join(' | ')));
    expectTogether(texts(units), side);
  });
});

describe('two equal columns of short lines', () => {
  test('are read one after the other, headings with their lines', async () => {
    const left = ['#Starters', 'Leek soup', 'Rye bread', 'Pickled plums', '#Mains', 'Barley stew', 'Baked trout'];
    const right = ['#Desserts', 'Quince tart', 'Oat biscuits', '#Drinks', 'Nettle tea', 'Apple press', 'Birch water'];
    const all = texts(await read([...column(60, 100, 19, left), ...column(330, 106, 23, right)]));
    expectTogether(all, left);
    expectTogether(all, right);
  });
});

describe('tables are not mistaken for columns', () => {
  const facts = [['Item', 'Value'], ['Draught', '4 m'], ['Beam', '9 m'], ['Length', '31 m'], ['Flag', 'None']];
  const expected = facts.map((r) => r.join(' | '));

  test('the sample price list', async () => {
    const bytes = await readFile(new URL('../../../samples/price-list.pdf', import.meta.url));
    const { units } = await extract(bytes, 'pdf', { maxPages: 5 });
    expect(units.some((u) => u.column)).toBe(false);
    expect(texts(units)).toContain('Starter | 5 | USD 49 | 2 business days');
    expect(texts(units)).toContain('Audit log export | ADD-207 | USD 15');
  });

  test('a narrow key and value table', async () => {
    const lines = rows(facts, 100, [60, 160]).map((l) => ({ ...l, bold: l.x === 60 }));
    expect(texts(await read(lines))).toEqual(expected);
  });

  test('a table with nothing beside it, between paragraphs', async () => {
    const units = await read([
      ...column(60, 60, 15, ['#Vessel', 'The facts about the vessel are set out below.']),
      ...rows(facts, 110, [60, 160]),
      ...column(60, 230, 15, ['#Mooring', 'She is moored at the north quay.']),
    ]);
    expect(texts(units.filter((u) => u.table))).toEqual(expected);
  });

  test('a table under two columns whose gap lines up with the gutter', async () => {
    const below = rows(facts, 380, [25, 172]);
    const units = await read([...column(25, 100, 21, side), ...column(172, 103, 16, main), ...below]);
    expect(texts(units.filter((u) => u.table))).toEqual(expected);
    expectTogether(texts(units), side);
    expectTogether(texts(units), main);
  });

  test('a table with wrapped cells, its labels in bold', async () => {
    const lines: Line[] = [];
    ['Cargo', 'Hold', 'Hatch', 'Winch', 'Anchor'].forEach((key, i) => {
      lines.push({ x: 60, y: 100 + i * 36, text: key, bold: true });
      // The label is centred on two lines of value, so it shares a baseline with neither.
      lines.push({ x: 220, y: 93 + i * 36, text: `first note on the ${key.toLowerCase()} of the ship` });
      lines.push({ x: 220, y: 107 + i * 36, text: `second note on the ${key.toLowerCase()} of the ship` });
    });
    const all = texts(await read(lines)).join(' ');
    // Not split: the labels stay among their values.
    expect(all.indexOf('Hold')).toBeLessThan(all.indexOf('first note on the winch'));
    expect(all).not.toContain('Cargo Hold');
  });
});
