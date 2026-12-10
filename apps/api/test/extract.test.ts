import { describe, expect, test } from 'vitest';
import { detectKind, extract, IngestError, type Unit } from '../src/ingest/extract.js';
import { docx, encryptedPdf, para, pdf, rows, run, table, W, type Line } from './fixtures.js';

const limits = { maxPages: 500 };
const enc = (s: string) => new TextEncoder().encode(s);
const texts = (units: Unit[]) => units.map((u) => u.text);
const read = async (bytes: Uint8Array, name: string) => extract(bytes, detectKind(bytes, name), limits);

const plans = [
  ['Plan', 'Price', 'Seats'],
  ['Free', '$0', '1'],
  ['Team', '$12', '10'],
  ['Business', '$30', '50'],
];

describe('detectKind', () => {
  test('goes by content, not by name', async () => {
    expect(detectKind(await pdf([[{ x: 60, y: 60, text: 'Hi' }]]), 'notes.txt')).toBe('pdf');
    expect(detectKind(await docx(para('Hi')), 'a.bin')).toBe('docx');
    expect(detectKind(enc('# Title'), 'a.md')).toBe('md');
    expect(detectKind(enc('plain words'), 'a.txt')).toBe('txt');
  });

  test.each([
    ['a binary file renamed .txt', new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0, 0, 0, 13, 1, 2, 3]), 'a.txt', /text/],
    ['text renamed .pdf', enc('not a pdf at all'), 'a.pdf', /PDF/],
    ['text renamed .docx', enc('not a zip'), 'a.docx', /Word/],
    ['an old .doc or locked Office file', new Uint8Array([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1]), 'a.docx', /password|\.doc\b/],
    ['an empty file', new Uint8Array(), 'a.txt', /empty/],
  ])('rejects %s', (_name, bytes, filename, message) => {
    expect(() => detectKind(bytes, filename)).toThrow(IngestError);
    expect(() => detectKind(bytes, filename)).toThrow(message);
  });
});

