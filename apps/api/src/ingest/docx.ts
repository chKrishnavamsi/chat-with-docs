import JSZip from 'jszip';
import { SaxesParser } from 'saxes';
import { cellText, collapse, IngestError, sentences, textBudget, type Unit } from './text.js';

/** Uncompressed XML we are willing to read, across all parts. A zip can claim far less than it holds. */
const MAX_XML_BYTES = 50 * 1024 * 1024;
const MAX_ENTRIES = 10_000;
const MAX_SPAN = 63; // Word's own column limit.

const damaged = () => new IngestError('This Word document is damaged and could not be read.');

/** Decompresses one part, stopping as soon as the shared allowance is used up. */
function inflate(file: JSZip.JSZipObject, allowance: { left: number }): Promise<string> {
  return new Promise((resolve, reject) => {
    const parts: Buffer[] = [];
    const stream = file.nodeStream('nodebuffer');
    stream.on('data', (part: Buffer) => {
      allowance.left -= part.length;
      if (allowance.left >= 0) return void parts.push(part);
      stream.pause();
      parts.length = 0;
      reject(new IngestError('This Word document is too large once unpacked.'));
    });
    stream.on('error', () => reject(damaged()));
    stream.on('end', () => resolve(Buffer.concat(parts).toString('utf8')));
  });
}

type Attributes = Record<string, string>;
const local = (name: string) => name.slice(name.indexOf(':') + 1);

/** saxes never expands DTD entities, so entity bombs and external references are inert. */
function walk(
  xml: string,
  open: (name: string, attrs: Attributes) => void,
  close: (name: string) => void,
  text: (t: string) => void,
) {
  const parser = new SaxesParser();
  parser.on('opentag', (tag) => {
    const attrs: Attributes = {};
    for (const [key, value] of Object.entries(tag.attributes)) attrs[local(key)] = String(value);
    open(local(tag.name), attrs);
  });
  parser.on('closetag', (tag) => close(local(tag.name)));
  parser.on('text', text);
  parser.on('cdata', text);
  parser.on('error', () => {
    throw damaged();
  });
  parser.write(xml).close();
}

/** Style ids are localised ("berschrift1"), but the built-in style names are always English. */
function headingStyles(xml: string): Set<string> {
  const ids = new Set<string>();
  let id = '';
  walk(
    xml,
    (name, attrs) => {
      if (name === 'style') id = attrs.styleId ?? '';
      else if (name === 'name' && /^(heading [1-9]|title)$/i.test(attrs.val ?? '')) ids.add(id);
      else if (name === 'outlineLvl' && id && Number(attrs.val) < 9) ids.add(id);
    },
    () => {},
    () => {},
  );
  return ids;
}

type Paragraph = { text: string[]; heading: boolean };
type Table = { header: string | null; row: string[]; cell: string[]; span: number };

export async function extractDocx(bytes: Uint8Array): Promise<Unit[]> {
  let zip: JSZip;
  try {
    zip = await JSZip.loadAsync(bytes);
  } catch {
    throw damaged();
  }
  const names = Object.keys(zip.files);
  if (names.length > MAX_ENTRIES) throw new IngestError('This Word document holds too many parts to process.');
  const main = zip.file('word/document.xml');
  if (!main) throw new IngestError('This is not a Word document.');

  const allowance = { left: MAX_XML_BYTES };
  const spend = textBudget();
  const units: Unit[] = [];
  const styles = zip.file('word/styles.xml');
  const headings = styles ? headingStyles(await inflate(styles, allowance)) : new Set<string>();
  const isHeading = (style: string) => headings.has(style) || /^(heading[1-9]|title)$/i.test(style);
  let section: string | null = null;

  const emit = (text: string, table?: { header: string }) => {
    spend(text.length + 1);
    units.push({ text, page: null, section, ...(table ? { table } : {}) });
  };

  function read(xml: string) {
    // Stacks, because text boxes put paragraphs inside paragraphs and cells can hold tables.
    const paragraphs: Paragraph[] = [];
    const tables: Table[] = [];
    let inText = false;
    let skipped = 0; // mc:Fallback repeats the content of mc:Choice.

    const finish = (p: Paragraph) => {
      const text = collapse(p.text.join(''));
      if (!text) return;
      const table = tables.at(-1);
      if (table) {
        spend(text.length);
        table.cell.push(text);
      } else if (p.heading) {
        section = text;
        emit(text);
      } else sentences(text).forEach((s) => emit(s));
    };

    walk(
      xml,
      (name, attrs) => {
        if (name === 'Fallback') skipped++;
        if (skipped) return;
        const paragraph = paragraphs.at(-1);
        const table = tables.at(-1);
        if (name === 'p') paragraphs.push({ text: [], heading: false });
        else if (name === 't') inText = true;
        else if (name === 'tab' || name === 'br' || name === 'cr') paragraph?.text.push(' ');
        else if (name === 'noBreakHyphen') paragraph?.text.push('-');
        else if (name === 'pStyle' && paragraph) paragraph.heading ||= isHeading(attrs.val ?? '');
        else if (name === 'outlineLvl' && paragraph) paragraph.heading ||= Number(attrs.val) < 9;
        else if (name === 'tbl') tables.push({ header: null, row: [], cell: [], span: 1 });
        else if (name === 'tr' && table) table.row = [];
        else if (name === 'gridBefore' && table) {
          // The row starts further in: blanks keep its cells under their headings.
          const skip = Math.min(Math.max(Math.trunc(Number(attrs.val)) || 0, 0), MAX_SPAN);
          table.row.push(...Array<string>(skip).fill(''));
        } else if (name === 'tc' && table) {
          table.cell = [];
          table.span = 1;
        } else if (name === 'gridSpan' && table) {
          table.span = Math.min(Math.max(Math.trunc(Number(attrs.val)) || 1, 1), MAX_SPAN);
        }
      },
      (name) => {
        if (name === 'Fallback') return void skipped--;
        if (skipped) return;
        const table = tables.at(-1);
        if (name === 't') inText = false;
        else if (name === 'p') {
          const p = paragraphs.pop();
          if (p) finish(p);
        } else if (name === 'tc' && table) {
          // A merged cell leaves blanks, so the cells after it stay under their headings.
          table.row.push(table.cell.join(' '), ...Array<string>(table.span - 1).fill(''));
        } else if (name === 'tr' && table) {
          const width = table.row.length;
          while (table.row.length && !table.row.at(-1)) table.row.pop();
          if (!table.row.length) return;
          // A one-column table is page layout, not data.
          if (table.header === null && width < 2) return sentences(table.row[0]!).forEach((s) => emit(s));
          const text = table.row.map(cellText).join(' | ');
          table.header ??= text;
          emit(text, { header: table.header });
        } else if (name === 'tbl') tables.pop();
      },
      (t) => {
        if (inText && !skipped) paragraphs.at(-1)?.text.push(t);
      },
    );
  }

  read(await inflate(main, allowance));

  const extras: [RegExp, string][] = [
    [/^word\/(footnotes|endnotes)\.xml$/, 'Footnotes'],
    [/^word\/(header|footer)\d*\.xml$/, 'Headers and footers'],
  ];
  for (const [pattern, label] of extras) {
    const seen = new Set<string>();
    for (const name of names.filter((n) => pattern.test(n)).sort()) {
      const before = units.length;
      section = label;
      read(await inflate(zip.file(name)!, allowance));
      // First, second and even-page headers usually say the same thing.
      const added = units.splice(before).filter((u) => !seen.has(u.text));
      for (const u of added) {
        units.push(u);
        seen.add(u.text);
      }
    }
  }
  return units;
}
