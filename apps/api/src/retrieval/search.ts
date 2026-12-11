// Finds the passages that may answer a question: by meaning (vectors) and by words (full text),
// because each misses what the other finds. Identifiers in the question are searched for as well.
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
  /** 1 for the best passage: results come in reading order, so this keeps how well each matched. */
  rank: number;
};

/** Taken from each of the searches. */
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

/** What may stand between the letters and digits of one identifier. A table's cell border may not. */
const JOINT = '[-‐‑‒–—._/#: \t\n]';

/**
 * One pattern for each word of the question that contains a digit, such as INV-20931 or §4.2.
 * Full-text search reads "INV-20931" as "inv" and "-20931", so it misses the other spellings. The
 * patterns accept them: letters and digits may be joined (INV20931) or separated (INV 20931), and a
 * number on its own matches. Two numbers must stay separated, so that 4.2 is not 42.
 */
function identifiers(query: string): string[] {
  const words = query.split(/[\s\u0000]+/).filter((word) => /\p{N}/u.test(word));
  return words.map((word) => {
    // Letters and digits only, so nothing needs escaping.
    const parts = word.match(/\p{L}+|\p{N}+/gu)!;
    const pattern = parts.reduce((joined, part, i) => {
      const bothDigits = /^\p{N}/u.test(part) && /^\p{N}/u.test(parts[i - 1]!);
      return `${joined}${JOINT}${bothDigits ? '{1,3}' : '{0,3}'}${part}`;
    });
    return `(^|[^[:alnum:]])${pattern}($|[^[:alnum:]])`;
  });
}

// One statement, so that every part sees the same version of every document.
// $1 query vector, $2 keyword query, $3 how many sources at most, $4 identifier patterns,
// $5 the only document to search, or null.
const SEARCH = `
WITH ready AS NOT MATERIALIZED (
  SELECT c.id, c.document_id, c.ordinal, c.embedding, c.tsv, c.text
  FROM chunks c JOIN documents d ON d.id = c.document_id
  WHERE d.status = 'ready' AND ($5::uuid IS NULL OR d.id = $5::uuid)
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
by_identifiers AS (
  -- Passages that contain every identifier of the question.
  SELECT id, row_number() OVER (
    ORDER BY ts_rank_cd(tsv, websearch_to_tsquery('english', $2)) DESC, embedding <=> $1::vector, id
  ) AS rank
  FROM ready
  WHERE jsonb_array_length($4::jsonb) > 0
    AND NOT EXISTS (SELECT 1 FROM jsonb_array_elements_text($4::jsonb) AS p(pattern) WHERE ready.text !~* p.pattern)
  ORDER BY rank LIMIT ${CANDIDATES}
),
fused AS (
  -- Equal scores: the match by words goes first.
  SELECT id, bool_or(rank = 1) AS first_in_a_list, row_number() OVER (
    ORDER BY sum(1.0 / (${RRF_K} + rank)) DESC, min(rank) FILTER (WHERE words) NULLS LAST, id
  ) AS rank
  FROM (
    SELECT id, rank, false AS words FROM by_vector
    UNION ALL
    SELECT id, rank, true FROM by_words
    UNION ALL
    SELECT id, rank, true FROM by_identifiers
  ) AS found
  GROUP BY id
),
best AS (
  -- The first of each search is kept whatever its score: a passage that only one search finds
  -- would otherwise lose to any passage that two find.
  SELECT id, rank FROM fused
  ORDER BY first_in_a_list DESC, rank LIMIT LEAST(${BEST}, $3::int)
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
  -- A passage among the best keeps its own rank, even when it is also another's neighbour.
  SELECT id, min(neighbour) AS neighbour, coalesce(min(rank) FILTER (WHERE neighbour = 0), min(rank)) AS best
  FROM wanted
  GROUP BY id
  ORDER BY 2, 3, id
  LIMIT $3::int
)
SELECT c.id AS "chunkId", c.document_id AS "documentId", d.version, d.name, d.kind, c.page, c.section,
  c.char_start AS "charStart", c.char_end AS "charEnd", c.blocks,
  -- 1 for the best: the rows come back in reading order.
  (row_number() OVER (ORDER BY chosen.neighbour, chosen.best, chosen.id))::int AS rank
FROM chosen
JOIN chunks c ON c.id = chosen.id
JOIN documents d ON d.id = c.document_id
ORDER BY d.created_at, d.id, c.ordinal`;

/** The user's passages for a question, from all documents or one, in reading order. At most opts.limit of them (12, at least 1). */
export async function search(
  db: Db,
  embedder: Embedder,
  userId: string,
  query: string,
  opts: { limit?: number; documentId?: string } = {},
): Promise<Source[]> {
  // Before the transaction: embedding is slow and the database may have a single connection.
  const vector = await embedder.embedQuery(query);
  // Row-level security limits every table here to this user's rows.
  const limit = Math.max(1, opts.limit ?? LIMIT);
  const found = await db.asUser(userId, (q) =>
    q.query<Source>(SEARCH, [
      JSON.stringify(vector),
      anyWord(query),
      limit,
      JSON.stringify(identifiers(query)),
      opts.documentId ?? null,
    ]),
  );
  return found.rows;
}