describe('PDF', () => {
  test('keeps page numbers and splits prose into sentences', async () => {
    const bytes = await pdf([
      [{ x: 60, y: 60, text: 'Refunds take five days. They are paid to' }, { x: 60, y: 74, text: 'the original card.' }],
      [{ x: 60, y: 60, text: 'Support is open on weekdays.' }],
    ]);
    const out = await read(bytes, 'a.pdf');
    expect(out.pages).toBe(2);
    expect(out.unreadablePages).toEqual([]);
    expect(out.units.map((u) => [u.page, u.text])).toEqual([
      [1, 'Refunds take five days.'],
      [1, 'They are paid to the original card.'],
      [2, 'Support is open on weekdays.'],
    ]);
  });

  test('rebuilds a three-column table, one unit per row in order', async () => {
    const out = await read(await pdf([[{ x: 60, y: 60, text: 'Our plans are below.' }, ...rows(plans, 100)]]), 'a.pdf');
    expect(texts(out.units)).toEqual([
      'Our plans are below.',
      'Plan | Price | Seats',
      'Free | $0 | 1',
      'Team | $12 | 10',
      'Business | $30 | 50',
    ]);
    expect(out.units[0]!.table).toBeUndefined();
    for (const u of out.units.slice(1)) expect(u.table).toEqual({ header: 'Plan | Price | Seats' });
  });

  test('keeps the position of an empty cell', async () => {
    const out = await read(await pdf([rows([...plans, ['Custom', '', '500']], 100)]), 'a.pdf');
    expect(out.units.at(-1)!.text).toBe('Custom |  | 500');
  });

  test('joins a wrapped cell to its row', async () => {
    const lines: Line[] = [
      ...rows([['Plan', 'Includes', 'Price']], 100),
      ...rows([['Team', 'Shared inbox and', '$12']], 122),
      { x: 240, y: 133, text: 'audit log' },
      ...rows([['Business', 'Single sign-on', '$30']], 155),
      ...rows([['Max', 'Everything', '$90']], 177),
    ];
    const out = await read(await pdf([lines]), 'a.pdf');
    expect(texts(out.units)).toEqual([
      'Plan | Includes | Price',
      'Team | Shared inbox and audit log | $12',
      'Business | Single sign-on | $30',
      'Max | Everything | $90',
    ]);
  });

  test('keeps a centred header over its column', async () => {
    const lines: Line[] = [
      { x: 60, y: 100, text: 'Code' },
      { x: 250, y: 100, text: 'Description' },
      { x: 470, y: 100, text: 'Price' },
      ...rows([['A1', 'Bolt', '$2'], ['A2', 'Nut', '$1'], ['A3', 'Pin', '$4']], 118, [60, 120, 470]),
    ];
    const out = await read(await pdf([lines]), 'a.pdf');
    expect(texts(out.units)).toEqual(['Code | Description | Price', 'A1 | Bolt | $2', 'A2 | Nut | $1', 'A3 | Pin | $4']);
  });

  test('joins a row in which two cells wrap, without breaking a hyphenated code', async () => {
    const lines: Line[] = [
      ...rows([['Code', 'Description', 'Price']], 100),
      ...rows([['SKU-', 'A long description that', '$40']], 124),
      ...rows([['1003', 'runs on', '']], 136),
      ...rows([['SKU-1004', 'Short', '$54']], 160),
      ...rows([['SKU-1005', 'Short', '$67']], 184),
    ];
    const out = await read(await pdf([lines]), 'a.pdf');
    expect(texts(out.units)).toEqual([
      'Code | Description | Price',
      'SKU-1003 | A long description that runs on | $40',
      'SKU-1004 | Short | $54',
      'SKU-1005 | Short | $67',
    ]);
  });

  test('keeps a list number with its item', async () => {
    const out = await read(
      await pdf([[
        { x: 60, y: 100, text: '1.' },
        { x: 90, y: 100, text: 'Pay within a month.' },
        { x: 60, y: 114, text: '2.' },
        { x: 90, y: 114, text: 'Keep the receipt.' },
      ]]),
      'a.pdf',
    );
    expect(texts(out.units)).toEqual(['1. Pay within a month.', '2. Keep the receipt.']);
  });

  test('mends a sentence broken across two columns', async () => {
    const left = ['The left column starts here and it', 'carries on across several lines of', 'ordinary running text that nobody', 'would ever mistake for a table of', 'values because this sentence only', 'finishes once the reader reaches'];
    const right = ['the head of the second column on', 'the same page. Then more follows', 'with lines of perfectly normal text', 'that should follow after the whole', 'of the left column has been read in', 'order from the top to the bottom.'];
    const lines: Line[] = [
      ...left.map((text, i) => ({ x: 50, y: 100 + i * 14, text })),
      ...right.map((text, i) => ({ x: 320, y: 100 + i * 14, text })),
    ];
    const out = await read(await pdf([lines]), 'a.pdf');
    expect(texts(out.units)[0]).toContain('finishes once the reader reaches the head of the second column on the same page.');
  });

  test('carries the header onto a continued page, past running headers and footers', async () => {
    const furniture = (page: number): Line[] => [
      { x: 60, y: 25, text: 'Acme price book' },
      { x: 280, y: 780, text: `Page ${page} of 2` },
    ];
    const first = [...furniture(1), ...rows(plans, 680, undefined, 18)];
    first.filter((l) => l.y === 680).forEach((l) => (l.bold = true));
    const second = [...furniture(2), ...rows([['Scale', '$80', '200'], ['Max', '$99', '500']], 70)];
    const out = await read(await pdf([first, second]), 'a.pdf');
    const page2 = out.units.filter((u) => u.page === 2 && u.table);
    expect(texts(page2)).toEqual(['Scale | $80 | 200', 'Max | $99 | 500']);
    for (const u of page2) expect(u.table!.header).toBe('Plan | Price | Seats');
    // Nothing is thrown away.
    expect(texts(out.units).filter((t) => t === 'Acme price book')).toHaveLength(2);
    expect(texts(out.units)).toContain('Page 2 of 2');
  });

  test('does not give a new table on the next page the old header', async () => {
    const first = rows(plans, 680);
    first.filter((l) => l.y === 680).forEach((l) => (l.bold = true));
    const second = rows([['Region', 'Contact', 'Hours'], ['North', 'Asha', '9 to 5']], 70);
    second.filter((l) => l.y === 70).forEach((l) => (l.bold = true));
    const out = await read(await pdf([first, second]), 'a.pdf');
    expect(out.units.at(-1)!.table).toEqual({ header: 'Region | Contact | Hours' });
  });

  test('reads two columns of prose one after the other', async () => {
    const left = ['The left column starts here and it', 'carries on across several lines of', 'ordinary running text that nobody', 'would ever mistake for a table of', 'values because it reads as prose', 'right down to its final full stop.'];
    const right = ['The right column is another story', 'which also runs across a number of', 'lines of perfectly normal writing', 'that should follow after the whole', 'of the left column has been read in', 'order from the top to the bottom.'];
    const lines: Line[] = [
      { x: 60, y: 60, text: 'A heading that spans the full width of the page above both of the columns', size: 12 },
      ...left.map((text, i) => ({ x: 50, y: 100 + i * 14, text })),
      ...right.map((text, i) => ({ x: 320, y: 100 + i * 14, text })),
    ];
    const out = await read(await pdf([lines]), 'a.pdf');
    const all = texts(out.units).join(' ');
    expect(all).toContain(left.join(' '));
    expect(all).toContain(right.join(' '));
    expect(all.indexOf('A heading')).toBeLessThan(all.indexOf('The left column'));
    expect(all.indexOf('final full stop')).toBeLessThan(all.indexOf('The right column'));
    expect(out.units.some((u) => u.table)).toBe(false);
  });

  test('reads a rotated page upright and keeps sideways text', async () => {
    // A landscape page stored as portrait with /Rotate 90: text runs up the page.
    const turned = await pdf(
      [plans.flatMap((r, i) => r.map((text, c) => ({ x: 100 + i * 18, y: 800 - (60 + c * 180), text, rotate: 90 })))],
      { rotate: 90 },
    );
    expect(texts((await read(turned, 'a.pdf')).units)[0]).toBe('Plan | Price | Seats');

    const stamped = await pdf([[
      { x: 60, y: 100, text: 'The body of the page.' },
      { x: 20, y: 500, text: 'Confidential draft', rotate: 90 },
    ]]);
    expect(texts((await read(stamped, 'a.pdf')).units)).toEqual(['The body of the page.', 'Confidential draft']);
  });

  test('lists blank pages as unreadable', async () => {
    const out = await read(await pdf([[{ x: 60, y: 60, text: 'Words.' }], []]), 'a.pdf');
    expect(out.unreadablePages).toEqual([2]);
    expect(out.pages).toBe(2);
  });

  test('does not consume the caller\'s bytes', async () => {
    const bytes = await pdf([[{ x: 60, y: 60, text: 'Words.' }]]);
    const length = bytes.length;
    await read(bytes, 'a.pdf');
    expect(bytes.length).toBe(length);
  });

  test.each([
    ['an all-blank PDF', async () => pdf([[], []]), /no text|scanned/i],
    ['a corrupt PDF', async () => enc('%PDF-1.7\nthis is rubbish'), /damaged|could not be read/i],
    ['an encrypted PDF', async () => encryptedPdf(), /password/i],
  ])('rejects %s', async (_name, make, message) => {
    const bytes = await make();
    const result = extract(bytes, 'pdf', limits);
    await expect(result).rejects.toBeInstanceOf(IngestError);
    await expect(extract(bytes, 'pdf', limits)).rejects.toThrow(message);
  });

  test('enforces the page limit', async () => {
    const bytes = await pdf([[{ x: 60, y: 60, text: 'a' }], [], []]);
    await expect(extract(bytes, 'pdf', { maxPages: 2 })).rejects.toThrow(/3 pages.*2/);
  });
});

