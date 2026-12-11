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

/**
 * A key and value table whose cells wrap at different line spacings, so that only the first lines of
 * a row share a baseline, and rows with no such pair come in between.
 */
function wrappedTable(entries: [string[], string[], boolean?][], top = 80): Line[] {
  let y = top;
  return entries.flatMap(([label, value, centred]) => {
    const lines: Line[] = [
      ...label.map((text, i) => ({ x: 60, y: y + i * 18, text, bold: true })),
      // A short value is centred in its cell, so it shares a baseline with nothing.
      ...value.map((text, i) => ({ x: 220, y: y + (centred ? 9 : i * 12), text })),
    ];
    y += Math.max(label.length * 18, value.length * 12) + 8;
    return lines;
  });
}

/** Every row is still read as a row: its value comes after its label and before the next label. */
function expectReadAcross(units: { text: string; column?: boolean }[], entries: [string[], string[], boolean?][]) {
  expect(units.some((u) => u.column)).toBe(false);
  const all = texts(units).join(' ');
  let from = 0;
  for (const [label, value] of entries) {
    for (const part of [label[0]!, ...value.slice(0, 1)]) {
      const at = all.indexOf(part, from);
      expect(at, part).toBeGreaterThanOrEqual(0);
      // Nothing of a later row may come first.
      expect(all.slice(from, at)).not.toMatch(/Clause|Property/);
      from = at + part.length;
    }
  }
}

describe('a table with wrapped cells is not split into labels and values', () => {
  const clause = (n: number, value?: string[]): [string[], string[], boolean?] => [
    [`Clause ${n}`, `section ${n}`],
    value ?? [`Notice period of 3${n} days`, 'applies to this clause', 'in all regions'],
    value !== undefined,
  ];

  test('a contract table over two pages, with short capital values', async () => {
    const entries = Array.from({ length: 16 }, (_, i) => clause(i + 1, i % 3 === 1 ? ['VOID'] : undefined));
    const bytes = await pdf([wrappedTable(entries.slice(0, 8)), wrappedTable(entries.slice(8))]);
    const { units } = await extract(bytes, 'pdf', { maxPages: 5 });
    expectReadAcross(units, entries);
  });

  test('a spec sheet with an empty value and a TBC value', async () => {
    const entries: [string[], string[], boolean?][] = [
      [['Property one', 'of the pump'], ['Delivers ninety litres', 'in every minute', 'when new']],
      [['Property two', 'of the pump'], []],
      [['Property three', 'of the pump'], ['TBC'], true],
      [['Property four', 'of the pump'], ['Runs on mains power', 'or on a battery', 'for one hour']],
      [['Property five', 'of the pump'], ['Weighs eleven kilos', 'without the hose', 'or the stand']],
      [['Property six', 'of the pump'], ['Sealed against rain', 'and against dust', 'at the joints']],
    ];
    expectReadAcross(await read(wrappedTable(entries)), entries);
  });

  test('even when a value stands out like a heading', async () => {
    const entries = Array.from({ length: 6 }, (_, i) => clause(i + 1, i === 2 ? ['Withdrawn'] : undefined));
    const lines = wrappedTable(entries).map((l) => (l.text === 'Withdrawn' ? { ...l, bold: true } : l));
    expectReadAcross(await read(lines), entries);
  });

  test('a short value in capitals is not taken for a column heading', async () => {
    // No two lines share a baseline here, so only the missing heading keeps the sides together.
    const lines: Line[] = ['Cargo', 'Hold', 'Hatch', 'Winch', 'Anchor'].flatMap((key, i) => [
      { x: 60, y: 100 + i * 40, text: key, bold: true },
      { x: 220, y: 93 + i * 40, text: i === 2 ? 'VOID' : `first note on number ${i}` },
      { x: 220, y: 107 + i * 40, text: `second note on number ${i}` },
    ]);
    expect((await read(lines)).some((u) => u.column)).toBe(false);
  });
});

