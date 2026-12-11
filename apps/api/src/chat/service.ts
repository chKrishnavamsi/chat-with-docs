import type { Citation, ConversationDto, MessageDto, Stage } from '@cwyd/shared';
import { runPipeline, unreliable, type Outcome, type PipelineDeps } from '../answer/pipeline.js';
import { HttpError } from '../auth/middleware.js';
import type { Config } from '../config.js';
import type { Db, Queryable } from '../db/db.js';
import type { HistoryPair } from '../llm/types.js';

export type ChatDeps = PipelineDeps & { config: Pick<Config, 'answerTimeoutMs' | 'maxQuestionsPerUserDay' | 'maxQuestionsGlobalDay'> };

/** Follow-ups are rewritten with at most this many earlier questions and answers. */
const HISTORY_PAIRS = 4;
const TITLE_LENGTH = 80;
/** Days are counted in UTC, whatever the server's time zone. */
const TODAY = `(now() AT TIME ZONE 'utc')::date`;

const notFound = () => new HttpError(404, 'not_found', 'Conversation not found.');

// An answer is superseded when a document it used has a newer version now. A deleted document has
// already redacted it.
const SUPERSEDED = `(m.role = 'assistant' AND m.status <> 'redacted' AND EXISTS (
  SELECT 1 FROM jsonb_to_recordset(m.sources) AS s("documentId" uuid, version int)
  JOIN documents d ON d.id = s."documentId"
  WHERE d.version > s.version))`;

const MESSAGE_COLUMNS = `m.id, m.role, m.status, m.content, m.citations, m.passages, m.notice, m.created_at,
  ${SUPERSEDED} AS superseded`;

type MessageRow = {
  id: string;
  role: MessageDto['role'];
  status: MessageDto['status'];
  content: string;
  citations: Citation[];
  passages: Citation[];
  notice: string | null;
  created_at: Date | string;
  superseded: boolean;
};

const toMessage = (row: MessageRow): MessageDto => ({
  id: row.id,
  role: row.role,
  status: row.status,
  content: row.content,
  citations: row.citations,
  passages: row.passages,
  notice: row.notice,
  superseded: row.superseded,
  createdAt: new Date(row.created_at).toISOString(),
});

const toConversation = (row: { id: string; title: string; created_at: Date | string }): ConversationDto => ({
  id: row.id,
  title: row.title,
  createdAt: new Date(row.created_at).toISOString(),
});

export async function listConversations(db: Db, userId: string): Promise<ConversationDto[]> {
  const found = await db.asUser(userId, (q) =>
    q.query('SELECT id, title, created_at FROM conversations ORDER BY created_at DESC, id'),
  );
  return found.rows.map(toConversation);
}

export async function createConversation(db: Db, userId: string): Promise<ConversationDto> {
  const created = await db.asUser(userId, (q) =>
    q.query('INSERT INTO conversations (user_id) VALUES ($1) RETURNING id, title, created_at', [userId]),
  );
  return toConversation(created.rows[0]);
}

/** Its messages go with it (foreign key cascade). */
export async function deleteConversation(db: Db, userId: string, conversationId: string): Promise<void> {
  const deleted = await db.asUser(userId, (q) =>
    q.query('DELETE FROM conversations WHERE id = $1 RETURNING id', [conversationId]),
  );
  if (!deleted.rows.length) throw notFound();
}

async function assertConversation(q: Queryable, conversationId: string): Promise<void> {
  const found = await q.query('SELECT 1 FROM conversations WHERE id = $1', [conversationId]);
  if (!found.rows.length) throw notFound();
}

async function assertDocument(q: Queryable, documentId: string): Promise<void> {
  const found = await q.query<{ status: string }>('SELECT status FROM documents WHERE id = $1', [documentId]);
  if (!found.rows.length) throw new HttpError(404, 'not_found', 'That file was not found. Choose another.');
  if (found.rows[0]!.status !== 'ready') {
    throw new HttpError(409, 'document_not_ready', 'That file is not ready to be searched. Choose another or wait.');
  }
}