describe('DOCX', () => {
  test('headings become sections and table rows survive', async () => {
    const out = await read(
      await docx(para('Pricing', 'Heading1') + para('All prices are monthly. Tax is extra.') + table(plans)),
      'a.docx',
    );
    expect(out.pages).toBeNull();
    expect(texts(out.units)).toEqual([
      'Pricing',
      'All prices are monthly.',
      'Tax is extra.',
      'Plan | Price | Seats',
      'Free | $0 | 1',
      'Team | $12 | 10',
      'Business | $30 | 50',
    ]);
    for (const u of out.units) expect(u).toMatchObject({ section: 'Pricing', page: null });
    expect(out.units.at(-1)!.table).toEqual({ header: 'Plan | Price | Seats' });
  });

  test('recognises localised heading styles and keeps notes, headers and text boxes once', async () => {
    const styles = `<w:styles ${W}><w:style w:styleId="berschrift1"><w:name w:val="heading 1"/></w:style></w:styles>`;
    const box = `<w:p><w:r><mc:AlternateContent xmlns:mc="x"><mc:Choice><w:txbxContent>${para('Boxed note.')}</w:txbxContent></mc:Choice><mc:Fallback><w:txbxContent>${para('Boxed note.')}</w:txbxContent></mc:Fallback></mc:AlternateContent></w:r></w:p>`;
    const gone = '<w:p><w:r><w:delText>Removed clause.</w:delText></w:r><w:r><w:instrText>PAGE</w:instrText></w:r></w:p>';
    const out = await read(
      await docx(para('Fristen', 'berschrift1') + box + gone, {
        'word/styles.xml': styles,
        'word/footnotes.xml': `<w:footnotes ${W}><w:footnote>${para('See annex B.')}</w:footnote></w:footnotes>`,
        'word/header1.xml': `<w:hdr ${W}><w:p>${run('Acme')}</w:p></w:hdr>`,
        'word/header2.xml': `<w:hdr ${W}><w:p>${run('Acme')}</w:p></w:hdr>`,
      }),
      'a.docx',
    );
    expect(texts(out.units)).toEqual(['Fristen', 'Boxed note.', 'See annex B.', 'Acme']);
    expect(out.units[1]!.section).toBe('Fristen');
  });

  test('refuses a zip bomb', async () => {
    const bytes = await docx(`<w:p>${run('A'.repeat(70 * 1024 * 1024))}</w:p>`);
    expect(bytes.length).toBeLessThan(1024 * 1024);
    await expect(read(bytes, 'a.docx')).rejects.toThrow(/too large/);
  });

  test('refuses damaged XML and a file with no words', async () => {
    await expect(read(await docx('<w:p>'), 'a.docx')).rejects.toThrow(IngestError);
    await expect(read(await docx(''), 'a.docx')).rejects.toThrow(/no text/i);
  });
});

