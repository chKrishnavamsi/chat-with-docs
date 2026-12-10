import type { MessageDto } from '@cwyd/shared';
import type { Express } from 'express';
import request from 'supertest';
import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'vitest';
import { createApp } from '../src/app.js';
import { loadConfig } from '../src/config.js';
import { createDb, type Db } from '../src/db/db.js';
import type { Draft } from '../src/llm/types.js';
import { fakeEmbedder, fakeLlm } from './fakes.js';

let db: Db;
let app: Express;
let fake: ReturnType<typeof fakeLlm>;
let alice: User;
let bob: User;
type User = { id: string; cookie: string };
const embedder = fakeEmbedder();

const cited: Draft = {
  kind: 'answer',
  segments: [{ text: 'Refunds within 30 days.', citations: [{ sourceIndex: 0, startBlock: 0, endBlock: 1, quote: 'x' }] }],
};

function start(script: Parameters<typeof fakeLlm>[0], env: NodeJS.ProcessEnv = {}) {
  fake = fakeLlm(script);
  app = createApp({ db, config: loadConfig(env), embedder, llm: fake.llm });
}

async function signUp(email: string): Promise<User> {
  const res = await request(app).post('/api/auth/signup').send({ email, password: 'correct horse battery' });
  const cookie = (res.headers['set-cookie'] as unknown as string[])[0]!.split(';')[0]!;
  return { id: res.body.id, cookie };
}

async function addDocument(userId: string, text: string) {
  const [vector] = await embedder.embed([text]);
  await db.asUser(userId, async (q) => {
    const doc = await q.query<{ id: string }>(
      `INSERT INTO documents (user_id, name, kind, file, size, status) VALUES ($1, 'policy.txt', 'txt', ''::bytea, 0, 'ready') RETURNING id`,
      [userId],
    );
    await q.query(
      `INSERT INTO chunks (document_id, user_id, ordinal, char_start, char_end, blocks, text, embedding)
       VALUES ($1, $2, 0, 0, $3, $4::jsonb, $5, $6::vector)`,
      [doc.rows[0]!.id, userId, text.length, JSON.stringify([text]), text, JSON.stringify(vector)],
    );
  });
}

const newConversation = async (user: User) =>
  (await request(app).post('/api/conversations').set('Cookie', user.cookie).send({})).body.id as string;

const ask = (user: User, conversation: string, question: unknown) =>
  request(app).post(`/api/conversations/${conversation}/ask`).set('Cookie', user.cookie).send({ question });

/** Splits a text/event-stream body into its events. */
function events(body: string): { event: string; data: any }[] {
  return body
    .split('\n\n')
    .filter((block) => block.trim())
    .map((block) => {
      const lines = block.split('\n');
      const event = lines.find((l) => l.startsWith('event: '))!.slice('event: '.length);
      const data = lines.find((l) => l.startsWith('data: '))!.slice('data: '.length);
      return { event, data: JSON.parse(data) };
    });
}

const count = (sql: string, params: unknown[] = []) =>
  db.asSystem(async (q) => (await q.query<{ n: number }>(sql, params)).rows[0]!.n);

beforeAll(async () => {
  db = await createDb({});
}, 60_000);
afterAll(async () => {
  await db.close();
});
beforeEach(async () => {
  await db.asSystem((q) => q.query('delete from users'));
  await db.asSystem((q) => q.query('delete from usage_global'));
  start({ drafts: [cited], verdicts: [{ approved: true, reasons: '' }] });
  [alice, bob] = [await signUp('alice@example.test'), await signUp('bob@example.test')];
});