export function listMessages(db: Db, userId: string, conversationId: string): Promise<MessageDto[]> {
  return db.asUser(userId, async (q) => {
    await assertConversation(q, conversationId);
    const found = await q.query<MessageRow>(
      `SELECT ${MESSAGE_COLUMNS} FROM messages m WHERE m.conversation_id = $1 ORDER BY m.seq`,
      [conversationId],
    );
    return found.rows.map(toMessage);
  });
}

/**
 * Counts a question against the global and the user's daily caps, or refuses it with 429. Both in
 * one transaction, so a refused question counts nowhere and concurrent questions cannot overshoot.
 */
export async function reserveQuestion(db: Db, config: ChatDeps['config'], userId: string): Promise<void> {
  await db.asSystem(async (q) => {
    const global = await q.query(
      `INSERT INTO usage_global (day, questions) VALUES (${TODAY}, 1)
       ON CONFLICT (day) DO UPDATE SET questions = usage_global.questions + 1
       WHERE usage_global.questions < $1 RETURNING questions`,
      [config.maxQuestionsGlobalDay],
    );
    if (!global.rows.length) {
      throw new HttpError(429, 'daily_limit', 'This service has answered all the questions it can today. Please try again tomorrow.');
    }
    const own = await q.query(
      `INSERT INTO usage_daily (user_id, day, questions) VALUES ($1, ${TODAY}, 1)
       ON CONFLICT (user_id, day) DO UPDATE SET questions = usage_daily.questions + 1
       WHERE usage_daily.questions < $2 RETURNING questions`,
      [userId, config.maxQuestionsPerUserDay],
    );
    if (!own.rows.length) {
      throw new HttpError(
        429,
        'daily_limit',
        `You can ask ${config.maxQuestionsPerUserDay} questions a day. Please try again tomorrow.`,
      );
    }
  });
}

/** Earlier questions and answers, without redacted or superseded answers, oldest first. */
async function history(q: Queryable, conversationId: string): Promise<HistoryPair[]> {
  const found = await q.query<{ role: string; status: string | null; content: string; superseded: boolean }>(
    `SELECT m.role, m.status, m.content, ${SUPERSEDED} AS superseded
     FROM messages m WHERE m.conversation_id = $1 ORDER BY m.seq`,
    [conversationId],
  );
  const pairs: HistoryPair[] = [];
  const rows = found.rows;
  for (let i = 0; i + 1 < rows.length; i++) {
    const [asked, answer] = [rows[i]!, rows[i + 1]!];
    if (asked.role !== 'user' || answer.role !== 'assistant') continue;
    if (answer.status === 'redacted' || answer.superseded) continue;
    pairs.push({ question: asked.content, answer: answer.content });
  }
  return pairs.slice(-HISTORY_PAIRS);
}

/**
 * Everything before any model call: the conversation and any chosen file exist, the question is within
 * the caps, and it is saved. Returns the history for the rewrite.
 */
export async function prepareQuestion(
  deps: Pick<ChatDeps, 'db' | 'config'>,
  userId: string,
  conversationId: string,
  question: string,
  documentId?: string,
): Promise<HistoryPair[]> {
  const { db, config } = deps;
  // First, so that another user's conversation or file id costs nothing.
  await db.asUser(userId, async (q) => {
    await assertConversation(q, conversationId);
    if (documentId) await assertDocument(q, documentId);
  });
  await reserveQuestion(db, config, userId);
  return db.asUser(userId, async (q) => {
    await assertConversation(q, conversationId);
    const earlier = await history(q, conversationId);
    await q.query(
      `INSERT INTO messages (conversation_id, user_id, role, content) VALUES ($1, $2, 'user', $3)`,
      [conversationId, userId, question],
    );
    await q.query(`UPDATE conversations SET title = $2 WHERE id = $1 AND title = ''`, [
      conversationId,
      [...question.replace(/\s+/g, ' ')].slice(0, TITLE_LENGTH).join(''),
    ]);
    return earlier;
  });
}

