// The original PDF pages an answer cites, so the approver can check what extraction may have misread.
import { PDFDocument } from 'pdf-lib';
import type { Db } from '../db/db.js';
import type { Draft, PagePdf } from '../llm/types.js';
import type { Source } from '../retrieval/search.js';

export const MAX_PAGES = 5;

/** A new PDF holding only the given 1-based pages that exist, in ascending order. */
export async function cutPages(bytes: Uint8Array, pages: number[]): Promise<Uint8Array> {
  const original = await PDFDocument.load(bytes, { updateMetadata: false });
  const count = original.getPageCount();
  const wanted = [...new Set(pages)].filter((p) => Number.isInteger(p) && p >= 1 && p <= count).sort((a, b) => a - b);
  const cut = await PDFDocument.create();
  for (const page of await cut.copyPages(original, wanted.map((p) => p - 1))) cut.addPage(page);
  return cut.save();
}

/**
 * The cited pages of PDF sources, at most five, in the order the draft cites them. A file that
 * cannot be read or cut is left out: the approver still has the extracted text.
 */
export async function citedPages(db: Db, userId: string, draft: Draft, sources: Source[]): Promise<PagePdf[]> {
  if (draft.kind !== 'answer') return [];
  const byDocument = new Map<string, { source: Source; pages: number[] }>();
  let total = 0;
  for (const citation of draft.segments.flatMap((s) => s.citations)) {
    const source = sources[citation.sourceIndex];
    if (!source || source.kind !== 'pdf' || source.page === null) continue;
    const entry = byDocument.get(source.documentId) ?? { source, pages: [] };
    if (entry.pages.includes(source.page)) continue;
    if (total === MAX_PAGES) break;
    entry.pages.push(source.page);
    byDocument.set(source.documentId, entry);
    total += 1;
  }
  if (byDocument.size === 0) return [];

  // Only the version the sources came from: a newer file's pages would not match the text.
  const files = await db.asUser(userId, (q) =>
    q.query<{ id: string; file: Uint8Array }>(
      `SELECT d.id, d.file FROM documents d
       JOIN jsonb_to_recordset($1::jsonb) AS s(id uuid, version int) ON s.id = d.id AND s.version = d.version`,
      [JSON.stringify([...byDocument.values()].map(({ source }) => ({ id: source.documentId, version: source.version })))],
    ),
  );
  const out: PagePdf[] = [];
  for (const { id, file } of files.rows) {
    const { source, pages } = byDocument.get(id)!;
    try {
      out.push({ name: source.name, pages: [...pages].sort((a, b) => a - b), data: await cutPages(file, pages) });
    } catch {
      // Unreadable here although it was extracted: skip the pages, keep the answer.
    }
  }
  return out;
}
