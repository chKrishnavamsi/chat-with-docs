// From a question to an answer that is cited and approved, or to an honest "couldn't answer".
import type { Citation, Stage } from '@cwyd/shared';
import type { Config } from '../config.js';
import type { Db } from '../db/db.js';
import type { Embedder } from '../ingest/embedder.js';
import { NOT_IN_DOCUMENTS } from '../llm/prompts.js';
import { LlmError, type Draft, type HistoryPair, type Llm, type Verdict } from '../llm/types.js';
import { search, type Source } from '../retrieval/search.js';
import { citedPages } from './pages.js';
import { findUncited } from './uncited.js';

export type PipelineDeps = { db: Db; embedder: Embedder; llm: Llm; config: Pick<Config, 'answerTimeoutMs'> };

export type Outcome = {
  status: 'answered' | 'not_found' | 'unreliable';
  content: string;
  citations: Citation[];
  passages: Citation[];
  /** Every source given to a model or shown, so that deleting its document redacts this answer. */
  sources: Source[];
  notice: Notice | null;
};

/** A note naming files that were not searched. The ids let it be dropped if one is deleted. */
export type Notice = { text: string; documentIds: string[] };

export const NOT_FOUND_TEXT = "I couldn't find this in your documents.";
// The file is not named: a saved answer must not keep the name of a file that is deleted later.
export const NOT_IN_FILE_TEXT = "I couldn't find this in the file you chose.";
const UNRELIABLE_TEXT = "I couldn't answer this reliably.";
const MAX_PASSAGES = 3;
/** One draft and at most one revision. */
const ATTEMPTS = 2;

const TIMED_OUT = Symbol('timed out');
const CANCELLED = Symbol('cancelled');

const toCitation = (n: number, source: Source, quote: string): Citation => ({
  n,
  documentId: source.documentId,
  version: source.version,
  name: source.name,
  kind: source.kind,
  page: source.page,
  section: source.section,
  charStart: source.charStart,
  charEnd: source.charEnd,
  quote,
});

/** The draft's text with [n] after each cited segment, and the numbered citations. */
function answered(draft: Extract<Draft, { kind: 'answer' }>, sources: Source[], notice: Notice | null): Outcome {
  const numbers = new Map<string, number>();
  const citations: Citation[] = [];
  const content = draft.segments
    .map(({ text, citations: cited }) => {
      const marks = new Set<number>();
      for (const c of cited) {
        const key = `${c.sourceIndex}:${c.startBlock}:${c.endBlock}`;
        let n = numbers.get(key);
        if (n === undefined) {
          n = citations.length + 1;
          numbers.set(key, n);
          const source = sources[c.sourceIndex]!;
          citations.push(toCitation(n, source, source.blocks.slice(c.startBlock, c.endBlock).join('\n')));
        }
        marks.add(n);
      }
      if (!marks.size) return text;
      // The marks go before any trailing line break, next to the text they support.
      const end = text.trimEnd();
      return `${end}${[...marks].map((n) => ` [${n}]`).join('')}${text.slice(end.length)}`;
    })
    .join('')
    .trim();
  return { status: 'answered', content, citations, passages: [], sources, notice };
}

/** The closest passages, to read directly: those the last draft cited first, then the rest by rank. */
export function closestPassages(sources: Source[], draft: Draft | null): Citation[] {
  const cited = draft?.kind === 'answer' ? draft.segments.flatMap((s) => s.citations.map((c) => c.sourceIndex)) : [];
  const byRank = [...sources.keys()].sort((a, b) => sources[a]!.rank - sources[b]!.rank);
  const order = [...new Set([...cited, ...byRank])];
  return order.slice(0, MAX_PASSAGES).map((i, k) => toCitation(k + 1, sources[i]!, sources[i]!.blocks.join('\n')));
}

export function unreliable(reason: string, shown: Citation[], sources: Source[], notice: Notice | null): Outcome {
  const tail = shown.length ? ' These are the closest passages in your documents, to read directly.' : '';
  return { status: 'unreliable', content: `${UNRELIABLE_TEXT} ${reason}${tail}`, citations: [], passages: shown, sources, notice };
}

/** What is wrong with a draft before the approver is asked, or null. */
function precheck(draft: Extract<Draft, { kind: 'answer' }>): string | null {
  if (draft.segments.every((s) => s.citations.length === 0)) {
    return 'Your answer cites nothing. Cite the passages that support every statement.';
  }
  const uncited = findUncited(draft.segments);
  if (uncited) return `This statement has no citation: "${uncited}". Cite the passage that supports it, or remove it.`;
  return null;
}

