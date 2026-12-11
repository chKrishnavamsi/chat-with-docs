// Rebuilds reading order, paragraphs and tables from the positioned strings in a PDF.
// Layout is guesswork: when a guess fails, text must still come out, only less tidily.
import { createRequire } from 'node:module';
import path from 'node:path';
import { getDocument, Util, type PDFDocumentProxy, type PDFPageProxy } from 'pdfjs-dist/legacy/build/pdf.mjs';
import type { TextItem } from 'pdfjs-dist/types/src/display/api.js';
import { cellText, collapse, IngestError, sentences, textBudget, type Unit } from './text.js';

const assets = path.dirname(createRequire(import.meta.url).resolve('pdfjs-dist/package.json'));
const MAX_MILLIS = 120_000;
const MAX_COLUMNS = 40;

/** One string as drawn, in a frame where its baseline runs left to right and y grows downwards. */
type Item = { x: number; y: number; w: number; size: number; str: string; font: string; rtl: boolean };
/** Items with only word spaces between them: a table cell, or a stretch of a line of prose. */
type Seg = { x0: number; x1: number; text: string; font: string; size: number; y: number };
/**
 * A stretch read top to bottom. `column` heads a page column; `own` carries on no earlier text;
 * `heading` is the full-width heading it stands under.
 */
type Flow = { lines: Line[]; column?: boolean; own?: boolean; heading?: string };
type Line = { y: number; size: number; segs: Seg[] };
type PageLayout = { number: number; height: number; upright: Line[]; turned: Line[][] };

type Span = [number, number];
type Row = { cells: string[]; font: string; folded: number };
type TableBlock = { rows: Row[]; cols: Span[]; lines: Line[] };
type Block = { prose: Line[] } | { table: TableBlock };
type Carry = { page: number; header: string; font: string; bodyFont: string; cols: Span[] };

const median = (values: number[]) => [...values].sort((a, b) => a - b)[values.length >> 1] ?? 0;
const lineText = (line: Line) => line.segs.map((s) => s.text).join(' ');
const fontsOf = (line: Line) => [...new Set(line.segs.map((s) => s.font))].sort().join();

/** Reads one page's strings, grouped by the direction their baseline runs. */
async function readItems(page: PDFPageProxy, spend: (n: number) => void): Promise<Map<number, Item[]>> {
  const viewport = page.getViewport({ scale: 1 });
  const groups = new Map<number, Item[]>();
  // Streamed, so a page with an absurd amount of text is abandoned rather than collected first.
  const reader = page.streamTextContent().getReader();
  for (;;) {
    const { value, done } = await reader.read();
    if (done) return groups;
    for (const raw of (value as { items: Partial<TextItem>[] }).items) {
      if (typeof raw.str !== 'string' || !raw.transform) continue;
      spend(raw.str.length + 1);
      if (!raw.str.trim()) continue;
      const m = Util.transform(viewport.transform, raw.transform) as number[];
      if (!m.every(Number.isFinite)) continue;
      const [a = 1, b = 0, c = 0, d = 1, e = 0, f = 0] = m;
      const quarter = (Math.round(Math.atan2(b, a) / (Math.PI / 2)) + 4) % 4;
      const cos = [1, 0, -1, 0][quarter]!;
      const sin = [0, 1, 0, -1][quarter]!;
      const x = e * cos + f * sin;
      const w = Math.abs(raw.width ?? 0) || 0;
      const item = {
        y: f * cos - e * sin,
        size: Math.hypot(c, d) || 10,
        font: raw.fontName ?? '',
        rtl: raw.dir === 'rtl',
      };
      let bucket = groups.get(quarter);
      if (!bucket) groups.set(quarter, (bucket = []));
      // Fixed-width reports pad their columns with spaces inside one string.
      const perChar = w / raw.str.length;
      let at = 0;
      for (const part of raw.str.split(/(\s{3,})/)) {
        if (part.trim()) bucket.push({ ...item, str: part, x: x + at * perChar, w: part.length * perChar });
        at += part.length;
      }
    }
  }
}

const BULLET = /^([•▪‣◦●■○*–—-]|\(?(\d{1,3}|[a-z]|[ivx]{1,5})[.)])$/i;

/** A list marker set apart from its text is not a table column. */
function mergeMarker(segs: Seg[]): Seg[] {
  if (segs.length > 1 && BULLET.test(segs[0]!.text)) {
    const [marker, body] = segs.splice(0, 2) as [Seg, Seg];
    segs.unshift({ ...body, x0: marker.x0, text: `${marker.text} ${body.text}` });
  }
  return segs;
}

