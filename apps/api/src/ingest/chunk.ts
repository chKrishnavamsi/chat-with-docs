import type { Unit } from './text.js';

export type Chunk = {
  ordinal: number;
  page: number | null;
  section: string | null;
  charStart: number;
  charEnd: number;
  blocks: string[];
  text: string;
};

/** Tokens are estimated as characters / 3.5; the embedder reads at most 512 of them. */
const MAX_CHARS = Math.floor(480 * 3.5);
const TARGET_CHARS = Math.floor(400 * 3.5);
/** A header longer than this is not repeated: there would be no room left for rows. */
const MAX_HEADER_CHARS = Math.floor(MAX_CHARS / 3);

/** Cuts an oversized unit, at a space where there is one. The pieces add up to the whole. */
function split(text: string, limit: number): string[] {
  const pieces: string[] = [];
  let start = 0;
  while (text.length - start > limit) {
    // Searched within the window only: looking back through the whole string is quadratic.
    let end = start + text.slice(start, start + limit).lastIndexOf(' ') + 1;
    if (end <= start + limit / 2) {
      end = start + limit;
      // Not between the two halves of a surrogate pair.
      const code = text.charCodeAt(end - 1);
      if (code >= 0xd800 && code <= 0xdbff) end--;
    }
    pieces.push(text.slice(start, end));
    start = end;
  }
  pieces.push(text.slice(start));
  return pieces;
}

export function chunk(units: Unit[]): Chunk[] {
  const chunks: Chunk[] = [];
  let blocks: string[] = [];
  let length = 0;
  let page: number | null = null;
  let section: string | null = null;
  let start = 0;
  let offset = 0; // Position in the concatenation of all unit texts.
  let onlyHeadings = true;
  let headed: string | null = null; // The table header the open chunk already shows.

  const flush = () => {
    if (blocks.length) {
      const text = blocks.join('\n');
      chunks.push({ ordinal: chunks.length, page, section, charStart: start, charEnd: offset, blocks, text });
    }
    blocks = [];
    length = 0;
    start = offset;
    onlyHeadings = true;
    headed = null;
  };
  const add = (block: string) => {
    length += block.length + (blocks.length ? 1 : 0);
    blocks.push(block);
  };
  const grown = (more: number) => length + (blocks.length ? 1 : 0) + more;

  units.forEach((unit, i) => {
    const header = unit.table?.header;
    const isHeader = header !== undefined && unit.text === header;
    const repeatable = header !== undefined && !isHeader && header.length <= MAX_HEADER_CHARS;
    // A chunk has one page, one column and one section; a run of bare headings goes with what follows it.
    if (blocks.length && ((unit.column && !onlyHeadings) || unit.page !== page || (unit.section !== section && !onlyHeadings))) flush();

    // A header should not be left at the foot of a chunk with none of its rows.
    const next = units[i + 1];
    if (isHeader && next?.table?.header === header && grown(unit.text.length + 1 + next.text.length) > TARGET_CHARS) flush();

    const heading = unit.text === unit.heading ? undefined : unit.heading;
    const room = MAX_CHARS - (repeatable ? header.length + 1 : 0) - (heading ? heading.length + 1 : 0);
    for (const piece of split(unit.text, room)) {
      const block = piece.trim();
      const prefix = () => (repeatable && headed !== header ? header : null);
      const cost = () => block.length + (prefix() === null ? 0 : header!.length + 1);
      if (blocks.length && grown(cost()) > TARGET_CHARS) flush();
      page = unit.page;
      section = unit.section;
      if (heading && !blocks.length) add(heading);
      const repeated = prefix();
      if (repeated !== null) add(repeated);
      if (block) add(block);
      if (header !== undefined) headed = header;
      offset += piece.length;
    }
    if (unit.text !== unit.section) onlyHeadings = false;
  });
  flush();
  return chunks;
}
