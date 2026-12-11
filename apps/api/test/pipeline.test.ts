import { randomBytes } from 'node:crypto';
import type { Stage } from '@cwyd/shared';
import { PDFDocument, PDFName } from 'pdf-lib';
import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'vitest';
import { citedPages, cutPages } from '../src/answer/pages.js';
import { closestPassages } from '../src/answer/pipeline.js';
import { ask, createConversation, listMessages } from '../src/chat/service.js';
import { loadConfig, type Config } from '../src/config.js';
import { createDb, type Db } from '../src/db/db.js';
import { deleteDocument, newVersion } from '../src/documents/service.js';
import { LlmError, type Draft } from '../src/llm/types.js';
import type { Source } from '../src/retrieval/search.js';
import { fakeEmbedder, fakeLlm, untilAborted } from './fakes.js';
import { pdf } from './fixtures.js';

let db: Db;
let alice: string;
let bob: string;
let conversation: string;
const embedder = fakeEmbedder();
const baseConfig = loadConfig({});

beforeAll(async () => {
  db = await createDb({});
}, 60_000);
afterAll(async () => {
  await db.close();
});
beforeEach(async () => {
  await db.asSystem((q) => q.query('delete from users'));
  await db.asSystem((q) => q.query('delete from usage_global'));
  [alice, bob] = [await user('alice@example.test'), await user('bob@example.test')];
  conversation = (await createConversation(db, alice)).id;
});

const user = (email: string) =>
  db.asSystem(async (q) => {
    const r = await q.query<{ id: string }>(`INSERT INTO users (email, password_hash) VALUES ($1, 'x') RETURNING id`, [
      email,
    ]);
    return r.rows[0]!.id;
  });

type Chunk = { blocks: string[]; page?: number | null };
async function addDocument(
  userId: string,
  name: string,
  chunks: Chunk[],
  opts: { kind?: string; status?: string; file?: Uint8Array } = {},
): Promise<string> {
  const vectors = await embedder.embed(chunks.map((c) => c.blocks.join('\n')));
  return db.asUser(userId, async (q) => {
    const doc = await q.query<{ id: string }>(
      `INSERT INTO documents (user_id, name, kind, file, size, status, pages) VALUES ($1, $2, $3, $4, 0, $5, 3)
       RETURNING id`,
      [userId, name, opts.kind ?? 'txt', opts.file ?? new Uint8Array(), opts.status ?? 'ready'],
    );
    const id = doc.rows[0]!.id;
    for (const [i, c] of chunks.entries()) {
      const text = c.blocks.join('\n');
      await q.query(
        `INSERT INTO chunks (document_id, user_id, ordinal, page, section, char_start, char_end, blocks, text, embedding)
         VALUES ($1, $2, $3, $4, NULL, $5, $6, $7::jsonb, $8, $9::vector)`,
        [id, userId, i, c.page ?? null, i * 1000, i * 1000 + text.length, JSON.stringify(c.blocks), text, JSON.stringify(vectors[i])],
      );
    }
    return id;
  });
}

const REFUND = 'Refunds are accepted within 30 days of delivery.';
const SHIPPING = 'Shipping is free for orders over 50 euros.';
const refundPolicy = () => addDocument(alice, 'policy.txt', [{ blocks: [REFUND, SHIPPING] }]);

const answer = (...segments: [string, number?][]): Draft => ({
  kind: 'answer',
  segments: segments.map(([text, block]) => ({
    text,
    citations: block === undefined ? [] : [{ sourceIndex: 0, startBlock: block, endBlock: block + 1, quote: 'ignored' }],
  })),
});
const approved = { approved: true, reasons: '' };
const rejected = (reasons: string) => ({ approved: false, reasons });

function run(llm: ReturnType<typeof fakeLlm>['llm'], question: string, opts: { config?: Partial<Config>; signal?: AbortSignal } = {}) {
  const stages: Stage[] = [];
  const config = { ...baseConfig, ...opts.config };
  const result = ask({ db, embedder, llm, config }, alice, conversation, question, {
    signal: opts.signal,
    onStage: (stage) => stages.push(stage),
  });
  return { result, stages };
}

