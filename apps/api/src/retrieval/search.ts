// Finds the passages that may answer a question: by meaning (vectors) and by words (full text),
// because each misses what the other finds, such as an exact identifier.
import type { Db } from '../db/db.js';
import type { Embedder } from '../ingest/embedder.js';
import type { Kind } from '../ingest/text.js';

export type Source = {
  chunkId: string;
  documentId: string;
  version: number;
  name: string;
  kind: Kind;
  page: number | null;
  section: string | null;
  charStart: number;
  charEnd: number;
  blocks: string[];
};

/** Taken from each of the two searches. */
const CANDIDATES = 20;
/** The usual damping constant of reciprocal rank fusion. */
const RRF_K = 60;
const BEST = 8;
/** This many of the best bring the chunks before and after them. */
const WITH_NEIGHBOURS = 3;
const LIMIT = 12;

/**
 * The words of a question, any one of which may match. websearch_to_tsquery accepts any input;
 * only its quote and minus operators are removed. A hyphen inside a word (INV-20931) stays.
 */
function anyWord(query: string): string {
  return query
    .replace(/["\u0000]/g, ' ')
    .replace(/(?<![\p{L}\p{M}\p{N}])-/gu, ' ')
    .split(/\s+/)
    .filter(Boolean)
    .join(' or ');
}

// One statement, so that every part sees the same version of every document.
// $1 query vector, $2 keyword query, $3 how many sources at most.
const SEARCH = `
WITH ready AS NOT MATERIALIZED (
  SELECT c.id, c.document_id, c.ordinal, c.embedding, c.tsv
  FROM chunks c JOIN documents d ON d.id = c.document_id
  WHERE d.status = 'ready'
),
by_vector AS (
  SELECT id, row_number() OVER (ORDER BY embedding <=> $1::vector, id) AS rank
  FROM ready
  ORDER BY rank LIMIT ${CANDIDATES}
),
by_words AS (
  SELECT id, row_number() OVER (ORDER BY ts_rank_cd(tsv, words) DESC, id) AS rank
  FROM ready, websearch_to_tsquery('english', $2) AS words
  WHERE tsv @@ words
  ORDER BY rank LIMIT ${CANDIDATES}
),
best AS (
  -- Equal scores: the keyword match goes first.
  SELECT id, row_number() OVER (
    ORDER BY sum(1.0 / (${RRF_K} + rank)) DESC, min(rank) FILTER (WHERE words) NULLS LAST, id
  ) AS rank
  FROM (
    SELECT id, rank, false AS words FROM by_vector
    UNION ALL
    SELECT id, rank, true FROM by_words
  ) AS found
  GROUP BY id
  ORDER BY rank LIMIT LEAST(${BEST}, $3::int)
),
wanted AS (
  -- The best come first, then neighbours in the order of the passage they belong to.
  SELECT id, 0 AS neighbour, rank FROM best
  UNION ALL
  SELECT n.id, 1, b.rank
  FROM best b
  JOIN ready r ON r.id = b.id
  JOIN ready n ON n.document_id = r.document_id AND n.ordinal IN (r.ordinal - 1, r.ordinal + 1)
  WHERE b.rank <= ${WITH_NEIGHBOURS}
),
chosen AS (
  SELECT id FROM wanted
  GROUP BY id
  ORDER BY min(neighbour), min(rank), id
  LIMIT $3::int
)
SELECT c.id AS "chunkId", c.document_id AS "documentId", d.version, d.name, d.kind, c.page, c.section,
  c.char_start AS "charStart", c.char_end AS "charEnd", c.blocks
FROM chosen
JOIN chunks c ON c.id = chosen.id
JOIN documents d ON d.id = c.document_id
ORDER BY d.created_at, d.id, c.ordinal`;

/** The user's passages for a question, in reading order. At most opts.limit of them (12). */
export async function search(
  db: Db,
  embedder: Embedder,
  userId: string,
  query: string,
  opts: { limit?: number } = {},
): Promise<Source[]> {
  // Before the transaction: embedding is slow and the database may have a single connection.
  const vector = await embedder.embedQuery(query);
  // Row-level security limits every table here to this user's rows.
  const found = await db.asUser(userId, (q) =>
    q.query<Source>(SEARCH, [JSON.stringify(vector), anyWord(query), opts.limit ?? LIMIT]),
  );
  return found.rows;
}
