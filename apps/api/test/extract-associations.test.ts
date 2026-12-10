// When the layout is ambiguous, no association may be made: untidy is acceptable, false is not.
import { describe, expect, test } from 'vitest';
import { extract } from '../src/ingest/extract.js';
import { docx, para, pdf, rows, run, type Line } from './fixtures.js';

const limits = { maxPages: 10 };
const read = async (pages: Line[][]) => (await extract(await pdf(pages), 'pdf', limits)).units;
const texts = (units: { text: string }[]) => units.map((u) => u.text);

const plans = [
  ['Plan', 'Price', 'Seats'],
  ['Free', '$0', '1'],
  ['Team', '$12', '10'],
];
const sales = [
  ['Region', '2023', '2024'],
  ['North', '$5m', '$6m'],
];
const priceBook = (boldHeader: boolean): Line[] =>
  rows(plans, 680).map((l) => ({ ...l, bold: boldHeader && l.y === 680 }));

describe('a table on the next page', () => {
  test.each([
    ['under a title', false, [{ x: 60, y: 50, text: 'Regional sales' }, ...rows(sales, 80)]],
    ['with no title', false, rows(sales, 70)],
    ['under a title, after a bold header', true, [{ x: 60, y: 50, text: 'Regional sales' }, ...rows(sales, 80)]],
  ])('does not inherit the old header %s', async (_name, bold, second) => {
    const units = await read([priceBook(bold), second]);
    const page2 = units.filter((u) => u.page === 2 && u.table);
    expect(texts(page2)).toEqual(['Region | 2023 | 2024', 'North | $5m | $6m']);
    for (const u of page2) expect(u.table!.header).toBe('Region | 2023 | 2024');
  });

  test('is not continued on the strength of digits alone', async () => {
    const units = await read([priceBook(false), rows([['Max', '$99', '500'], ['Pro', '$50', '90']], 70)]);
    expect(units.at(-1)!.table!.header).toBe('Max | $99 | 500');
  });

  test.each(['Price list (continued)', "Table 1 (cont'd)", 'Table 1, cont.'])('is continued under the caption %s', async (caption) => {
    const units = await read([priceBook(true), [{ x: 60, y: 50, text: caption }, ...rows([['Max', '$99', '500']], 80)]]);
    expect(units.at(-1)).toMatchObject({ text: 'Max | $99 | 500', table: { header: 'Plan | Price | Seats' } });
  });

  test('is continued past a "continued overleaf" line under the first part', async () => {
    const first: Line[] = [...priceBook(true), { x: 60, y: 730, text: 'Continued on the next page.' }];
    const units = await read([first, rows([['Max', '$99', '500']], 70)]);
    expect(texts(units)).toContain('Continued on the next page.');
    expect(units.at(-1)).toMatchObject({ text: 'Max | $99 | 500', table: { header: 'Plan | Price | Seats' } });
  });
});

describe('wrapped lines', () => {
  const features = [
    ['Feature', 'Detail', 'State'],
    ['Security', 'sso', 'enabled'],
    ['', 'audit log', 'disabled'],
    ['Backup', 'daily', 'enabled'],
  ];
  const expected = ['Feature | Detail | State', 'Security | sso | enabled', ' | audit log | disabled', 'Backup | daily | enabled'];

  test('does not fuse tight rows under a merged first cell', async () => {
    expect(texts(await read([rows(features, 100, undefined, 12)]))).toEqual(expected);
  });

  test('does not fuse them when the header is set further off', async () => {
    const lines = [...rows(features.slice(0, 1), 100), ...rows(features.slice(1), 122, undefined, 12)];
    expect(texts(await read([lines]))).toEqual(expected);
  });

  test.each([
    ['one line', ['Prices exclude VAT.']],
    ['two lines', ['Prices exclude VAT and any', 'local levies.']],
  ])('does not fold a note of %s under a table into its last row', async (_name, note) => {
    const lines: Line[] = [...rows(plans, 100), ...note.map((text, i) => ({ x: 60, y: 149 + i * 13, text }))];
    const units = await read([lines]);
    expect(texts(units)).toEqual(['Plan | Price | Seats', 'Free | $0 | 1', 'Team | $12 | 10', note.join(' ')]);
    expect(units.at(-1)!.table).toBeUndefined();
  });
});

describe('a pipe inside a cell', () => {
  test('is not read as a cell boundary in a PDF', async () => {
    const units = await read([rows([['Code', 'Name'], ['A|B', 'Bolt']], 100)]);
    expect(units.at(-1)!.text).toBe('A¦B | Bolt');
  });

  test('is not read as a cell boundary in DOCX', async () => {
    const tc = (t: string) => `<w:tc>${para(t)}</w:tc>`;
    const body = `<w:tbl><w:tr>${tc('Code')}${tc('Name')}</w:tr><w:tr>${tc('A|B')}${tc('Bolt')}</w:tr></w:tbl>`;
    const out = await extract(await docx(body), 'docx', limits);
    expect(texts(out.units)).toEqual(['Code | Name', 'A¦B | Bolt']);
  });
});

describe('DOCX gridBefore', () => {
  const tc = (t: string) => `<w:tc><w:p>${run(t)}</w:p></w:tc>`;
  const tr = (cells: string[], before?: number | string) =>
    `<w:tr>${before ? `<w:trPr><w:gridBefore w:val="${before}"/></w:trPr>` : ''}${cells.map(tc).join('')}</w:tr>`;

  test('keeps a shifted row under the right headings', async () => {
    const body = `<w:tbl>${tr(['Plan', 'Monthly', 'Yearly'])}${tr(['$12', '$120'], 1)}</w:tbl>`;
    const out = await extract(await docx(body), 'docx', limits);
    expect(texts(out.units)).toEqual(['Plan | Monthly | Yearly', ' | $12 | $120']);
  });

  test('limits an absurd offset', async () => {
    const body = `<w:tbl>${tr(['a', 'b'])}${tr(['c'], '999999999')}</w:tbl>`;
    const out = await extract(await docx(body), 'docx', limits);
    expect(out.units.at(-1)!.text.split('|')).toHaveLength(64);
  });
});