function toLine(items: Item[]): Line {
  items.sort((a, b) => a.x - b.x);
  const rtl = items.filter((i) => i.rtl).length * 2 > items.length;
  const groups: { x0: number; x1: number; items: Item[] }[] = [];
  for (const item of items) {
    const group = groups.at(-1);
    // Word spaces are about a third of the type size; a column gap is at least the whole of it.
    if (group && item.x - group.x1 <= item.size * 0.9) {
      const last = group.items.at(-1)!;
      // Some producers fake bold by drawing the same string twice.
      if (last.str === item.str && Math.abs(last.x - item.x) < 1) continue;
      group.items.push(item);
      group.x1 = Math.max(group.x1, item.x + item.w);
    } else groups.push({ x0: item.x, x1: item.x + item.w, items: [item] });
  }
  const segs: Seg[] = [];
  for (const group of groups) {
    const ordered = rtl ? [...group.items].reverse() : group.items;
    let text = '';
    let previous: Item | undefined;
    for (const item of ordered) {
      const gap = previous ? (rtl ? previous.x - (item.x + item.w) : item.x - (previous.x + previous.w)) : 0;
      text += (gap > item.size * 0.15 ? ' ' : '') + item.str;
      previous = item;
    }
    text = collapse(text);
    const { font, size, y } = group.items[0]!;
    if (text) segs.push({ x0: group.x0, x1: group.x1, text, font, size, y });
  }
  mergeMarker(segs);
  if (rtl) segs.reverse();
  return { y: items[0]!.y, size: median(items.map((i) => i.size)), segs };
}

/** Groups items that share a baseline, top of the page first. */
function toLines(items: Item[]): Line[] {
  items.sort((a, b) => a.y - b.y || a.x - b.x);
  const lines: Line[] = [];
  let group: Item[] = [];
  for (const item of items) {
    const first = group[0];
    if (first && item.y - first.y > Math.max(first.size, item.size) * 0.4) {
      lines.push(toLine(group));
      group = [];
    }
    group.push(item);
  }
  if (group.length) lines.push(toLine(group));
  return lines.filter((l) => l.segs.length);
}

/** Where a page is split into newspaper-style columns of prose, or null. */
function findGutter(lines: Line[]): number | null {
  let min = Infinity;
  let max = -Infinity;
  let count = 0;
  for (const line of lines) {
    for (const s of line.segs) {
      min = Math.min(min, s.x0);
      max = Math.max(max, s.x1);
      count++;
    }
  }
  if (lines.length < 5 || count < 10) return null;
  const candidates: { x: number; crossing: number }[] = [];
  for (let step = 0; step <= 120; step++) {
    const x = min + (max - min) * (0.2 + (0.6 * step) / 120);
    candidates.push({ x, crossing: lines.filter((l) => l.segs.some((s) => s.x0 < x && s.x1 > x)).length });
  }
  const fewest = Math.min(...candidates.map((c) => c.crossing));
  if (fewest > lines.length * 0.25) return null;
  const clear = candidates.filter((c) => c.crossing === fewest);
  const x = clear[clear.length >> 1]!.x;

  // Prose fills its column with long, even lines of several words. Table cells do not.
  const looksLikeProse = (side: Seg[][]) => {
    if (side.length < 5) return false;
    const widths = side.map((s) => s.at(-1)!.x1 - s[0]!.x0);
    const words = side.map((s) => s.reduce((n, seg) => n + seg.text.split(' ').length, 0));
    const widest = widths.reduce((a, b) => Math.max(a, b), 0);
    return (
      median(widths) >= (max - min) * 0.25 &&
      median(widths) >= widest * 0.7 &&
      median(words) >= 4 &&
      side.filter((s) => s.length === 1).length >= side.length * 0.7
    );
  };
  const left = lines.map((l) => l.segs.filter((s) => s.x1 <= x)).filter((s) => s.length);
  const right = lines.map((l) => l.segs.filter((s) => s.x0 >= x)).filter((s) => s.length);
  return looksLikeProse(left) && looksLikeProse(right) ? x : null;
}

const straddles = (line: Line, x: number) => line.segs.some((s) => s.x0 < x && s.x1 > x);
const leftOf = (line: Line, x: number) => line.segs.filter((s) => s.x1 <= x);
const rightOf = (line: Line, x: number) => line.segs.filter((s) => s.x0 >= x);

