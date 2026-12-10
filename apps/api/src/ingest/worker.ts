// Turns uploaded files into searchable chunks, one document at a time, off the request path.
import type { Config } from '../config.js';
import type { Db } from '../db/db.js';
import type { Embedder } from './embedder.js';
import type { ThreadResult } from './extract-thread.js';
import { runExtraction } from './run-extraction.js';
import { IngestError } from './text.js';

export type WorkerDeps = {
  db: Db;
  config: Config;
  embedder: Embedder;
  /** Limits on the extraction thread. */
  timeoutMs?: number;
  memoryMb?: number;
  threadEntry?: URL;
};

export interface IngestWorker {
  enqueue(userId: string, documentId: string, version: number): void;
  /** Queues every document a previous run left processing. */
  resume(): Promise<void>;
  /** Resolves when the queue is empty. */
  idle(): Promise<void>;
}

const EMBED_STEP = 32;
const DIMENSIONS = 384;
/** A document that has twice taken the process down with it is not tried again. */
const MAX_ATTEMPTS = 2;
const INSERT_STEP = 100;

export function createWorker(deps: WorkerDeps): IngestWorker {
  const { db, config, embedder, timeoutMs = 120_000, memoryMb = 768, threadEntry } = deps;
  let tail: Promise<void> = Promise.resolve();

  /** True while this version is still the one waiting to be processed. */
  const isCurrent = (userId: string, documentId: string, version: number) =>
    db.asUser(userId, async (q) => {
      const found = await q.query(
        `SELECT 1 FROM documents WHERE id = $1 AND version = $2 AND status = 'processing'`,
        [documentId, version],
      );
      return found.rows.length > 0;
    });

  async function process(userId: string, documentId: string, version: number): Promise<void> {
    // Counted first, in its own transaction, so that it stands if the work kills the process.
    const document = await db.asUser(userId, async (q) => {
      const found = await q.query<{ name: string; file: Uint8Array }>(
        `UPDATE documents SET attempts = attempts + 1
         WHERE id = $1 AND version = $2 AND status = 'processing' RETURNING name, file`,
        [documentId, version],
      );
      return found.rows[0];
    });
    if (!document) return;

    const result = await runExtraction(
      { bytes: document.file, name: document.name, maxPages: config.maxPages },
      { timeoutMs, memoryMb, entry: threadEntry },
    );
    const vectors: number[][] = [];
    for (let i = 0; i < result.chunks.length; i += EMBED_STEP) {
      // A long document that has since been replaced or deleted is not worth finishing.
      if (!(await isCurrent(userId, documentId, version))) return;
      vectors.push(...(await embedder.embed(result.chunks.slice(i, i + EMBED_STEP).map((c) => c.text))));
    }
    // A missing vector would be stored as NULL and that passage would silently never be found.
    if (vectors.length !== result.chunks.length || vectors.some((v) => v.length !== DIMENSIONS)) {
      throw new Error('The embedder returned unusable vectors.');
    }
    await save(userId, documentId, version, result, vectors);
  }

  /** Writes nothing unless the document still exists at the version that was read. */
  async function save(
    userId: string,
    documentId: string,
    version: number,
    result: ThreadResult,
    vectors: number[][],
  ): Promise<void> {
    await db.asUser(userId, async (q) => {
      // The update locks the row first, so a delete or new version waits for the chunks or wins.
      const current = await q.query(
        `UPDATE documents SET status = 'ready', error = NULL, kind = $3, pages = $4,
           unreadable_pages = $5::int[], updated_at = now()
         WHERE id = $1 AND version = $2 AND status = 'processing' RETURNING id`,
        [documentId, version, result.kind, result.pages, `{${result.unreadablePages.join(',')}}`],
      );
      if (!current.rows.length) return;
      await q.query('DELETE FROM chunks WHERE document_id = $1', [documentId]);
      for (let i = 0; i < result.chunks.length; i += INSERT_STEP) {
        const rows = result.chunks.slice(i, i + INSERT_STEP).map((c, j) => ({
          ordinal: c.ordinal,
          page: c.page,
          section: c.section,
          char_start: c.charStart,
          char_end: c.charEnd,
          blocks: c.blocks,
          text: c.text,
          embedding: JSON.stringify(vectors[i + j]),
        }));
        await q.query(
          `INSERT INTO chunks (document_id, user_id, ordinal, page, section, char_start, char_end, blocks, text, embedding)
           SELECT $1, $2, r.ordinal, r.page, r.section, r.char_start, r.char_end, r.blocks, r.text, r.embedding::vector
           FROM jsonb_to_recordset($3::jsonb) AS r(
             ordinal int, page int, section text, char_start int, char_end int, blocks jsonb, text text, embedding text)`,
          [documentId, userId, JSON.stringify(rows)],
        );
      }
    });
  }

  async function job(userId: string, documentId: string, version: number): Promise<void> {
    try {
      await process(userId, documentId, version);
    } catch (error) {
      let reason = 'Something went wrong while processing this file. Please upload it again.';
      if (error instanceof IngestError) reason = error.message;
      // Messages of other errors can quote document text, so only the type and code are logged.
      else logFailure(documentId, error);
      await db.asUser(userId, (q) =>
        q.query(
          `UPDATE documents SET status = 'failed', error = $3, updated_at = now()
           WHERE id = $1 AND version = $2 AND status = 'processing'`,
          [documentId, version, reason],
        ),
      );
    }
  }

  const logFailure = (documentId: string, error: unknown) => {
    const { name, code } = error as { name?: string; code?: string };
    console.error(`processing document ${documentId} failed: ${name} ${code ?? ''}`);
  };

  const enqueue = (userId: string, documentId: string, version: number) => {
    tail = tail.then(() => job(userId, documentId, version)).catch((error) => logFailure(documentId, error));
  };

  return {
    enqueue,
    async resume() {
      const left = await db.asSystem(async (q) => {
        await q.query(
          `UPDATE documents SET status = 'failed', error = $2, updated_at = now()
           WHERE status = 'processing' AND attempts >= $1`,
          [MAX_ATTEMPTS, 'This file could not be processed: the server stopped each time it tried.'],
        );
        return q.query<{ id: string; user_id: string; version: number }>(
          `SELECT id, user_id, version FROM documents WHERE status = 'processing' ORDER BY updated_at`,
        );
      });
      for (const row of left.rows) enqueue(row.user_id, row.id, row.version);
    },
    async idle() {
      let seen: Promise<void>;
      do {
        seen = tail;
        await seen;
      } while (seen !== tail);
    },
  };
}
