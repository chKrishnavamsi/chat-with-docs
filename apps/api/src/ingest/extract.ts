import { extractDocx } from './docx.js';
import { extractPdf } from './pdf.js';
import { cellText, clean, collapse, IngestError, sentences, textBudget, type Kind, type Unit } from './text.js';

export { IngestError, type Kind, type Unit };

const startsWith = (bytes: Uint8Array, magic: number[]) => magic.every((b, i) => bytes[i] === b);

/** UTF-16 with a byte order mark, UTF-8, or the Windows code page; null if it is not text at all. */
function decode(bytes: Uint8Array): string | null {
  const utf16 = startsWith(bytes, [0xff, 0xfe]) ? 'utf-16le' : startsWith(bytes, [0xfe, 0xff]) ? 'utf-16be' : null;
  let text: string;
  if (utf16) text = new TextDecoder(utf16).decode(bytes);
  else {
    try {
      text = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
    } catch {
      text = new TextDecoder('windows-1252').decode(bytes);
    }
  }
  return /[\u0000-\u0008\u000e-\u0019\u001c-\u001f]/.test(text) ? null : text;
}

/** Decides what a file is from its bytes; the name only picks between text and Markdown. */
export function detectKind(bytes: Uint8Array, filename: string): Kind {
  if (!bytes.length) throw new IngestError('This file is empty.');
  const name = filename.toLowerCase();
  const buffer = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);

  // Some producers put a few junk bytes before the header.
  const header = buffer.subarray(0, 1024).indexOf('%PDF-');
  if (header === 0 || (header > 0 && name.endsWith('.pdf'))) return 'pdf';

  if (startsWith(bytes, [0x50, 0x4b, 0x03, 0x04])) {
    // Entry names are stored uncompressed.
    if (buffer.includes('word/document.xml')) return 'docx';
    throw new IngestError('This zip file is not a Word document. Upload a PDF, Word (.docx), text or Markdown file.');
  }
  if (startsWith(bytes, [0xd0, 0xcf, 0x11, 0xe0])) {
    throw new IngestError('This is an old .doc file or a password-protected one. Save it as .docx without a password.');
  }
  if (name.endsWith('.pdf')) throw new IngestError('This is not a valid PDF file.');
  if (name.endsWith('.docx')) throw new IngestError('This is not a valid Word (.docx) file.');
  if (decode(bytes) === null) {
    throw new IngestError('This is not a text file. Upload a PDF, Word (.docx), text or Markdown file.');
  }
  return /\.(md|markdown)$/.test(name) ? 'md' : 'txt';
}

const LIST_ITEM = /^\s*([-*+•]|\d{1,3}[.)])\s/;
/** Columns lined up with tabs or runs of spaces: each line means something on its own. */
const ALIGNED = /\S(\t| {3})\s*\S/;

/** The cells of a Markdown table line; `\|` is a literal pipe. */
function cells(line: string): string[] {
  const parts = line.trim().split(/(?<!\\)\|/);
  if (parts.length > 1 && !parts[0]!.trim()) parts.shift();
  if (parts.length > 1 && !parts.at(-1)!.trim()) parts.pop();
  return parts.map((p) => cellText(collapse(p.replaceAll('\\|', '|'))));
}

function isDivider(line: string | undefined): boolean {
  const compact = line?.replace(/\s+/g, '') ?? '';
  return compact.includes('|') && compact.includes('-') && compact.split('|').every((c) => /^(:?-+:?)?$/.test(c));
}

function extractText(source: string, markdown: boolean): Unit[] {
  textBudget()(source.length);
  const lines = clean(source).split(/\r\n?|\n/);
  const units: Unit[] = [];
  let section: string | null = null;
  let paragraph: string[] = [];
  let fenced = false;

  const emit = (text: string, table?: { header: string }) => {
    if (text) units.push({ text, page: null, section, ...(table ? { table } : {}) });
  };
  const flush = () => {
    if (paragraph.some((l) => ALIGNED.test(l))) paragraph.forEach((l) => emit(l.trim()));
    else sentences(paragraph.join(' ')).forEach((s) => emit(s));
    paragraph = [];
  };

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    const trimmed = line.trim();
    if (markdown && /^(```|~~~)/.test(trimmed)) {
      flush();
      fenced = !fenced;
      continue;
    }
    if (fenced) {
      emit(trimmed);
      continue;
    }
    if (!trimmed) {
      flush();
      continue;
    }
    const heading = markdown ? /^ {0,3}#{1,6}(\s.*)?$/.exec(line) : null;
    if (heading) {
      flush();
      let title = collapse(heading[1] ?? '');
      // Optional closing hashes, as in "## Title ##".
      let end = title.length;
      while (title[end - 1] === '#') end--;
      if (end === 0 || title[end - 1] === ' ') title = title.slice(0, end).trim();
      if (title) {
        section = title;
        emit(title);
      }
      continue;
    }
    if (markdown && trimmed.includes('|') && isDivider(lines[i + 1])) {
      flush();
      const header = cells(line).join(' | ');
      emit(header, { header });
      for (i += 2; i < lines.length && lines[i]!.trim() && lines[i]!.includes('|'); i++) {
        emit(cells(lines[i]!).join(' | '), { header });
      }
      i--;
      continue;
    }
    if (LIST_ITEM.test(line)) flush();
    paragraph.push(line);
  }
  flush();
  return units;
}

type Extracted = { units: Unit[]; pages: number | null; unreadablePages: number[] };

export async function extract(bytes: Uint8Array, kind: Kind, limits: { maxPages: number }): Promise<Extracted> {
  let result: Extracted;
  if (kind === 'pdf') result = await extractPdf(bytes, limits);
  else if (kind === 'docx') result = { units: await extractDocx(bytes), pages: null, unreadablePages: [] };
  else {
    const text = decode(bytes);
    if (text === null) throw new IngestError('This is not a text file.');
    result = { units: extractText(text, kind === 'md'), pages: null, unreadablePages: [] };
  }
  if (!result.units.length) {
    throw new IngestError(
      kind === 'pdf'
        ? 'This PDF has no text that can be read. It is probably scanned: run it through OCR first.'
        : 'This file has no text in it.',
    );
  }
  return result;
}