/**
 * Whether text on both sides of x sits on one baseline, as the cells of a table row do. Lines of
 * separate columns are only ever near each other, however close.
 */
const sharesBaseline = (line: Line, x: number) =>
  leftOf(line, x).some((a) => rightOf(line, x).some((b) => Math.abs(a.y - b.y) <= a.size * 0.15));

/** The commonest left edges that several strings share: where a second column could begin. */
function leftEdges(segs: Seg[]): number[] {
  const count = new Map<number, number>();
  for (const s of segs) count.set(Math.round(s.x0), (count.get(Math.round(s.x0)) ?? 0) + 1);
  // A bounded number of places, since each one is then checked against every line.
  const shared = [...count].filter(([, n]) => n >= 3).sort((a, b) => b[1] - a[1]);
  return shared.slice(0, 60).map(([x]) => x);
}

/**
 * Lines with text on both sides of x that follow one another closely are rows of a table, even when
 * the gap between its cells falls on x. They are read across, as are the lines that straddle x.
 */
function wholeLines(lines: Line[], x: number): Set<Line> {
  const whole = new Set(lines.filter((l) => straddles(l, x)));
  let chain: number[] = [];
  const close = () => {
    const rows = chain.map((i) => lines[i]!);
    if (rows.length >= 3 || (rows.length === 2 && rows.every((l) => l.segs.length > 2))) {
      for (let i = chain[0]!; i <= chain.at(-1)!; i++) whole.add(lines[i]!);
    }
    chain = [];
  };
  lines.forEach((line, i) => {
    if (whole.has(line)) return close();
    if (!sharesBaseline(line, x)) return;
    // One line of a wrapped cell may come between two rows.
    if (chain.length && i - chain.at(-1)! > 2) close();
    chain.push(i);
  });
  close();
  return whole;
}

/** Where each block of one side begins: its first line, and each line set off from the one above. */
function blockStarts(lines: Line[], side: (line: Line) => Seg[]): Line[] {
  const own = lines.filter((l) => side(l).length);
  const gaps = own.slice(1).map((l, i) => l.y - own[i]!.y);
  const usual = median(gaps);
  return own.filter((l, i) => !i || gaps[i - 1]! > usual * 1.3 || gaps[i - 1]! > side(l)[0]!.size * 3);
}

/** Whether the blocks either side of x repeatedly begin within about a line of each other. */
function startTogether(lines: Line[], x: number): boolean {
  const [fewer, more] = [blockStarts(lines, (l) => leftOf(l, x)), blockStarts(lines, (l) => rightOf(l, x))].sort(
    (a, b) => a.length - b.length,
  ) as [Line[], Line[]];
  // Both lists run down the page, so one pass over each is enough.
  let j = 0;
  let together = 0;
  for (const line of fewer) {
    while (j < more.length && more[j]!.y < line.y - line.size * 1.5) j++;
    if (j < more.length && more[j]!.y <= line.y + line.size * 1.5) together++;
  }
  return together >= 3 && together * 2 >= fewer.length;
}

/** Whether a string is set apart from the body of these strings by its size or typeface. */
function emphasis(segs: Seg[]): (s: Seg) => boolean {
  const chars = new Map<string, number>();
  for (const s of segs) chars.set(s.font, (chars.get(s.font) ?? 0) + s.text.length);
  const bodyFont = [...chars].sort((a, b) => b[1] - a[1])[0]?.[0];
  const bodySize = median(segs.map((s) => s.size));
  return (s) => s.size > bodySize * 1.15 || s.font !== bodyFont;
}

/**
 * Where a page is split into columns that run independently, such as a sidebar of short lines beside
 * a main column, or null. Prose is not asked for. Instead the two sides must hardly share
 * baselines, as the rows of a table would, and each must have a heading of its own. When in doubt the
 * page is read across: a table split into labels and values is far worse than a mixed sidebar.
 */