describe('conversations', () => {
  test('create, list, ask over SSE, read back', async () => {
    await addDocument(alice.id, 'Refunds are accepted within 30 days.');
    const id = await newConversation(alice);
    const list = await request(app).get('/api/conversations').set('Cookie', alice.cookie);
    expect(list.body).toEqual([{ id, title: '', createdAt: expect.any(String) }]);

    const res = await ask(alice, id, '  How long for refunds?  ');
    expect(res.status).toBe(200);
    expect(res.headers['content-type']).toMatch(/^text\/event-stream/);
    const sent = events(res.text);
    expect(sent.filter((e) => e.event === 'stage').map((e) => e.data.stage)).toEqual(['searching', 'drafting', 'checking']);
    const done = sent.at(-1)!;
    expect(done.event).toBe('done');
    const message = done.data as MessageDto;
    expect(message).toMatchObject({ role: 'assistant', status: 'answered', superseded: false });
    expect(message.citations[0]).toMatchObject({ n: 1, name: 'policy.txt', quote: 'Refunds are accepted within 30 days.' });

    const messages = await request(app).get(`/api/conversations/${id}/messages`).set('Cookie', alice.cookie);
    expect(messages.body.map((m: MessageDto) => [m.role, m.content])).toEqual([
      ['user', 'How long for refunds?'],
      ['assistant', 'Refunds within 30 days. [1]'],
    ]);
    // The first question names the conversation.
    const after = await request(app).get('/api/conversations').set('Cookie', alice.cookie);
    expect(after.body[0].title).toBe('How long for refunds?');
  });

  test('a model failure arrives as a done event with an unreliable answer, never a hang', async () => {
    start({ drafts: [new Error('down')] });
    await addDocument(alice.id, 'Refunds are accepted within 30 days.');
    const id = await newConversation(alice);
    const sent = events((await ask(alice, id, 'refunds?')).text);
    expect(sent.at(-1)).toMatchObject({ event: 'done', data: { status: 'unreliable' } });
  });

  test('another user gets 404 on the conversation and sees none of it', async () => {
    const id = await newConversation(alice);
    expect((await request(app).get(`/api/conversations/${id}/messages`).set('Cookie', bob.cookie)).status).toBe(404);
    expect((await ask(bob, id, 'hello')).status).toBe(404);
    expect((await request(app).delete(`/api/conversations/${id}`).set('Cookie', bob.cookie)).status).toBe(404);
    expect((await request(app).get('/api/conversations').set('Cookie', bob.cookie)).body).toEqual([]);
    expect((await request(app).get('/api/conversations/not-a-uuid/messages').set('Cookie', bob.cookie)).status).toBe(404);
    expect(fake.calls.draft).toEqual([]);
    expect(await count('SELECT count(*)::int AS n FROM usage_daily')).toBe(0);
  });

  test('signed out: 401', async () => {
    expect((await request(app).get('/api/conversations')).status).toBe(401);
  });

  test('questions must be 1 to 2000 characters', async () => {
    const id = await newConversation(alice);
    expect((await ask(alice, id, '   ')).status).toBe(400);
    expect((await ask(alice, id, 'x'.repeat(2001))).status).toBe(400);
    expect((await ask(alice, id, 42)).status).toBe(400);
    expect((await ask(alice, id, 'x'.repeat(2000))).status).toBe(200);
  });

  test('deleting a conversation removes its messages', async () => {
    await addDocument(alice.id, 'Refunds are accepted within 30 days.');
    const id = await newConversation(alice);
    await ask(alice, id, 'refunds?');
    expect(await count('SELECT count(*)::int AS n FROM messages')).toBe(2);
    expect((await request(app).delete(`/api/conversations/${id}`).set('Cookie', alice.cookie)).status).toBe(204);
    expect(await count('SELECT count(*)::int AS n FROM messages')).toBe(0);
    expect((await request(app).get(`/api/conversations/${id}/messages`).set('Cookie', alice.cookie)).status).toBe(404);
  });

  test('deleting the account removes its messages but not the global count', async () => {
    await addDocument(alice.id, 'Refunds are accepted within 30 days.');
    const id = await newConversation(alice);
    await ask(alice, id, 'refunds?');
    const res = await request(app)
      .delete('/api/auth/account')
      .set('Cookie', alice.cookie)
      .send({ password: 'correct horse battery' });
    expect(res.status).toBe(204);
    expect(await count('SELECT count(*)::int AS n FROM messages')).toBe(0);
    expect(await count('SELECT count(*)::int AS n FROM conversations')).toBe(0);
    expect(await count('SELECT coalesce(sum(questions), 0)::int AS n FROM usage_global')).toBe(1);
  });
});

describe('limits', () => {
  test('the 51st question of the day is 429 with no model call', async () => {
    const id = await newConversation(alice);
    await db.asSystem((q) =>
      q.query(`INSERT INTO usage_daily (user_id, day, questions) VALUES ($1, (now() AT TIME ZONE 'utc')::date, 50)`, [alice.id]),
    );
    const res = await ask(alice, id, 'refunds?');
    expect(res.status).toBe(429);
    expect(res.body.error.code).toBe('daily_limit');
    expect(fake.calls).toEqual({ rewrite: [], draft: [], approve: [] });
    expect(await count('SELECT count(*)::int AS n FROM messages')).toBe(0);
    // Bob has his own allowance.
    expect((await ask(bob, await newConversation(bob), 'refunds?')).status).toBe(200);
  });

  test('each question counts once for the user and once globally', async () => {
    const id = await newConversation(alice);
    await ask(alice, id, 'one');
    await ask(alice, id, 'two');
    expect(await count('SELECT questions AS n FROM usage_daily WHERE user_id = $1', [alice.id])).toBe(2);
    expect(await count('SELECT sum(questions)::int AS n FROM usage_global')).toBe(2);
  });

  test('the global daily cap is 429 for everyone, and a refused question does not count for the user', async () => {
    start({}, { MAX_QUESTIONS_GLOBAL_DAY: '3' });
    await db.asSystem((q) => q.query(`INSERT INTO usage_global (day, questions) VALUES ((now() AT TIME ZONE 'utc')::date, 3)`));
    const res = await ask(alice, await newConversation(alice), 'refunds?');
    expect(res.status).toBe(429);
    expect(res.body.error.code).toBe('daily_limit');
    expect(await count('SELECT count(*)::int AS n FROM usage_daily')).toBe(0);
  });

  test('one answer at a time per conversation', async () => {
    let release!: () => void;
    const held = new Promise<void>((resolve) => (release = resolve));
    let entered!: () => void;
    const drafting = new Promise<void>((resolve) => (entered = resolve));
    start({
      drafts: [
        async () => {
          entered();
          await held;
          return { kind: 'not_found' };
        },
        { kind: 'not_found' },
      ],
    });
    await addDocument(alice.id, 'Refunds are accepted within 30 days.');
    const id = await newConversation(alice);
    const first = ask(alice, id, 'refunds?').then((r) => r);
    await drafting;
    const second = await ask(alice, id, 'refunds again?');
    expect(second.status).toBe(409);
    release();
    expect((await first).status).toBe(200);
    // Once it has finished, the conversation takes questions again.
    expect((await ask(alice, id, 'and now?')).status).toBe(200);
  });
});