describe('a full-width heading above independent columns', () => {
  const title = 'Duties and abilities of the harbour crew during the winter season';
  const page: Line[] = [
    { x: 36, y: 90, text: title, size: 14, bold: true },
    ...column(25, 130, 21, side),
    ...column(172, 133, 16, main),
  ];

  test('is carried by both columns and makes no passage of its own', async () => {
    const chunks = chunk(await read(page));
    expect(chunks).toHaveLength(2);
    for (const c of chunks) {
      expect(c.section).toBe(title);
      expect(c.blocks[0]).toBe(title);
      expect(c.blocks.filter((b) => b === title)).toHaveLength(1);
    }
    expect(chunks[0]!.text).toContain('Welding');
    expect(chunks[1]!.text).toContain('Crane ticket');
  });

  test('counts its characters once', async () => {
    const units = await read(page);
    expect(chunk(units).at(-1)!.charEnd).toBe(texts(units).join('').length);
  });
});

describe('a table whose labels and values never share a baseline is not split', () => {
  const noSplit = async (pages: Line[][]) => {
    const { units } = await extract(await pdf(pages), 'pdf', { maxPages: 5 });
    expect(units.some((u) => u.column)).toBe(false);
  };

  test('labels a little lower than their values, one value in bold', async () => {
    const page = (first: number): Line[] =>
      Array.from({ length: 5 }, (_, r) => {
        const y = 80 + r * 60;
        const n = first + r;
        const value = r === 1 ? ['VOID'] : [`Notice period of 3${n} days`, 'applies to this clause', 'in all regions'];
        return [
          ...[`Clause ${n}`, `section ${n}`].map((text, i) => ({ x: 60, y: y + 4 + i * 14, text, bold: true })),
          ...value.map((text, i) => ({ x: 220, y: y + i * 14, text, bold: r === 1 })),
        ];
      }).flat();
    await noSplit([page(1), page(6)]);
  });

  test('one-line labels with values starting one line lower', async () => {
    const lines = Array.from({ length: 7 }, (_, r) => {
      const y = 80 + r * 64;
      return [
        { x: 60, y, text: `Item ${r + 1}`, bold: true },
        ...[0, 1, 2, 3].map((i) => ({
          x: 220,
          y: y + 12 + i * 12,
          text: r === 2 && i === 0 ? 'Discontinued' : `price ${r}${i} dollars`,
          bold: r === 2 && i === 0,
        })),
      ];
    }).flat();
    await noSplit([lines]);
  });

  test('a spec sheet with one bold value line and an empty cell', async () => {
    const lines = Array.from({ length: 6 }, (_, r) => {
      const y = 80 + r * 56;
      const value = r === 1 ? [] : [`Rated for ${r} bar`, 'when installed', 'as directed'];
      return [
        ...[`Property ${r}`, 'of the pump'].map((text, i) => ({ x: 60, y: y + 5 + i * 15, text, bold: true })),
        ...value.map((text, i) => ({ x: 220, y: y + i * 12, text, bold: r === 3 && i === 1 })),
      ];
    }).flat();
    await noSplit([lines]);
  });
});

describe('a catalogue with category rows in its label column is not split', () => {
  test.each([
    ['item names a few points below the first line of the description', 5, 6],
    ['values starting one line below their label', 14, 4],
  ])('%s', async (_, below, length) => {
    let y = 80;
    const lines: Line[] = ['Hardware', 'Software'].flatMap((category, c) => {
      const heading: Line = { x: 60, y, text: category, size: 13, bold: true };
      y += 40;
      const items = [0, 1, 2].flatMap((n) => {
        const top = y;
        y += Math.max(length * 12 + 20, 90);
        return [
          ...[`Item ${c}${n}`, 'model nine'].map((text, i) => ({ x: 60, y: top + below + i * 12, text, bold: true })),
          ...Array.from({ length }, (_, i) => {
            const last = n === 2 && i === length - 1;
            return { x: 220, y: top + i * 12, text: last ? 'Discontinued' : `detail ${c}${n}${i} of it`, bold: last };
          }),
        ];
      });
      return [heading, ...items];
    });
    expect((await read(lines)).some((u) => u.column)).toBe(false);
  });
});