function findColumns(lines: Line[]): { x: number; whole: Set<Line> } | null {
  const segs = lines.flatMap((l) => l.segs);
  if (segs.length < 10) return null;
  const min = segs.reduce((n, s) => Math.min(n, s.x0), Infinity);
  const max = segs.reduce((n, s) => Math.max(n, s.x1), -Infinity);

  const standsOut = emphasis(segs);
  // Capitals alone do not make a heading: values such as "VOID" or "TBC" are written that way.
  const isHeading = ([s, ...more]: Seg[]) =>
    s !== undefined && !more.length && s.text.length <= 60 && s.text.split(' ').length <= 5 && standsOut(s);

  let best: { x: number; whole: Set<Line>; crossing: number } | null = null;
  for (const edge of leftEdges(segs)) {
    const x = edge - 2;
    if (x < min + (max - min) * 0.15 || x > min + (max - min) * 0.85) continue;
    const crossing = lines.filter((l) => straddles(l, x)).length;
    if (crossing > lines.length * 0.4 || (best && crossing >= best.crossing)) continue;
    const whole = wholeLines(lines, x);
    const split = lines.filter((l) => !whole.has(l));
    const left = split.filter((l) => leftOf(l, x).length);
    const right = split.filter((l) => rightOf(l, x).length);
    const fewer = Math.min(left.length, right.length);
    if (fewer < 4) continue;
    // Rows of a table are evidence even when other lines come between them, as in wrapped cells where
    // only the first lines line up. Rows already read across count too, if they lie among these lines.
    const among = split.length ? lines.slice(lines.indexOf(split[0]!), lines.indexOf(split.at(-1)!) + 1) : [];
    const shared = among.filter((l) => !straddles(l, x) && sharesBaseline(l, x)).length;
    if ((shared >= 2 && shared * 5 > fewer) || (shared >= 3 && shared * 10 >= fewer)) continue;
    const headings = (side: typeof leftOf) => split.filter((l) => !sharesBaseline(l, x) && isHeading(side(l, x)));
    const leftHeadings = headings(leftOf);
    const rightHeadings = headings(rightOf);
    if (!leftHeadings.length || !rightHeadings.length) continue;
    // Labels and values of a table need not share a baseline. What gives them away is that again and
    // again they start about a line apart. Headings that both stand clear of the other side outweigh it.
    const clear = (found: Line[], other: typeof leftOf) =>
      found.some((l) => among.every((m) => !other(m, x).length || Math.abs(m.y - l.y) > l.size * 1.5));
    if (!(clear(leftHeadings, rightOf) && clear(rightHeadings, leftOf)) && startTogether(among, x)) continue;
    best = { x, whole, crossing };
  }
  return best;
}

/** Puts lines into reading order: each column from top to bottom, left to right. */
function flows(lines: Line[], depth = 0): Flow[] {
  if (depth >= 2) return [{ lines }];
  const prose = findGutter(lines);
  const columns = prose === null ? findColumns(lines) : null;
  const gutter = prose ?? columns?.x;
  if (gutter === undefined) return [{ lines }];
  // Columns of prose carry a sentence from one to the next. Independent ones do not.
  const own = columns !== null;
  const out: Flow[] = [];
  const standsOut = emphasis(lines.flatMap((l) => l.segs));
  let heading: string | undefined;
  let across: Line[] = [];
  let left: Line[] = [];
  let right: Line[] = [];
  const pushAcross = () => {
    if (!across.length) return;
    // A full-width heading just above independent columns belongs to each of them.
    const last = across.at(-1)!;
    const [seg, ...more] = last.segs;
    const heads = own && !more.length && seg!.text.length <= 120 && straddles(last, gutter) && standsOut(seg!);
    heading = heads ? seg!.text : undefined;
    const body = heads ? across.slice(0, -1) : across;
    if (body.length) out.push({ lines: body, own });
    if (heads) out.push({ lines: [last], own, heading });
    across = [];
  };
  const pushColumns = () => {
    for (const side of [left, right]) {
      if (!side.length) continue;
      const [first, ...rest] = flows(side, depth + 1);
      out.push(...[{ ...first!, column: true, own: own || first!.own }, ...rest].map((f) => ({ ...f, heading: f.heading ?? heading })));
    }
    left = [];
    right = [];
  };
  for (const line of lines) {
    // A full-width heading ends the columns above it.
    if (columns ? columns.whole.has(line) : straddles(line, gutter)) {
      pushColumns();
      across.push(line);
      continue;
    }
    pushAcross();
    for (const [side, part] of [
      [left, leftOf(line, gutter)],
      [right, rightOf(line, gutter)],
    ] as const) {
      if (part.length) side.push({ y: part[0]!.y, size: median(part.map((s) => s.size)), segs: mergeMarker(part) });
    }
  }
  pushColumns();
  pushAcross();
  return out;
}

const overlapping = (cols: Span[], seg: Seg, slack = 0) =>
  cols.flatMap(([a, b], i) => (seg.x0 < b + slack && seg.x1 > a - slack ? [i] : []));