/** The one file a question was limited to, at the version that was ready when answering began. */
type Scope = { documentId: string; version: number };

/** Version 0, which no document has, when the file is no longer ready: it was not searched. */
async function readScope(db: Db, userId: string, documentId: string): Promise<Scope> {
  const found = await db.asUser(userId, (q) =>
    q.query<{ version: number }>(`SELECT version FROM documents WHERE id = $1 AND status = 'ready'`, [documentId]),
  );
  return { documentId, version: found.rows[0]?.version ?? 0 };
}

/**
 * Saves an answer. In the same transaction every document it used must still exist at the same
 * version, locked so that a delete waits for this to commit and then redacts it. Otherwise nothing
 * taken from them is saved. The same holds for a chosen file even when nothing was taken from it, so
 * that "not found" is never said about a file that changed. A notice is saved only while every file it names still exists.
 */
export function saveAnswer(
  db: Db,
  userId: string,
  conversationId: string,
  outcome: Outcome,
  scope?: Scope,
): Promise<MessageDto> {
  const needed = new Map(outcome.sources.map((s) => [s.documentId, s.version]));
  if (scope) needed.set(scope.documentId, scope.version);
  return db.asUser(userId, async (q) => {
    const named = outcome.notice?.documentIds ?? [];
    const wanted = [...new Set([...needed.keys(), ...named])];
    const found = wanted.length
      ? await q.query<{ id: string; version: number }>(
          `SELECT id, version FROM documents
           WHERE id IN (SELECT value::uuid FROM jsonb_array_elements_text($1::jsonb)) FOR SHARE`,
          [JSON.stringify(wanted)],
        )
      : { rows: [] };
    const current = new Map(found.rows.map((r) => [r.id, r.version]));
    const notice = named.every((id) => current.has(id)) ? outcome.notice : null;
    let saved = outcome;
    if ([...needed].some(([id, version]) => current.get(id) !== version)) {
      saved = unreliable('A document it used was changed or deleted while it was being prepared. Please ask again.', [], [], notice);
    }
    const sources = [...new Map(saved.sources.map((s) => [s.documentId, { documentId: s.documentId, version: s.version }])).values()];
    const inserted = await q.query<{ id: string }>(
      `INSERT INTO messages (conversation_id, user_id, role, status, content, citations, passages, sources, notice)
       VALUES ($1, $2, 'assistant', $3, $4, $5::jsonb, $6::jsonb, $7::jsonb, $8) RETURNING id`,
      [
        conversationId,
        userId,
        saved.status,
        saved.content,
        JSON.stringify(saved.citations),
        JSON.stringify(saved.passages),
        JSON.stringify(sources),
        notice?.text ?? null,
      ],
    );
    const row = await q.query<MessageRow>(`SELECT ${MESSAGE_COLUMNS} FROM messages m WHERE m.id = $1`, [inserted.rows[0]!.id]);
    return toMessage(row.rows[0]!);
  });
}

export type AskOptions = { signal?: AbortSignal; onStage?: (stage: Stage) => void; documentId?: string };

/** Answers a question that prepareQuestion has accepted, and saves the answer. */
export async function answerQuestion(
  deps: ChatDeps,
  userId: string,
  conversationId: string,
  question: string,
  earlier: HistoryPair[],
  opts: AskOptions = {},
): Promise<MessageDto> {
  // No transaction is open here: model calls take seconds and the database may have one connection.
  const scope = opts.documentId ? await readScope(deps.db, userId, opts.documentId) : undefined;
  const outcome = await runPipeline(deps, { userId, question, history: earlier, documentId: opts.documentId }, opts);
  return saveAnswer(deps.db, userId, conversationId, outcome, scope);
}

export async function ask(
  deps: ChatDeps,
  userId: string,
  conversationId: string,
  question: string,
  opts: AskOptions = {},
): Promise<MessageDto> {
  const earlier = await prepareQuestion(deps, userId, conversationId, question, opts.documentId);
  return answerQuestion(deps, userId, conversationId, question, earlier, opts);
}