/** Files the answer could not search, named for the user. With one file chosen, only that one counts. */
async function notSearched(db: Db, userId: string, documentId?: string): Promise<Notice | null> {
  const found = await db.asUser(userId, (q) =>
    q.query<{ id: string; name: string; status: string }>(
      `SELECT id, name, status FROM documents WHERE status <> 'ready' AND ($1::uuid IS NULL OR id = $1::uuid)
       ORDER BY created_at, id`,
      [documentId ?? null],
    ),
  );
  if (!found.rows.length) return null;
  const list = (status: string) => found.rows.filter((r) => r.status === status).map((r) => r.name);
  const parts = [];
  if (list('processing').length) parts.push(`still processing: ${list('processing').join(', ')}`);
  if (list('failed').length) parts.push(`could not be read: ${list('failed').join(', ')}`);
  return { text: `Not searched (${parts.join('; ')}).`, documentIds: found.rows.map((r) => r.id) };
}

export async function runPipeline(
  { db, embedder, llm, config }: PipelineDeps,
  input: { userId: string; question: string; history: HistoryPair[]; documentId?: string },
  opts: { signal?: AbortSignal; onStage?: (stage: Stage) => void } = {},
): Promise<Outcome> {
  const controller = new AbortController();
  const signal = controller.signal;
  const timer = setTimeout(() => controller.abort(TIMED_OUT), config.answerTimeoutMs);
  const cancel = () => controller.abort(CANCELLED);
  if (opts.signal?.aborted) cancel();
  opts.signal?.addEventListener('abort', cancel, { once: true });
  // Model calls get the signal, and are also raced against it in case one does not honour it.
  const aborted = new Promise<never>((_resolve, reject) =>
    signal.addEventListener('abort', () => reject(signal.reason), { once: true }),
  );
  aborted.catch(() => {});
  const guard = <T>(work: Promise<T>): Promise<T> => Promise.race([work, aborted]);
  const stage = (s: Stage) => {
    if (!signal.aborted) opts.onStage?.(s);
  };

  let notice: Notice | null = null;
  let sources: Source[] = [];
  let lastDraft: Draft | null = null;
  try {
    notice = await guard(notSearched(db, input.userId, input.documentId));
    const notFoundText = input.documentId ? NOT_IN_FILE_TEXT : NOT_FOUND_TEXT;
    // Only a follow-up needs rewriting; the drafter then sees the standalone question.
    const question = input.history.length
      ? await guard(llm.rewrite(input.history, input.question, signal))
      : input.question;
    stage('searching');
    sources = await guard(search(db, embedder, input.userId, question, { documentId: input.documentId }));
    if (!sources.length) return { status: 'not_found', content: notFoundText, citations: [], passages: [], sources, notice };

    let feedback: string | null = null;
    for (let attempt = 0; attempt < ATTEMPTS; attempt++) {
      stage(attempt === 0 ? 'drafting' : 'revising');
      const draft: Draft = await guard(llm.draft(question, sources, feedback, signal));
      if (draft.kind === 'not_found') {
        // An answer was drafted and rejected, so "not found" would be untrue: it is unreliable.
        if (lastDraft) break;
        return { status: 'not_found', content: notFoundText, citations: [], passages: [], sources, notice };
      }
      if (draft.kind === 'refused') {
        feedback =
          'You declined to answer. If the documents answer the question, answer it from them with citations; ' +
          `otherwise reply with exactly ${NOT_IN_DOCUMENTS}.`;
        continue;
      }
      lastDraft = draft;
      const problem = precheck(draft);
      if (problem) {
        feedback = problem;
        continue;
      }
      stage('checking');
      const pagePdfs = await guard(citedPages(db, input.userId, draft, sources));
      const verdict: Verdict = await guard(llm.approve({ question, originalQuestion: input.question, draft, sources, pagePdfs }, signal));
      if (verdict.approved) return answered(draft, sources, notice);
      feedback = verdict.reasons.trim() || 'The reviewer rejected the answer without saying why.';
    }
    return unreliable('The answer could not be checked well enough to show it.', closestPassages(sources, lastDraft), sources, notice);
  } catch (error) {
    let reason: string;
    if (signal.reason === TIMED_OUT) {
      reason = `It took too long (the limit is ${Math.ceil(config.answerTimeoutMs / 1000)} seconds).`;
    } else if (signal.reason === CANCELLED) {
      reason = 'The question was cancelled before the answer was ready.';
    } else if (error instanceof LlmError) {
      reason = error.message;
    } else {
      reason = 'Something went wrong while answering.';
    }
    // Names and codes only: an error message can quote a request.
    const e = error as { name?: string; code?: unknown };
    if (!signal.aborted) console.error(`answer failed: ${e?.name ?? typeof error} ${typeof e?.code === 'string' ? e.code : ''}`);
    return unreliable(reason, closestPassages(sources, lastDraft), sources, notice);
  } finally {
    clearTimeout(timer);
    opts.signal?.removeEventListener('abort', cancel);
    if (!signal.aborted) controller.abort(CANCELLED);
  }
}