/** Everything stored for assistant messages, as one string. */
const stored = () =>
  db.asSystem(async (q) => {
    const r = await q.query(`SELECT content, citations, passages FROM messages WHERE role = 'assistant'`);
    return JSON.stringify(r.rows);
  });

describe('answers', () => {
  test('an approved answer has numbered citations with page and quote', async () => {
    const file = await pdf([[{ x: 50, y: 50, text: 'one' }], [{ x: 50, y: 50, text: 'two' }], [{ x: 50, y: 50, text: 'three' }]]);
    const id = await addDocument(alice, 'policy.pdf', [{ blocks: [REFUND, SHIPPING], page: 3 }], { kind: 'pdf', file });
    const { llm, calls } = fakeLlm({ drafts: [answer(['Refunds are accepted within 30 days.', 0], [' Shipping is free over 50 euros.', 1])], verdicts: [approved] });
    const { result, stages } = run(llm, 'How long do I have for a refund?');
    const message = await result;

    expect(message.status).toBe('answered');
    expect(message.content).toBe('Refunds are accepted within 30 days. [1] Shipping is free over 50 euros. [2]');
    expect(message.citations).toEqual([
      { n: 1, documentId: id, version: 1, name: 'policy.pdf', kind: 'pdf', page: 3, section: null, charStart: 0, charEnd: REFUND.length + 1 + SHIPPING.length, quote: REFUND },
      { n: 2, documentId: id, version: 1, name: 'policy.pdf', kind: 'pdf', page: 3, section: null, charStart: 0, charEnd: REFUND.length + 1 + SHIPPING.length, quote: SHIPPING },
    ]);
    expect(message.passages).toEqual([]);
    expect(stages).toEqual(['searching', 'drafting', 'checking']);
    expect(calls.rewrite).toEqual([]);

    // The approver gets every source and only the cited PDF page.
    expect(calls.approve[0]!.sources).toHaveLength(1);
    const pages = calls.approve[0]!.pagePdfs;
    expect(pages).toMatchObject([{ name: 'policy.pdf', pages: [3] }]);
    expect((await PDFDocument.load(pages[0]!.data)).getPageCount()).toBe(1);

    const saved = await listMessages(db, alice, conversation);
    expect(saved.map((m) => [m.role, m.status])).toEqual([
      ['user', null],
      ['assistant', 'answered'],
    ]);
    expect(saved[1]).toEqual(message);
  });

  test('the same block cited twice gets one number', async () => {
    await refundPolicy();
    const { llm } = fakeLlm({ drafts: [answer(['Refunds take 30 days.', 0], [' Again, 30 days.', 0])], verdicts: [approved] });
    const message = await run(llm, 'refund').result;
    expect(message.content).toBe('Refunds take 30 days. [1] Again, 30 days. [1]');
    expect(message.citations).toHaveLength(1);
  });

  test('a rejected draft is revised with the reasons, and the revision is returned', async () => {
    await refundPolicy();
    const { llm, calls } = fakeLlm({
      drafts: [answer(['Refunds within 60 days.', 0]), answer(['Refunds within 30 days.', 0])],
      verdicts: [rejected('The figure 60 is wrong; the source says 30.'), approved],
    });
    const { result, stages } = run(llm, 'refund window');
    const message = await result;
    expect(message.status).toBe('answered');
    expect(message.content).toContain('30 days');
    expect(message.content).not.toContain('60');
    expect(calls.draft.map((c) => c.feedback)).toEqual([null, expect.stringContaining('The figure 60 is wrong')]);
    expect(stages).toEqual(['searching', 'drafting', 'checking', 'revising', 'checking']);
  });

  test('two rejections: unreliable, with passages, and the rejected text is never shown or stored', async () => {
    await refundPolicy();
    const { llm } = fakeLlm({
      drafts: [answer(['WRONG-ONE refunds within 60 days.', 0]), answer(['WRONG-TWO refunds within 90 days.', 0])],
      verdicts: [rejected('wrong'), rejected('still wrong')],
    });
    const message = await run(llm, 'refund window').result;
    expect(message.status).toBe('unreliable');
    expect(message.citations).toEqual([]);
    expect(message.passages.length).toBeGreaterThan(0);
    expect(message.passages.length).toBeLessThanOrEqual(3);
    expect(message.passages[0]).toMatchObject({ n: 1, name: 'policy.txt', quote: `${REFUND}\n${SHIPPING}` });
    expect(JSON.stringify(message)).not.toMatch(/WRONG-/);
    expect(await stored()).not.toMatch(/WRONG-/);
  });

  test('an uncited figure is revised before the approver sees it', async () => {
    await refundPolicy();
    const { llm, calls } = fakeLlm({
      drafts: [answer(['Refunds are accepted.', 0], [' They cost 40 dollars.']), answer(['Refunds within 30 days.', 0])],
      verdicts: [approved],
    });
    const message = await run(llm, 'refund').result;
    expect(message.status).toBe('answered');
    expect(calls.approve).toHaveLength(1);
    expect(calls.approve[0]!.draft).toEqual(answer(['Refunds within 30 days.', 0]));
    expect(calls.draft[1]!.feedback).toContain('They cost 40 dollars.');
  });

  test('a draft that cites nothing is revised', async () => {
    await refundPolicy();
    const { llm, calls } = fakeLlm({ drafts: [answer(['Yes.']), answer(['Yes, within 30 days.', 0])], verdicts: [approved] });
    expect((await run(llm, 'refund').result).status).toBe('answered');
    expect(calls.draft[1]!.feedback).toMatch(/cite/i);
  });

  test('the approver receives every retrieved source, not only cited ones', async () => {
    await refundPolicy();
    await addDocument(alice, 'other.txt', [{ blocks: ['Refunds for gift cards are not possible.'] }]);
    const { llm, calls } = fakeLlm({ drafts: [answer(['Within 30 days.', 0])], verdicts: [approved] });
    await run(llm, 'refunds').result;
    expect(calls.approve[0]!.sources.map((s) => s.name).sort()).toEqual(['other.txt', 'policy.txt']);
    expect(calls.approve[0]!.pagePdfs).toEqual([]);
  });
});