describe('Markdown and plain text', () => {
  test('headings become sections and pipe tables survive', async () => {
    const md = '# Pricing\n\nAll prices\nare monthly.\n\n| Plan | Price | Seats |\n|:-----|------:|-------|\n| Free | $0 | 1 |\n| Team \\| Pro | $12 | 10 |\n\n## Support\n\n- Email only\n- Weekdays only\n\n```\n# not a heading\n```\n';
    const out = await read(enc(md), 'a.md');
    expect(out.units.map((u) => [u.section, u.text])).toEqual([
      ['Pricing', 'Pricing'],
      ['Pricing', 'All prices are monthly.'],
      ['Pricing', 'Plan | Price | Seats'],
      ['Pricing', 'Free | $0 | 1'],
      ['Pricing', 'Team | Pro | $12 | 10'],
      ['Support', 'Support'],
      ['Support', '- Email only'],
      ['Support', '- Weekdays only'],
      ['Support', '# not a heading'],
    ]);
    expect(out.units[3]!.table).toEqual({ header: 'Plan | Price | Seats' });
  });

  test('reads Windows encodings and strips characters a database rejects', async () => {
    const latin1 = new Uint8Array([0x43, 0x61, 0x66, 0xe9, 0x2e]);
    expect(texts((await read(latin1, 'a.txt')).units)).toEqual(['Café.']);
    const utf16 = new Uint8Array([0xff, 0xfe, 0x48, 0, 0x69, 0, 0x2e, 0]);
    expect(texts((await read(utf16, 'a.txt')).units)).toEqual(['Hi.']);
    const noisy = await extract(enc('A\u007fB.\f'), 'txt', limits);
    expect(texts(noisy.units)).toEqual(['AB.']);
  });

  test('turns Arabic presentation forms into ordinary letters, and leaves superscripts alone', async () => {
    const out = await read(enc('ﻣﺮﺣﺒﺎ 10²'), 'a.txt');
    expect(texts(out.units)).toEqual(['مرحبا 10²']);
  });

  test('bounds the amount of text', async () => {
    await expect(extract(enc('word '.repeat(2_000_000)), 'txt', limits)).rejects.toThrow(/too much text/);
  });

  test('rejects a file with only whitespace', async () => {
    await expect(extract(enc('  \n\n '), 'txt', limits)).rejects.toThrow(/no text/i);
  });
});