/** Adds a line's cells to the column extents. A cell spanning several columns changes none. */
function widen(cols: Span[], line: Line): void {
  for (const seg of line.segs) {
    if (cols.length > MAX_COLUMNS) return;
    const hit = overlapping(cols, seg);
    if (!hit.length) {
      cols.push([seg.x0, seg.x1]);
      cols.sort((a, b) => a[0] - b[0]);
    } else if (hit.length === 1) {
      const col = cols[hit[0]!]!;
      col[0] = Math.min(col[0], seg.x0);
      col[1] = Math.max(col[1], seg.x1);
    }
  }
}

function cellsOf(line: Line, cols: Span[], slack = 0): string[] {
  const cells = cols.map(() => '');
  for (const seg of line.segs) {
    let i = overlapping(cols, seg, slack)[0];
    if (i === undefined) {
      const distance = ([a, b]: Span) => Math.max(a - seg.x1, seg.x0 - b);
      i = cols.reduce((best, col, k) => (distance(col) < distance(cols[best]!) ? k : best), 0);
    }
    cells[i] = cells[i] ? `${cells[i]} ${seg.text}` : seg.text;
  }
  return cells;
}

/**
 * A header centred or aligned differently from its values looks like two columns that are never both
 * filled. Join such neighbours so the header stays over its values.
 */
function joinSplitColumns(cols: Span[], lines: Line[]): Span[] {
  const used = lines.map((l) => cellsOf(l, cols).map(Boolean));
  // The header may itself be wrapped onto a second, close line.
  const headerLines = lines[1] && lines[1].y - lines[0]!.y < lines[0]!.size * 1.4 ? 2 : 1;
  const onlyHeader = (filled: boolean[]) => filled.every((f, r) => !f || r < headerLines);
  const noHeader = (filled: boolean[]) => filled.slice(0, headerLines).every((f) => !f);
  const out: { span: Span; filled: boolean[] }[] = [];
  cols.forEach((col, i) => {
    const filled = used.map((row) => row[i]!);
    const last = out.at(-1);
    const belongTogether =
      last !== undefined &&
      !filled.some((f, r) => f && last.filled[r]) &&
      (col[0] - last.span[1] < lines[0]!.size * 2 ||
        (onlyHeader(filled) && noHeader(last.filled)) ||
        (onlyHeader(last.filled) && noHeader(filled)));
    if (last && belongTogether) {
      last.span = [last.span[0], col[1]];
      last.filled = last.filled.map((f, r) => f || filled[r]!);
    } else out.push({ span: col, filled });
  });
  return out.map((c) => c.span);
}

/** Longest text still extended by wrapping: beyond it, repeated joining would only cost time. */
const MAX_JOINED = 4000;

/**
 * Appends a wrapped line to the pieces of a cell or paragraph. A word hyphenated across lines keeps
 * its hyphen: dropping it would alter the quoted text.
 */
function wrapOnto(pieces: string[], next: string): void {
  const last = pieces.at(-1);
  if (last === undefined) pieces.push(next);
  else if (last.endsWith('­')) {
    pieces[pieces.length - 1] = last.slice(0, -1);
    pieces.push(next);
  } else pieces.push(/\p{L}-$/u.test(last) ? next : ` ${next}`);
}

function joinWrapped(above: string, below: string): string {
  const pieces = [above];
  wrapOnto(pieces, below);
  return pieces.join('');
}

