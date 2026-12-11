// What the extractors share. Documents are hostile input: everything here is linear in its input.

export type Kind = 'pdf' | 'docx' | 'txt' | 'md';

/** The message is shown to the user. */
export class IngestError extends Error {
  override name = 'IngestError';
}

export type Unit = {
  text: string;
  page: number | null;
  section: string | null;
  table?: { header: string };
  /** The first text of a page column: it does not share a passage with what came before. */
  column?: boolean;
  /** The full-width heading over this column. Every passage of the column shows it. */
  heading?: string;
};

/** Far above any real document of 500 pages; it bounds memory and embedding time. */
export const MAX_TEXT_CHARS = 8_000_000;

/** Counts extracted text and fails the document rather than silently cutting it short. */
export function textBudget() {
  let used = 0;
  return (chars: number): void => {
    used += chars;
    if (used > MAX_TEXT_CHARS) throw new IngestError('This file holds too much text to process. Split it into smaller files.');
  };
}

/** Rows are written as cells joined by "|", so a pipe inside a cell must not look like one. */
export const cellText = (cell: string): string => cell.replaceAll('|', '¦');

/** Postgres rejects NUL and lone surrogates, and other control characters are noise. */
export function clean(text: string): string {
  return text.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f\p{Surrogate}]/gu, '');
}

// Some PDFs and exports give Arabic as positional glyph forms, which no search would match.
const ARABIC_FORMS = /[ﭐ-﷿ﹰ-﻾]+/g;

export const collapse = (text: string): string =>
  clean(text)
    .replace(ARABIC_FORMS, (forms) => forms.normalize('NFKC'))
    .replace(/\s+/g, ' ')
    .trim();

/** "1." or "b)" on its own is a list marker the segmenter has cut from its item. */
const MARKER = /^(\d{1,3}|[a-z])[.)]$/i;

const segmenter = new Intl.Segmenter('en', { granularity: 'sentence' });
// The segmenter slows down badly on very long strings, so it is fed bounded slices.
const SLICE = 10_000;

export function sentences(paragraph: string): string[] {
  const text = collapse(paragraph);
  const out: string[] = [];
  let marker = '';
  for (let start = 0; start < text.length; ) {
    let end = Math.min(start + SLICE, text.length);
    if (end < text.length) {
      const space = text.lastIndexOf(' ', end);
      if (space > start) end = space;
    }
    for (const { segment } of segmenter.segment(text.slice(start, end))) {
      const sentence = segment.trim();
      if (!sentence) continue;
      if (MARKER.test(sentence)) marker += `${sentence} `;
      else {
        out.push(marker + sentence);
        marker = '';
      }
    }
    start = end;
  }
  if (marker) out.push(marker.trim());
  return out;
}