describe('when there is no answer', () => {
  test('the drafter finds nothing: not_found, no approver', async () => {
    await refundPolicy();
    const { llm, calls } = fakeLlm({ drafts: [{ kind: 'not_found' }] });
    const message = await run(llm, 'refund').result;
    expect(message.status).toBe('not_found');
    expect(message.content).toMatch(/couldn't find/i);
    expect(calls.approve).toEqual([]);
  });

  test('nothing retrieved: not_found with no model call', async () => {
    const { llm, calls } = fakeLlm({});
    const message = await run(llm, 'refund').result;
    expect(message.status).toBe('not_found');
    expect(calls.draft).toEqual([]);
  });

  test.each([
    ['by the approver', answer(['WRONG-ONE refunds within 60 days.', 0]), [rejected('wrong')]],
    ['for citing nothing', answer(['WRONG-ONE refunds within 60 days.']), []],
  ])('an answer rejected %s, then not found: unreliable, not "not found"', async (_name, first, verdicts) => {
    await refundPolicy();
    const { llm } = fakeLlm({ drafts: [first, { kind: 'not_found' }], verdicts });
    const message = await run(llm, 'refund window').result;
    expect(message.status).toBe('unreliable');
    expect(message.content).not.toMatch(/couldn't find/i);
    expect(message.passages.length).toBeGreaterThan(0);
    expect(await stored()).not.toMatch(/WRONG-/);
  });

  test('a refusal, then not found: not_found', async () => {
    await refundPolicy();
    const { llm } = fakeLlm({ drafts: [{ kind: 'refused' }, { kind: 'not_found' }] });
    expect((await run(llm, 'refund').result).status).toBe('not_found');
  });

  test('two refusals: unreliable', async () => {
    await refundPolicy();
    const { llm, calls } = fakeLlm({ drafts: [{ kind: 'refused' }, { kind: 'refused' }] });
    const message = await run(llm, 'refund').result;
    expect(message.status).toBe('unreliable');
    expect(calls.draft).toHaveLength(2);
    expect(calls.approve).toEqual([]);
  });

  test('a thrown error: unreliable with passages and a plain reason', async () => {
    await refundPolicy();
    const { llm } = fakeLlm({ drafts: [new Error('socket hang up at 10.0.0.1')] });
    const message = await run(llm, 'refund').result;
    expect(message.status).toBe('unreliable');
    expect(message.content).toMatch(/couldn't answer this reliably/i);
    expect(message.content).not.toContain('10.0.0.1');
    expect(message.passages).toHaveLength(1);
  });

  test('an approver error: unreliable', async () => {
    await refundPolicy();
    const { llm } = fakeLlm({ drafts: [answer(['Within 30 days.', 0])], verdicts: [new Error('boom')] });
    expect((await run(llm, 'refund').result).status).toBe('unreliable');
  });

  test('a missing key says so', async () => {
    await refundPolicy();
    const { llm } = fakeLlm({ drafts: [new LlmError('missing_key', 'No Anthropic API key is set.')] });
    const message = await run(llm, 'refund').result;
    expect(message.status).toBe('unreliable');
    expect(message.content).toContain('No Anthropic API key is set.');
  });

  test('a timeout: unreliable, even when the model call ignores the signal', async () => {
    await refundPolicy();
    const { llm } = fakeLlm({ drafts: [() => new Promise<Draft>(() => {})] });
    const started = Date.now();
    const message = await run(llm, 'refund', { config: { answerTimeoutMs: 100 } }).result;
    expect(Date.now() - started).toBeLessThan(5000);
    expect(message.status).toBe('unreliable');
    expect(message.content).toMatch(/too long/i);
  });

  test('the model call receives a signal that aborts on timeout', async () => {
    await refundPolicy();
    let aborted = false;
    const { llm } = fakeLlm({
      drafts: [
        (_q, _s, _f, signal) => {
          signal.addEventListener('abort', () => (aborted = true));
          return untilAborted(signal);
        },
      ],
    });
    await run(llm, 'refund', { config: { answerTimeoutMs: 100 } }).result;
    expect(aborted).toBe(true);
  });

  test('a cancelled request stops the model calls', async () => {
    await refundPolicy();
    const controller = new AbortController();
    const { llm } = fakeLlm({
      drafts: [
        (_q, _s, _f, signal) => {
          setTimeout(() => controller.abort(), 10);
          return untilAborted(signal);
        },
      ],
    });
    const message = await run(llm, 'refund', { signal: controller.signal }).result;
    expect(message.status).toBe('unreliable');
  });
});

describe('documents that change while answering', () => {
  test('deleted mid-answer: nothing taken from it is saved', async () => {
    const id = await refundPolicy();
    const { llm } = fakeLlm({
      drafts: [answer(['LEAK refunds within 30 days.', 0])],
      verdicts: [
        async () => {
          await deleteDocument(db, alice, id);
          return approved;
        },
      ],
    });
    const message = await run(llm, 'refund').result;
    expect(message.status).toBe('unreliable');
    expect(message.passages).toEqual([]);
    expect(message.citations).toEqual([]);
    expect(JSON.stringify(message)).not.toContain('LEAK');
    expect(JSON.stringify(message)).not.toContain(REFUND);
    expect(await stored()).not.toContain('LEAK');
    expect(await stored()).not.toContain(REFUND);
  });

  test('replaced mid-answer: nothing taken from the old version is saved', async () => {
    const id = await refundPolicy();
    const { llm } = fakeLlm({
      drafts: [answer(['LEAK refunds within 30 days.', 0])],
      verdicts: [
        async () => {
          await newVersion(db, alice, id, { name: 'policy.txt', bytes: Buffer.from('new text') });
          return approved;
        },
      ],
    });
    const message = await run(llm, 'refund').result;
    expect(message.status).toBe('unreliable');
    expect(message.passages).toEqual([]);
    expect(await stored()).not.toContain('LEAK');
  });

  test('a file still processing or failed is named in the notice', async () => {
    await refundPolicy();
    await addDocument(alice, 'pricing-v2.pdf', [], { status: 'processing' });
    await addDocument(alice, 'scan.pdf', [], { status: 'failed' });
    await addDocument(bob, 'bobs-secret.pdf', [], { status: 'processing' });
    const { llm } = fakeLlm({ drafts: [answer(['Within 30 days.', 0])], verdicts: [approved] });
    const message = await run(llm, 'refund').result;
    expect(message.notice).toContain('pricing-v2.pdf');
    expect(message.notice).toContain('scan.pdf');
    expect(message.notice).not.toContain('bobs-secret');
    expect((await listMessages(db, alice, conversation))[1]!.notice).toBe(message.notice);
  });

  test('a file named in the notice and deleted mid-answer is not named in the saved answer', async () => {
    await refundPolicy();
    const pending = await addDocument(alice, 'pricing-v2.pdf', [], { status: 'processing' });
    const { llm } = fakeLlm({
      drafts: [answer(['Within 30 days.', 0])],
      verdicts: [
        async () => {
          await deleteDocument(db, alice, pending);
          return approved;
        },
      ],
    });
    const message = await run(llm, 'refund').result;
    expect(message.status).toBe('answered');
    expect(message.notice).toBeNull();
    expect((await listMessages(db, alice, conversation))[1]!.notice).toBeNull();
  });

  test('a used file deleted mid-answer does not take a notice about it into the failure', async () => {
    const id = await refundPolicy();
    await addDocument(alice, 'scan.pdf', [], { status: 'failed' });
    const { llm } = fakeLlm({
      drafts: [answer(['Within 30 days.', 0])],
      verdicts: [
        async () => {
          await deleteDocument(db, alice, id);
          return approved;
        },
      ],
    });
    const message = await run(llm, 'refund').result;
    expect(message.status).toBe('unreliable');
    expect(message.notice).toContain('scan.pdf');
  });

  test('no notice when every file is ready', async () => {
    await refundPolicy();
    const { llm } = fakeLlm({ drafts: [answer(['Within 30 days.', 0])], verdicts: [approved] });
    expect((await run(llm, 'refund').result).notice).toBeNull();
  });

  test('an answer from a replaced version reads as superseded', async () => {
    const id = await refundPolicy();
    const { llm } = fakeLlm({ drafts: [answer(['Within 30 days.', 0])], verdicts: [approved] });
    await run(llm, 'refund').result;
    expect((await listMessages(db, alice, conversation))[1]!.superseded).toBe(false);
    await newVersion(db, alice, id, { name: 'policy.txt', bytes: Buffer.from('new text') });
    const after = await listMessages(db, alice, conversation);
    expect(after.map((m) => m.superseded)).toEqual([false, true]);
  });
});

describe('follow-up questions', () => {
  async function pair(question: string, answerText: string, status: string, sources: { documentId: string; version: number }[]) {
    await db.asUser(alice, async (q) => {
      await q.query(
        `INSERT INTO messages (conversation_id, user_id, role, content, created_at) VALUES ($1, $2, 'user', $3, clock_timestamp())`,
        [conversation, alice, question],
      );
      await q.query(
        `INSERT INTO messages (conversation_id, user_id, role, status, content, sources, created_at)
         VALUES ($1, $2, 'assistant', $3, $4, $5::jsonb, clock_timestamp())`,
        [conversation, alice, status, answerText, JSON.stringify(sources)],
      );
    });
  }

  test('no history: no rewrite', async () => {
    await refundPolicy();
    const { llm, calls } = fakeLlm({ drafts: [{ kind: 'not_found' }] });
    await run(llm, 'refund').result;
    expect(calls.rewrite).toEqual([]);
    expect(calls.draft[0]!.question).toBe('refund');
  });

  test('history passed to rewrite excludes redacted and superseded answers, last 4 pairs', async () => {
    const id = await refundPolicy();
    const old = await addDocument(alice, 'old.txt', [{ blocks: ['old'] }]);
    await pair('q-superseded', 'a-superseded', 'answered', [{ documentId: old, version: 1 }]);
    await pair('q-redacted', '', 'redacted', []);
    for (let i = 1; i <= 5; i++) await pair(`q${i}`, `a${i}`, 'answered', [{ documentId: id, version: 1 }]);
    await newVersion(db, alice, old, { name: 'old.txt', bytes: Buffer.from('newer') });

    const { llm, calls } = fakeLlm({ rewrite: 'standalone refund question', drafts: [{ kind: 'not_found' }] });
    await run(llm, 'and for shipping?').result;
    expect(calls.rewrite).toEqual([
      {
        question: 'and for shipping?',
        history: [2, 3, 4, 5].map((i) => ({ question: `q${i}`, answer: `a${i}` })),
      },
    ]);
    // The drafter sees only the standalone question.
    expect(calls.draft[0]!.question).toBe('standalone refund question');
  });
});

describe('cutPages', () => {
  test('keeps only the asked pages, in order', async () => {
    const file = await pdf([[{ x: 50, y: 50, text: 'p1' }], [{ x: 50, y: 50, text: 'p2' }], [{ x: 50, y: 50, text: 'p3' }]]);
    const cut = await cutPages(file, [3, 1, 9]);
    expect((await PDFDocument.load(cut)).getPageCount()).toBe(2);
  });
});

describe('cited pages', () => {
  /** A one-page PDF of about the given size: random bytes in an extra content stream. */
  async function heavy(bytes: number): Promise<Uint8Array> {
    const doc = await PDFDocument.create();
    const page = doc.addPage([600, 800]);
    // A PDF comment, so the page stays valid.
    const filler = '%' + randomBytes(bytes / 2).toString('hex');
    page.node.set(PDFName.of('Contents'), doc.context.register(doc.context.stream(filler)));
    return doc.save();
  }

  test('a file that would take the pages past 10 MB is skipped, not an error', async () => {
    const src = (documentId: string, name: string): Source => ({
      chunkId: name,
      documentId,
      version: 1,
      name,
      kind: 'pdf',
      page: 1,
      section: null,
      charStart: 0,
      charEnd: 1,
      blocks: [name],
      rank: 1,
    });
    const add = async (name: string, size: number) =>
      src(await addDocument(alice, name, [], { kind: 'pdf', file: await heavy(size) }), name);
    const sources = [await add('a.pdf', 6_000_000), await add('b.pdf', 6_000_000), await add('c.pdf', 1_000)];
    const draft: Draft = {
      kind: 'answer',
      segments: [{ text: 'x', citations: sources.map((_, i) => ({ sourceIndex: i, startBlock: 0, endBlock: 1, quote: 'x' })) }],
    };
    const out = await citedPages(db, alice, draft, sources);
    expect(out.map((p) => p.name).sort()).toEqual(['a.pdf', 'c.pdf']);
  }, 60_000);
});

describe('the approver', () => {
  test('sees the question as asked and as rewritten', async () => {
    await refundPolicy();
    await db.asUser(alice, async (q) => {
      await q.query(`INSERT INTO messages (conversation_id, user_id, role, content) VALUES ($1, $2, 'user', 'refunds?')`, [conversation, alice]);
      await q.query(
        `INSERT INTO messages (conversation_id, user_id, role, status, content) VALUES ($1, $2, 'assistant', 'answered', '30 days')`,
        [conversation, alice],
      );
    });
    const { llm, calls } = fakeLlm({ rewrite: 'What is the refund window?', drafts: [answer(['Within 30 days.', 0])], verdicts: [approved] });
    await run(llm, 'and how long?').result;
    expect(calls.approve[0]).toMatchObject({ question: 'What is the refund window?', originalQuestion: 'and how long?' });
  });
});

describe('closestPassages', () => {
  const src = (name: string, rank: number): Source => ({
    chunkId: name,
    documentId: name,
    version: 1,
    name,
    kind: 'txt',
    page: null,
    section: null,
    charStart: 0,
    charEnd: 1,
    blocks: [name],
    rank,
  });
  // Reading order, as search returns them.
  const sources = [src('a', 4), src('b', 2), src('c', 5), src('d', 1), src('e', 3)];

  test('without a draft: best ranked first', () => {
    expect(closestPassages(sources, null).map((p) => [p.n, p.name])).toEqual([
      [1, 'd'],
      [2, 'b'],
      [3, 'e'],
    ]);
  });

  test('cited passages first, then the rest by rank', () => {
    const draft: Draft = {
      kind: 'answer',
      segments: [{ text: 'x', citations: [{ sourceIndex: 2, startBlock: 0, endBlock: 1, quote: 'c' }] }],
    };
    expect(closestPassages(sources, draft).map((p) => p.name)).toEqual(['c', 'd', 'b']);
  });
});