/** Turns table lines into rows, folding the wrapped lines of a cell back into their row. */
function toRows(lines: Line[], cols: Span[], slack = 0): { rows: Row[]; used: number } {
  const gaps = lines.slice(1).map((l, i) => l.y - lines[i]!.y).sort((a, b) => a - b);
  const rowGap = gaps[Math.floor(gaps.length * 0.75)] ?? 0;
  const rows: Row[] = [];
  const ends: number[] = []; // For each row, how many lines it and those before it take up.
  /** Single-cell folds that can be taken back, by line. */
  const undo: ({ cell: number; before: string } | undefined)[] = [];
  lines.forEach((line, i) => {
    const cells = cellsOf(line, cols, slack);
    const previous = rows.at(-1);
    const gap = i ? line.y - lines[i - 1]!.y : 0;
    const filled = cells.flatMap((c, k) => (c ? [k] : []));
    // A line is folded into the row above only if it sits closer than rows do and leaves cells
    // empty. One that fills every column but the first is more likely a row under a merged cell.
    const wraps =
      previous !== undefined &&
      gap < rowGap * 0.85 &&
      filled.length < previous.cells.filter(Boolean).length &&
      !(cols.length > 2 && !cells[0] && filled.length === cols.length - 1) &&
      filled.every((k) => previous.cells[k] && previous.cells[k]!.length < MAX_JOINED) &&
      filled.every((k) => !(/\d/.test(previous.cells[k]!) && /^[\p{Sc}\d]/u.test(cells[k]!)));
    if (wraps) {
      const only = filled[0]!;
      // A word cut at a hyphen is clearly unfinished, so that fold stays.
      if (filled.length === 1 && !/\p{L}-$/u.test(previous.cells[only]!)) {
        undo[i] = { cell: only, before: previous.cells[only]! };
      }
      for (const k of filled) previous.cells[k] = joinWrapped(previous.cells[k]!, cells[k]!);
      previous.folded++;
      ends[ends.length - 1] = i + 1;
    } else {
      rows.push({ cells, font: fontsOf(line), folded: 0 });
      ends.push(i + 1);
    }
  });
  // A lone cell folded in at the very end may as well be a note under the table: when in doubt it is.
  for (let i = lines.length - 1; undo[i]; i--) {
    const last = rows.at(-1)!;
    last.cells[undo[i]!.cell] = undo[i]!.before;
    last.folded--;
    ends[ends.length - 1] = i;
  }
  // Single-celled lines trailing the table are the text that follows it.
  while (rows.length) {
    const last = rows.at(-1)!;
    if (last.folded || last.cells.filter(Boolean).length > 1) break;
    rows.pop();
    ends.pop();
  }
  return { rows, used: ends.at(-1) ?? 0 };
}

/** Splits a flow into stretches of prose and tables. */
function blocks(lines: Line[]): Block[] {
  const out: Block[] = [];
  let prose: Line[] = [];
  const flush = () => {
    if (prose.length) out.push({ prose });
    prose = [];
  };
  for (let i = 0; i < lines.length; ) {
    const first = lines[i]!;
    if (first.segs.length < 2) {
      prose.push(first);
      i++;
      continue;
    }
    const run = [first];
    const seen: Span[] = [];
    widen(seen, first);
    for (let j = i + 1; j < lines.length; j++) {
      const line = lines[j]!;
      const gap = line.y - run.at(-1)!.y;
      if (line.segs.length > 1 && gap <= line.size * 3.5) {
        run.push(line);
        widen(seen, line);
      } else if (line.segs.length === 1 && gap <= line.size * 1.8 && overlapping(seen, line.segs[0]!).length === 1) {
        run.push(line);
      } else break;
    }
    // Fullest rows first, so that a spanning cell cannot fuse the columns beneath it.
    let cols: Span[] = [];
    for (const line of run.filter((l) => l.segs.length > 1).sort((a, b) => b.segs.length - a.segs.length)) widen(cols, line);
    if (cols.length <= MAX_COLUMNS) cols = joinSplitColumns(cols, run);
    const { rows, used } = cols.length > 1 && cols.length <= MAX_COLUMNS ? toRows(run, cols) : { rows: [], used: 0 };
    if (!used) {
      for (const line of run) prose.push(line);
      i += run.length;
      continue;
    }
    flush();
    out.push({ table: { rows, cols, lines: run.slice(0, used) } });
    i += used;
  }
  flush();
  return out;
}

function rowText(row: Row): string {
  let end = row.cells.length;
  while (end && !row.cells[end - 1]) end--;
  return row.cells.slice(0, end).map(cellText).join(' | ');
}

/**
 * Whether a table at the head of a page carries on from one at the foot of the page before. If so,
 * returns its rows laid out in the earlier table's columns.
 */
function continuation(table: TableBlock, carry: Carry): Row[] | null {
  const touched = new Set<number>();
  for (const line of table.lines) {
    for (const seg of line.segs) {
      const hit = overlapping(carry.cols, seg, 6);
      if (hit.length !== 1) return null;
      touched.add(hit[0]!);
    }
  }
  if (touched.size < 2 || table.cols.length > carry.cols.length) return null;
  const { rows } = toRows(table.lines, carry.cols, 6);
  const first = rows[0];
  if (!first) return null;
  const text = rowText(first);
  if (text === carry.header) return rows;
  // Otherwise only positive evidence will do: a header set apart by typeface, and a first row that is
  // not set that way. Anything less is a new table, so that no row is put under the wrong headings.
  return carry.font !== carry.bodyFont && first.font === carry.bodyFont ? rows : null;
}

