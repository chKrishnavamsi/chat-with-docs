import type { ChunkDto, DocumentDto } from '@cwyd/shared';
import { HttpError } from '../auth/middleware.js';
import type { Config } from '../config.js';
import type { Db, Queryable } from '../db/db.js';
import { clean, type Kind } from '../ingest/text.js';

export type Upload = { name: string; bytes: Buffer };
export type OnConflict = 'replace' | 'keep' | undefined;

const MAX_NAME = 200;
const COLUMNS = 'id, name, kind, version, status, error, pages, unreadable_pages, size, updated_at';

type Row = Omit<DocumentDto, 'unreadablePages' | 'updatedAt'> & { unreadable_pages: number[]; updated_at: Date | string };

const toDto = ({ unreadable_pages, updated_at, ...row }: Row): DocumentDto => ({
  ...row,
  unreadablePages: unreadable_pages,
  updatedAt: new Date(updated_at).toISOString(),
});

const notFound = () => new HttpError(404, 'not_found', 'Document not found.');

/** Multer reads filenames as latin1; browsers send UTF-8. */
export function fileName(raw: string): string {
  let name = raw;
  // A name with characters beyond latin1 was already decoded properly.
  if (!/[^\u0000-\u00ff]/.test(name)) {
    try {
      name = new TextDecoder('utf-8', { fatal: true }).decode(Buffer.from(name, 'latin1'));
    } catch {
      // Not UTF-8 after all.
    }
  }
  // Bidirectional controls can make a name read as something it is not.
  const visible = clean(name.split(/[/\\]/).pop()!).replace(/[\u202a-\u202e\u2066-\u2069]/g, '');
  const base = visible.replace(/\s+/g, ' ').trim();
  return [...base].slice(0, MAX_NAME).join('') || 'document';
}

export const isPdf = (bytes: Uint8Array) => Buffer.from(bytes.subarray(0, 1024)).includes('%PDF-');

/** A first guess so the row can be stored; the extraction thread decides from the content. */
function guessKind({ name, bytes }: Upload): Kind {
  if (isPdf(bytes)) return 'pdf';
  const extension = /\.(docx|md|markdown)$/i.exec(name)?.[1]?.toLowerCase();
  return extension === 'docx' ? 'docx' : extension ? 'md' : 'txt';
}

export async function listDocuments(db: Db, userId: string): Promise<DocumentDto[]> {
  const found = await db.asUser(userId, (q) =>
    q.query<Row>(`SELECT ${COLUMNS} FROM documents ORDER BY created_at, id`),
  );
  return found.rows.map(toDto);
}

/** "Not searched" notes name files, so a name that is gone is taken out of them. */
const clearNotices = (q: Queryable, name: string) =>
  q.query('UPDATE messages SET notice = NULL WHERE strpos(notice, $1) > 0', [name]);

/** Replaces the file and, in the same transaction, drops everything taken from the old one. */
async function replace(q: Queryable, documentId: string, upload: Upload): Promise<DocumentDto> {
  const old = await q.query<{ name: string }>('SELECT name FROM documents WHERE id = $1 FOR UPDATE', [documentId]);
  if (!old.rows[0]) throw notFound();
  // Delete only knows the current name, so notes naming the old one are cleared now.
  if (old.rows[0].name !== upload.name) await clearNotices(q, old.rows[0].name);
  const updated = await q.query<Row>(
    `UPDATE documents SET version = version + 1, name = $2, kind = $3, file = $4, size = $5,
       status = 'processing', attempts = 0, error = NULL, pages = NULL, unreadable_pages = '{}', updated_at = now()
     WHERE id = $1 RETURNING ${COLUMNS}`,
    [documentId, upload.name, guessKind(upload), upload.bytes, upload.bytes.length],
  );
  await q.query('DELETE FROM chunks WHERE document_id = $1', [documentId]);
  return toDto(updated.rows[0]);
}

export function newVersion(db: Db, userId: string, documentId: string, upload: Upload): Promise<DocumentDto> {
  return db.asUser(userId, (q) => replace(q, documentId, upload));
}

export function createDocument(
  db: Db,
  config: Config,
  userId: string,
  upload: Upload,
  onConflict: OnConflict,
): Promise<{ document: DocumentDto; created: boolean }> {
  return db.asUser(userId, async (q) => {
    // One upload at a time per user, so the name and count checks hold on real Postgres too.
    await q.query('SELECT pg_advisory_xact_lock(hashtext($1))', [userId]);
    if (onConflict !== 'keep') {
      const same = await q.query<{ id: string }>(
        'SELECT id FROM documents WHERE name = $1 ORDER BY updated_at DESC, id LIMIT 1',
        [upload.name],
      );
      const existing = same.rows[0]?.id;
      if (existing) {
        if (onConflict === 'replace') return { document: await replace(q, existing, upload), created: false };
        throw new HttpError(409, 'name_exists', 'You already have a document with this name.', { documentId: existing });
      }
    }
    const count = await q.query<{ n: number }>('SELECT count(*)::int AS n FROM documents');
    if (count.rows[0]!.n >= config.maxDocsPerUser) {
      throw new HttpError(
        409,
        'too_many_documents',
        `You can keep at most ${config.maxDocsPerUser} documents. Delete one to add another.`,
      );
    }
    const inserted = await q.query<Row>(
      `INSERT INTO documents (user_id, name, kind, file, size) VALUES ($1, $2, $3, $4, $5) RETURNING ${COLUMNS}`,
      [userId, upload.name, guessKind(upload), upload.bytes, upload.bytes.length],
    );
    return { document: toDto(inserted.rows[0]!), created: true };
  });
}

/** Removes the document and everything quoted from it, in one transaction. */
export async function deleteDocument(db: Db, userId: string, documentId: string): Promise<void> {
  await db.asUser(userId, async (q) => {
    // Locked first: an answer being saved against this document either lands before the
    // redaction below or finds the document gone.
    const found = await q.query<{ name: string }>('SELECT name FROM documents WHERE id = $1 FOR UPDATE', [documentId]);
    if (!found.rows.length) throw notFound();
    await clearNotices(q, found.rows[0]!.name);
    await q.query(
      `UPDATE messages SET status = 'redacted', content = '', citations = '[]', passages = '[]'
       WHERE role = 'assistant' AND sources @> $1::jsonb`,
      [JSON.stringify([{ documentId }])],
    );
    await q.query('DELETE FROM documents WHERE id = $1', [documentId]);
  });
}

export async function documentFile(db: Db, userId: string, documentId: string) {
  const found = await db.asUser(userId, (q) =>
    q.query<{ name: string; kind: Kind; file: Uint8Array }>('SELECT name, kind, file FROM documents WHERE id = $1', [
      documentId,
    ]),
  );
  if (!found.rows[0]) throw notFound();
  return found.rows[0];
}

export function documentText(db: Db, userId: string, documentId: string): Promise<ChunkDto[]> {
  return db.asUser(userId, async (q) => {
    const found = await q.query('SELECT 1 FROM documents WHERE id = $1', [documentId]);
    if (!found.rows.length) throw notFound();
    const chunks = await q.query<ChunkDto>(
      `SELECT page, section, char_start AS "charStart", char_end AS "charEnd", text
       FROM chunks WHERE document_id = $1 ORDER BY ordinal`,
      [documentId],
    );
    return chunks.rows;
  });
}