const CONTINUED = /\bcontinued\b|\bcont(?:['\u2019]d|\.)/i;
/** A short line saying the table runs on, which may sit between its two parts. */
const isContinuedNote = (block: Block) =>
  'prose' in block && block.prose.length <= 2 && block.prose.every((line) => CONTINUED.test(lineText(line)));

function paragraphs(lines: Line[]): string[] {
  const out: string[] = [];
  let pieces: string[] = [];
  let previous: Line | undefined;
  for (const line of lines) {
    const next = lineText(line);
    const breaks =
      previous &&
      (line.y - previous.y > previous.size * 1.6 ||
        line.y < previous.y ||
        Math.abs(line.size - previous.size) > previous.size * 0.15 ||
        /^([•▪‣◦●■○]|\d{1,3}[.)] )/.test(next));
    if (breaks) {
      out.push(pieces.join(''));
      pieces = [];
    }
    wrapOnto(pieces, next);
    previous = line;
  }
  if (pieces.length) out.push(pieces.join(''));
  return out;
}

const PAGE_NUMBER = /^(page\s*)?[-–]?\s*#(\s*(of|\/)\s*#)?\s*[-–]?$/i;

type Parts = { head: Line[]; body: Line[]; foot: Line[] };

/**
 * Running headers and footers: lines in the margins, set apart from the body, that repeat from page
 * to page. They are kept, but must not be taken for table rows or break a table's continuation.
 */
function splitFurniture(pages: PageLayout[]): Parts[] {
  const key = (line: Line) => lineText(line).replace(/\d+/g, '#');
  /** `lines` run from the edge of the page inwards. */
  const margin = (lines: Line[], inMargin: (l: Line) => boolean) => {
    let count = 0;
    while (count < Math.min(4, lines.length) && inMargin(lines[count]!)) count++;
    while (count && lines[count] && Math.abs(lines[count]!.y - lines[count - 1]!.y) <= lines[count - 1]!.size * 1.8) count--;
    return lines.slice(0, count);
  };
  const candidates = pages.map((p) => ({
    head: margin(p.upright.slice(0, 5), (l) => l.y < p.height * 0.1),
    foot: margin(p.upright.slice(-5).reverse(), (l) => l.y > p.height * 0.9),
  }));
  const seen = new Map<string, number>();
  for (const { head, foot } of candidates) {
    for (const k of new Set([...head, ...foot].map(key))) seen.set(k, (seen.get(k) ?? 0) + 1);
  }
  return pages.map((page, i) => {
    const running = (l: Line) => seen.get(key(l))! > 1 || PAGE_NUMBER.test(key(l));
    const head = candidates[i]!.head.filter(running);
    const foot = candidates[i]!.foot.filter(running).reverse();
    const excluded = new Set([...head, ...foot]);
    return { head, foot, body: page.upright.filter((l) => !excluded.has(l)) };
  });
}

function assemble(pages: PageLayout[]): Unit[] {
  const units: Unit[] = [];
  const layout = splitFurniture(pages);
  let carry: Carry | null = null;

  pages.forEach((page, p) => {
    // Set at the head of a column, so that the passage before it is not carried into it.
    let column = false;
    // The full-width heading over the columns being read.
    let heading: string | undefined;
    const emit = (text: string, header?: string) => {
      if (!text) return;
      const table = header === undefined ? {} : { table: { header } };
      const under = heading === undefined ? { section: null } : { section: heading, heading };
      units.push({ text, page: page.number, ...under, ...table, ...(column ? { column } : {}) });
      column = false;
    };
    // Held back, because a sentence may run on at the head of the next column.
    let pending = '';
    const flush = () => {
      // A heading is repeated over passages, so it is kept in one piece.
      (pending && pending === heading ? [pending] : sentences(pending)).forEach((s) => emit(s));
      pending = '';
    };
    const { head, body, foot } = layout[p]!;
    const previous: Carry | null = carry?.page === page.number - 1 ? carry : null;
    carry = null;

    head.forEach((l) => emit(lineText(l)));
    const order: Flow[] = [...flows(body), ...page.turned.map((lines) => ({ lines }))];
    const found = order.flatMap((flow) => blocks(flow.lines).map((block, i) => ({ ...block, start: i ? undefined : flow })));
    // Only a caption saying so may come before the rest of a table.
    const lead = found[0] && isContinuedNote(found[0]) ? 1 : 0;

    found.forEach((block, index) => {
      if (block.start && block.start.heading !== heading) {
        flush();
        heading = block.start.heading;
      }
      if (block.start?.column || block.start?.own) {
        // A column of prose that finishes the sentence before it belongs to the same passage.
        const mends = !block.start.own && 'prose' in block && /^\p{Ll}/u.test(lineText(block.prose[0]!));
        if (!mends) {
          flush();
          column = true;
        }
      }
      if ('prose' in block) {
        for (const paragraph of paragraphs(block.prose)) {
          const open = pending && pending.length < MAX_JOINED && !'.!?:。'.includes(pending.at(-1)!);
          if (open && /^\p{Ll}/u.test(paragraph)) {
            pending = joinWrapped(pending, paragraph);
          } else {
            flush();
            pending = paragraph;
          }
        }
        return;
      }
      flush();
      const { table } = block;
      let from = previous && index === lead ? previous : null;
      const continued = from ? continuation(table, from) : null;
      if (!continued) from = null;
      // A single line with a wide gap in it is not a table.
      if (!continued && table.rows.length < 2) {
        table.rows.forEach((r) => emit(r.cells.filter(Boolean).join(' ')));
        return;
      }
      const rows = continued ?? table.rows;
      const header = from?.header ?? rowText(rows[0]!);
      rows.forEach((r) => emit(rowText(r), header));
      if (found.slice(index + 1).every(isContinuedNote)) {
        carry = {
          page: page.number,
          header,
          font: from?.font ?? rows[0]!.font,
          bodyFont: rows.at(-1)!.font,
          cols: from?.cols ?? table.cols,
        };
      }
    });
    flush();
    heading = undefined;
    foot.forEach((l) => emit(lineText(l)));
  });
  return units;
}

async function open(bytes: Uint8Array) {
  const task = getDocument({
    // pdf.js takes ownership of the array it is given, so it gets a copy.
    data: new Uint8Array(bytes),
    // Nothing is fetched: character maps and fonts come from the installed package.
    cMapUrl: `${assets}/cmaps/`,
    standardFontDataUrl: `${assets}/standard_fonts/`,
    useWorkerFetch: false,
    useSystemFonts: false,
    disableFontFace: true,
    useWasm: false,
    // Warnings can quote the document, and document text stays out of the logs.
    verbosity: 0,
  });
  try {
    return { task, doc: (await task.promise) as PDFDocumentProxy };
  } catch (error) {
    await task.destroy().catch(() => {});
    if ((error as Error).name === 'PasswordException') {
      throw new IngestError('This PDF is protected by a password. Remove the password and upload it again.');
    }
    throw new IngestError('This PDF is damaged and could not be read.');
  }
}

export async function extractPdf(
  bytes: Uint8Array,
  limits: { maxPages: number },
): Promise<{ units: Unit[]; pages: number; unreadablePages: number[] }> {
  const { task, doc } = await open(bytes);
  try {
    if (doc.numPages > limits.maxPages) {
      throw new IngestError(`This PDF has ${doc.numPages} pages; the limit is ${limits.maxPages}.`);
    }
    const spend = textBudget();
    const deadline = Date.now() + MAX_MILLIS;
    const pages: PageLayout[] = [];
    const unreadablePages: number[] = [];
    for (let number = 1; number <= doc.numPages; number++) {
      if (Date.now() > deadline) throw new IngestError('This PDF takes too long to read. Split it into smaller files.');
      try {
        const page = await doc.getPage(number);
        const groups = await readItems(page, spend);
        // The direction most of the page is written in is its upright one.
        const sizes = [...groups].map(([quarter, items]) => ({ quarter, items, chars: items.reduce((n, i) => n + i.str.length, 0) }));
        sizes.sort((a, b) => b.chars - a.chars);
        const [main, ...rest] = sizes.map((g) => ({ quarter: g.quarter, lines: toLines(g.items) }));
        const upright = main?.lines ?? [];
        if (!upright.length) unreadablePages.push(number);
        // Margins are only meaningful for text that is not turned.
        const height = main?.quarter === 0 ? page.getViewport({ scale: 1 }).height : Number.NaN;
        pages.push({ number, height, upright, turned: rest.map((g) => g.lines) });
        page.cleanup();
      } catch (error) {
        if (error instanceof IngestError) throw error;
        // One bad page should not cost the user the rest; it is reported to them.
        unreadablePages.push(number);
        pages.push({ number, height: Number.NaN, upright: [], turned: [] });
      }
    }
    return { units: assemble(pages), pages: doc.numPages, unreadablePages };
  } finally {
    await task.destroy().catch(() => {});
  }
}
