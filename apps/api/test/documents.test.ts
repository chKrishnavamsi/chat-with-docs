import { request as httpRequest, type ClientRequest, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import type { DocumentDto } from '@cwyd/shared';
import type { Express } from 'express';
import request from 'supertest';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test, vi } from 'vitest';
import { createApp } from '../src/app.js';
import { loadConfig } from '../src/config.js';
import { createDb, type Db } from '../src/db/db.js';
import { fileName, newVersion } from '../src/documents/service.js';
import type { Embedder } from '../src/ingest/embedder.js';
import { createWorker, type WorkerDeps } from '../src/ingest/worker.js';
import { fakeEmbedder } from './fakes.js';
import { pdf } from './fixtures.js';

let db: Db;
let app: Express;
let worker: ReturnType<typeof createWorker>;
let alice: User;
let bob: User;
type User = { id: string; cookie: string };

/** Holds embedding of any text containing a marker until released, to freeze a job mid-way. */
function gated() {
  const gates: { marker: string; entered: () => void; wait: Promise<void> }[] = [];
  const inner = fakeEmbedder();
  const embedder: Embedder = {
    embedQuery: inner.embedQuery,
    async embed(texts) {
      for (const gate of gates) {
        if (!texts.some((t) => t.includes(gate.marker))) continue;
        gate.entered();
        await gate.wait;
      }
      return inner.embed(texts);
    },
  };
  const hold = (marker: string) => {
    let release!: () => void;
    let fail!: (error: Error) => void;
    let entered!: () => void;
    const wait = new Promise<void>((resolve, reject) => ((release = resolve), (fail = reject)));
    const running = new Promise<void>((resolve) => (entered = resolve));
    gates.push({ marker, entered, wait });
    return { running, release, fail };
  };
  return { embedder, hold };
}
let gate: ReturnType<typeof gated>;

function start(overrides: Partial<WorkerDeps> = {}, env: NodeJS.ProcessEnv = {}) {
  const config = loadConfig(env);
  worker = createWorker({ db, config, embedder: gate.embedder, ...overrides });
  app = createApp({ db, config, embedder: gate.embedder, worker });
}

async function signUp(email: string): Promise<User> {
  const res = await request(app).post('/api/auth/signup').send({ email, password: 'correct horse battery' });
  const cookie = (res.headers['set-cookie'] as unknown as string[])[0]!.split(';')[0]!;
  return { id: res.body.id, cookie };
}

beforeAll(async () => {
  db = await createDb({});
}, 60_000);
afterAll(async () => {
  await db.close();
});
beforeEach(async () => {
  await db.asSystem((q) => q.query('delete from users'));
  gate = gated();
  start();
  alice = await signUp('alice@example.test');
  bob = await signUp('bob@example.test');
});
afterEach(async () => {
  await worker.idle();
  vi.restoreAllMocks();
});

const as = (user: User) => ({
  get: (url: string) => request(app).get(url).set('Cookie', user.cookie),
  delete: (url: string) => request(app).delete(url).set('Cookie', user.cookie),
  upload(name: string, content: string | Uint8Array, onConflict?: string, url = '/api/documents') {
    const req = request(app).post(url).set('Cookie', user.cookie);
    if (onConflict) req.field('onConflict', onConflict);
    return req.attach('file', Buffer.from(content), name);
  },
});

async function uploaded(name: string, content: string | Uint8Array, user = alice): Promise<DocumentDto> {
  const res = await as(user).upload(name, content);
  expect(res.status).toBe(201);
  return res.body;
}
async function listed(user = alice): Promise<DocumentDto[]> {
  return (await as(user).get('/api/documents')).body;
}
async function chunkTexts(documentId?: string): Promise<string[]> {
  const where = documentId ? 'where document_id = $1' : '';
  const r = await db.asSystem((q) =>
    q.query<{ text: string }>(`select text from chunks ${where} order by ordinal`, documentId ? [documentId] : []),
  );
  return r.rows.map((row) => row.text);
}

describe('upload and processing', () => {
  test('a document goes from processing to ready with embedded chunks', async () => {
    const held = gate.hold('Holidays');
    const doc = await uploaded('policy.txt', 'Holidays are 25 days. Sick leave is paid.');
    expect(doc).toMatchObject({ name: 'policy.txt', kind: 'txt', version: 1, status: 'processing', error: null });
    expect(doc.size).toBe(41);
    expect(Number.isNaN(Date.parse(doc.updatedAt))).toBe(false);
    held.release();
    await worker.idle();
    expect(await listed()).toEqual([expect.objectContaining({ id: doc.id, status: 'ready', error: null })]);
    expect((await chunkTexts(doc.id)).join(' ')).toContain('25 days');
    const r = await db.asSystem((q) =>
      q.query<{ n: number }>('select count(*)::int n from chunks where embedding is null or user_id <> $1', [alice.id]),
    );
    expect(r.rows[0]!.n).toBe(0);
  });

  test('a PDF records its pages and the unreadable ones, and its text is served in order', async () => {
    const bytes = await pdf([[{ x: 60, y: 100, text: 'Page one text.' }], [], [{ x: 60, y: 100, text: 'Page three.' }]]);
    const doc = await uploaded('report.pdf', bytes);
    await worker.idle();
    expect((await listed())[0]).toMatchObject({ kind: 'pdf', status: 'ready', pages: 3, unreadablePages: [2] });
    const text = await as(alice).get(`/api/documents/${doc.id}/text`);
    expect(text.body).toEqual([
      { page: 1, section: null, charStart: 0, charEnd: 14, text: 'Page one text.' },
      { page: 3, section: null, charStart: 14, charEnd: 25, text: 'Page three.' },
    ]);
  });

  test('a corrupt PDF fails with a readable reason and the server carries on', async () => {
    await uploaded('broken.pdf', '%PDF-1.7\nnot really a pdf');
    await worker.idle();
    expect((await listed())[0]).toMatchObject({
      status: 'failed',
      error: 'This PDF is damaged and could not be read.',
    });
    await uploaded('fine.txt', 'Still working.');
    await worker.idle();
    expect((await listed()).map((d) => d.status)).toEqual(['failed', 'ready']);
  });

  test('an unsupported file fails with a readable reason', async () => {
    await uploaded('archive.txt', new Uint8Array([0, 1, 2, 3, 4, 5]));
    await worker.idle();
    expect((await listed())[0]!.error).toMatch(/not a text file/);
  });

  test('an embedder failure marks the document failed without leaking the cause or the text', async () => {
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});
    start({
      embedder: {
        embed: async () => Promise.reject(new Error('SECRET internals')),
        embedQuery: async () => [],
      },
    });
    await uploaded('policy.txt', 'Confidential wording.');
    await worker.idle();
    const [doc] = await listed();
    expect(doc).toMatchObject({ status: 'failed', error: expect.stringMatching(/upload it again/i) });
    expect(doc!.error).not.toContain('SECRET');
    expect(await chunkTexts()).toEqual([]);
    expect(JSON.stringify(log.mock.calls)).not.toMatch(/Confidential|SECRET/);
  });

  test('extraction that runs too long is stopped', async () => {
    start({ timeoutMs: 1 });
    await uploaded('slow.txt', 'Anything.');
    await worker.idle();
    expect((await listed())[0]).toMatchObject({ status: 'failed', error: expect.stringMatching(/too long/) });
  });

  test('a crashed extraction thread fails that document only', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    start({ threadEntry: new URL('./crash-thread.mjs', import.meta.url) });
    await uploaded('a.txt', 'One.');
    await uploaded('b.txt', 'Two.');
    await worker.idle();
    for (const doc of await listed()) {
      expect(doc).toMatchObject({ status: 'failed', error: expect.stringMatching(/could not be processed/) });
    }
  });

  test('extraction that needs more memory than allowed fails and the server survives', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    start({ memoryMb: 8 });
    await uploaded('big.txt', 'word '.repeat(400_000));
    await worker.idle();
    expect((await listed())[0]).toMatchObject({ status: 'failed', error: expect.stringMatching(/memory/) });
  }, 30_000);

  test('resume() finishes a document left processing', async () => {
    const r = await db.asSystem((q) =>
      q.query<{ id: string }>(
        `insert into documents (user_id, name, kind, file, size) values ($1, 'left.txt', 'txt', $2, 9) returning id`,
        [alice.id, Buffer.from('Left over')],
      ),
    );
    await worker.resume();
    await worker.idle();
    expect((await listed())[0]).toMatchObject({ id: r.rows[0]!.id, status: 'ready' });
  });

  test('oversize files are refused with 413', async () => {
    start({}, { MAX_BYTES: '100' });
    const res = await as(alice).upload('big.txt', 'x'.repeat(101));
    expect(res.status).toBe(413);
    expect(res.body.error.code).toBe('file_too_large');
    expect(await listed()).toEqual([]);
  });

  test('missing file, empty file and unknown onConflict are 400', async () => {
    const none = await request(app).post('/api/documents').set('Cookie', alice.cookie).field('onConflict', 'keep');
    expect(none.status).toBe(400);
    expect((await as(alice).upload('empty.txt', '')).status).toBe(400);
    expect((await as(alice).upload('a.txt', 'A.', 'overwrite')).status).toBe(400);
    expect((await as(alice).upload('a.txt', 'A.').attach('file', Buffer.from('B.'), 'b.txt')).status).toBe(400);
    expect(await listed()).toEqual([]);
  });

  test('the document limit is per user; replacing is still allowed', async () => {
    start({}, { MAX_DOCS_PER_USER: '1' });
    await uploaded('a.txt', 'A.');
    const second = await as(alice).upload('b.txt', 'B.');
    expect(second.status).toBe(409);
    expect(second.body.error.code).toBe('too_many_documents');
    expect((await as(alice).upload('a.txt', 'A again.', 'replace')).status).toBe(200);
    await uploaded('b.txt', 'B.', bob);
  });

  test('the 31st upload in an hour is 429', async () => {
    for (let i = 0; i < 30; i++) expect((await as(alice).upload('a.txt', '')).status).toBe(400);
    expect((await as(alice).upload('a.txt', 'A.')).status).toBe(429);
    await uploaded('a.txt', 'A.', bob);
  });

  test.each(['Vertrag_Müller_契約.pdf', 'résumé.txt'])('the filename %s survives upload and download', async (name) => {
    const doc = await uploaded(name, name.endsWith('.pdf') ? await pdf([[{ x: 60, y: 100, text: 'Hi.' }]]) : 'Hi.');
    expect(doc.name).toBe(name);
    expect((await listed())[0]!.name).toBe(name);
    const file = await as(alice).get(`/api/documents/${doc.id}/file`);
    expect(file.headers['content-disposition']).toContain(`filename*=UTF-8''${encodeURIComponent(name)}`);
  });

  test('bidirectional control characters are removed from filenames', async () => {
    const controls = '\u202a\u202b\u202c\u202d\u202e\u2066\u2067\u2068\u2069';
    expect(fileName(`in${controls}voice.txt`)).toBe('invoice.txt');
    // As multer hands it over: UTF-8 bytes read as latin1.
    expect((await uploaded('invoice\u202efdp.txt', 'Hi.')).name).toBe('invoicefdp.txt');
  });

  test('a PDF is served inline; everything else is a download', async () => {
    const bytes = await pdf([[{ x: 60, y: 100, text: 'Hi.' }]]);
    const a = await uploaded('a.pdf', bytes);
    const b = await uploaded('b.md', '<script>alert(1)</script>');
    const c = await uploaded('c.pdf', '<html>not a pdf</html>');
    const inline = await as(alice).get(`/api/documents/${a.id}/file`).buffer(true);
    expect(inline.headers['content-type']).toBe('application/pdf');
    expect(inline.headers['content-disposition']).toMatch(/^inline;/);
    expect(inline.headers['x-content-type-options']).toBe('nosniff');
    expect(inline.headers['x-frame-options']).toBe('SAMEORIGIN');
    expect(Buffer.from(inline.body).equals(Buffer.from(bytes))).toBe(true);
    for (const doc of [b, c]) {
      const download = await as(alice).get(`/api/documents/${doc.id}/file`);
      expect(download.headers['content-type']).toBe('application/octet-stream');
      expect(download.headers['content-disposition']).toMatch(/^attachment;/);
      expect(download.headers['x-content-type-options']).toBe('nosniff');
    }
  });
});

describe('uploads in flight', () => {
  let server: Server;
  const open: ClientRequest[] = [];
  beforeEach(async () => {
    server = app.listen(0);
    await new Promise((resolve) => server.once('listening', resolve));
  });
  afterEach(() => {
    for (const req of open.splice(0)) req.destroy();
    server.closeAllConnections();
    server.close();
  });

  const HEAD = '--XX\r\nContent-Disposition: form-data; name="file"; filename="held.txt"\r\n\r\nheld ';

  /** Starts an upload and stops half way through its body. */
  async function hold(user: User) {
    const arrived = new Promise((resolve) => server.once('request', resolve));
    const req = httpRequest({
      port: (server.address() as AddressInfo).port,
      method: 'POST',
      path: '/api/documents',
      headers: { cookie: user.cookie, 'content-type': 'multipart/form-data; boundary=XX' },
    });
    open.push(req);
    const status = new Promise<number>((resolve) => {
      req.on('response', (res) => (res.resume(), resolve(res.statusCode!)));
      req.on('error', () => resolve(0));
    });
    req.write(HEAD);
    await arrived;
    // The session lookup is queued ahead of this query, so afterwards the upload holds its slot.
    await db.asSystem((q) => q.query('select 1'));
    await new Promise((resolve) => setImmediate(resolve));
    return { finish: (tail = '\r\n--XX--\r\n') => (req.end(tail), status), abort: () => req.destroy() };
  }

  test('a user may have two at a time, and the server four, on both upload routes', async () => {
    const doc = await uploaded('a.txt', 'A.');
    await worker.idle();
    const first = await hold(alice);
    await hold(alice);
    const third = await as(alice).upload('b.txt', 'B.');
    expect(third.status).toBe(429);
    expect(third.body.error.code).toBe('too_many_uploads');
    expect(Number(third.headers['retry-after'])).toBeGreaterThan(0);
    expect((await as(alice).upload('a.txt', 'A2.', undefined, `/api/documents/${doc.id}/versions`)).status).toBe(429);

    await hold(bob);
    await hold(bob);
    const carol = await signUp('carol@example.test');
    expect((await as(carol).upload('c.txt', 'C.')).status).toBe(429);

    expect(await first.finish()).toBe(201);
    await uploaded('c.txt', 'C.', carol);
  });

  test('an aborted upload frees its slot', async () => {
    const first = await hold(alice);
    await hold(alice);
    expect((await as(alice).upload('b.txt', 'B.')).status).toBe(429);
    first.abort();
    await vi.waitFor(async () => expect((await as(alice).upload('b.txt', 'B.', 'keep')).status).toBe(201));
  });

  test('failed uploads free their slots', async () => {
    const first = await hold(alice);
    await hold(alice);
    // The closing boundary never comes.
    expect(await first.finish('')).toBe(400);
    for (let i = 0; i < 3; i++) expect((await as(alice).upload('empty.txt', '')).status).toBe(400);
    await uploaded('b.txt', 'B.');
  });
});

describe('processing safeguards', () => {
  test.each([
    ['too few vectors', async (texts: string[]) => (await fakeEmbedder().embed(texts)).slice(1)],
    ['vectors of the wrong size', async (texts: string[]) => texts.map(() => [1, 0, 0])],
  ])('%s fail the document instead of being stored', async (_, embed) => {
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});
    start({ embedder: { embed, embedQuery: async () => [] } });
    await uploaded('a.txt', 'One sentence.');
    await worker.idle();
    expect((await listed())[0]).toMatchObject({ status: 'failed', error: expect.stringMatching(/upload it again/i) });
    expect(await chunkTexts()).toEqual([]);
    expect(log.mock.calls.join()).toContain('Error');
  });

  const leftProcessing = (attempts: number) =>
    db.asSystem((q) =>
      q.query(
        `insert into documents (user_id, name, kind, file, size, attempts) values ($1, 'left.txt', 'txt', $2, 9, $3)`,
        [alice.id, Buffer.from('Left over'), attempts],
      ),
    );
  const attempts = async () =>
    (await db.asSystem((q) => q.query<{ attempts: number }>('select attempts from documents'))).rows[0]!.attempts;

  test('an attempt is counted before the work starts, and a new version starts again', async () => {
    const held = gate.hold('Counted');
    const doc = await uploaded('a.txt', 'Counted.');
    await held.running;
    expect(await attempts()).toBe(1);
    held.release();
    await worker.idle();
    const next = gate.hold('Again');
    await as(alice).upload('a.txt', 'Again.', 'replace');
    await next.running;
    expect(await attempts()).toBe(1);
    next.release();
  });

  test('resume() retries a document that has been tried once', async () => {
    await leftProcessing(1);
    await worker.resume();
    await worker.idle();
    expect((await listed())[0]).toMatchObject({ status: 'ready' });
  });

  test('resume() gives up on a document after two attempts', async () => {
    const embed = vi.fn(fakeEmbedder().embed);
    start({ embedder: { embed, embedQuery: async () => [] } });
    await leftProcessing(2);
    await worker.resume();
    await worker.idle();
    expect((await listed())[0]).toMatchObject({
      status: 'failed',
      error: expect.stringMatching(/could not be processed/),
    });
    expect(embed).not.toHaveBeenCalled();
  });
});

describe('isolation', () => {
  test('another user gets 404 everywhere and an empty list', async () => {
    const doc = await uploaded('secret.txt', 'Alice only.');
    await worker.idle();
    const url = `/api/documents/${doc.id}`;
    expect((await as(bob).get(`${url}/file`)).status).toBe(404);
    expect((await as(bob).get(`${url}/text`)).status).toBe(404);
    expect((await as(bob).upload('secret.txt', 'Bob.', undefined, `${url}/versions`)).status).toBe(404);
    expect((await as(bob).delete(url)).status).toBe(404);
    expect(await listed(bob)).toEqual([]);
    await worker.idle();
    expect((await listed())[0]).toMatchObject({ version: 1, status: 'ready' });
    expect(await chunkTexts(doc.id)).toEqual(['Alice only.']);
    // The same name is not a conflict across users.
    await uploaded('secret.txt', 'Bob.', bob);
  });

  test('signed-out requests are 401 and a malformed id is 404', async () => {
    expect((await request(app).get('/api/documents')).status).toBe(401);
    expect((await request(app).post('/api/documents').attach('file', Buffer.from('A.'), 'a.txt')).status).toBe(401);
    expect((await as(alice).get('/api/documents/not-a-uuid/text')).status).toBe(404);
    expect((await as(alice).delete('/api/documents/not-a-uuid')).status).toBe(404);
  });
});

describe('versions', () => {
  test('the same name is a 409 naming the document, and nothing changes', async () => {
    const doc = await uploaded('policy.txt', 'Old rule.');
    const res = await as(alice).upload('policy.txt', 'New rule.');
    expect(res.status).toBe(409);
    expect(res.body.error).toMatchObject({ code: 'name_exists', documentId: doc.id });
    await worker.idle();
    expect(await chunkTexts()).toEqual(['Old rule.']);
  });

  test.each(['replace', 'versions'])('%s removes the old text before the new one is processed', async (how) => {
    const doc = await uploaded('policy.txt', 'Old rule.');
    await worker.idle();
    const held = gate.hold('New rule');
    const res =
      how === 'replace'
        ? await as(alice).upload('policy.txt', 'New rule.', 'replace')
        : await as(alice).upload('policy.txt', 'New rule.', undefined, `/api/documents/${doc.id}/versions`);
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ id: doc.id, version: 2, status: 'processing', pages: null });
    await held.running;
    expect(await chunkTexts()).toEqual([]);
    held.release();
    await worker.idle();
    expect(await chunkTexts()).toEqual(['New rule.']);
    expect(await listed()).toHaveLength(1);
  });

  test('keep makes two documents', async () => {
    await uploaded('policy.txt', 'One.');
    expect((await as(alice).upload('policy.txt', 'Two.', 'keep')).status).toBe(201);
    await worker.idle();
    expect((await listed()).map((d) => [d.name, d.version])).toEqual([
      ['policy.txt', 1],
      ['policy.txt', 1],
    ]);
  });

  test('a stale job writes nothing', async () => {
    const held = gate.hold('Old rule');
    const doc = await uploaded('policy.txt', 'Old rule.');
    await held.running;
    await as(alice).upload('policy.txt', 'New rule.', 'replace');
    held.release();
    await worker.idle();
    expect(await chunkTexts(doc.id)).toEqual(['New rule.']);
    expect((await listed())[0]).toMatchObject({ version: 2, status: 'ready' });
  });

  test('a stale job that fails does not mark the new version failed', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const held = gate.hold('Old rule');
    await uploaded('policy.txt', 'Old rule.');
    await held.running;
    await as(alice).upload('policy.txt', 'New rule.', 'replace');
    held.fail(new Error('boom'));
    await worker.idle();
    expect((await listed())[0]).toMatchObject({ version: 2, status: 'ready', error: null });
  });

  test('a failed new version does not bring the old one back', async () => {
    const doc = await uploaded('policy.pdf', await pdf([[{ x: 60, y: 100, text: 'Old rule.' }]]));
    await worker.idle();
    await as(alice).upload('policy.pdf', '%PDF-1.7 broken', 'replace');
    await worker.idle();
    expect((await listed())[0]).toMatchObject({ version: 2, status: 'failed', pages: null });
    expect(await chunkTexts(doc.id)).toEqual([]);
  });
});

describe('deletion', () => {
  test('delete during processing leaves no chunks', async () => {
    const held = gate.hold('Short lived');
    const doc = await uploaded('gone.txt', 'Short lived.');
    await held.running;
    expect((await as(alice).delete(`/api/documents/${doc.id}`)).status).toBe(204);
    held.release();
    await worker.idle();
    expect(await chunkTexts()).toEqual([]);
    expect(await listed()).toEqual([]);
  });

  test('delete removes the file and chunks and redacts the answers that used it', async () => {
    const gone = await uploaded('gone.txt', 'Salary is 100.');
    const kept = await uploaded('kept.txt', 'Office is open.');
    await worker.idle();
    await db.asUser(alice.id, async (q) => {
      const c = await q.query<{ id: string }>('insert into conversations (user_id) values ($1) returning id', [alice.id]);
      const message = (role: string, content: string, sources: string[]) =>
        q.query(
          `insert into messages (conversation_id, user_id, role, status, content, citations, passages, sources)
           values ($1, $2, $3, $4, $5, $6, $6, $7)`,
          [
            c.rows[0]!.id,
            alice.id,
            role,
            role === 'user' ? null : 'answered',
            content,
            JSON.stringify([{ quote: content }]),
            JSON.stringify(sources.map((documentId) => ({ documentId, version: 1 }))),
          ],
        );
      await message('user', 'What is the salary?', []);
      await message('assistant', 'The salary is 100.', [kept.id, gone.id]);
      await message('assistant', 'The office is open.', [kept.id]);
    });

    expect((await as(alice).delete(`/api/documents/${gone.id}`)).status).toBe(204);

    const r = await db.asSystem((q) =>
      q.query('select role, status, content, citations, passages from messages order by content'),
    );
    expect(r.rows).toEqual([
      { role: 'assistant', status: 'redacted', content: '', citations: [], passages: [] },
      expect.objectContaining({ status: 'answered', content: 'The office is open.' }),
      expect.objectContaining({ role: 'user', content: 'What is the salary?' }),
    ]);
    expect(await chunkTexts()).toEqual(['Office is open.']);
    expect((await listed()).map((d) => d.id)).toEqual([kept.id]);
    expect((await as(alice).get(`/api/documents/${gone.id}/file`)).status).toBe(404);
    expect((await as(alice).delete(`/api/documents/${gone.id}`)).status).toBe(404);
  });

  test('a new version under another name clears the notes that named the old one', async () => {
    const doc = await uploaded('old-name.txt', 'Salary is 100.');
    await worker.idle();
    await db.asUser(alice.id, async (q) => {
      const c = await q.query<{ id: string }>('insert into conversations (user_id) values ($1) returning id', [alice.id]);
      for (const [content, notice] of [
        ['a', 'Not searched (still processing: old-name.txt).'],
        ['b', 'Not searched (could not be read: other.txt).'],
      ]) {
        await q.query(
          `insert into messages (conversation_id, user_id, role, status, content, notice)
           values ($1, $2, 'assistant', 'not_found', $3, $4)`,
          [c.rows[0]!.id, alice.id, content, notice],
        );
      }
    });
    const notices = async () =>
      (await db.asSystem((q) => q.query('select notice from messages order by content'))).rows.map((r) => r.notice);

    await newVersion(db, alice.id, doc.id, { name: 'old-name.txt', bytes: Buffer.from('Salary is 110.') });
    expect(await notices()).toEqual([
      'Not searched (still processing: old-name.txt).',
      'Not searched (could not be read: other.txt).',
    ]);

    await newVersion(db, alice.id, doc.id, { name: 'new-name.txt', bytes: Buffer.from('Salary is 120.') });
    expect(await notices()).toEqual([null, 'Not searched (could not be read: other.txt).']);
  });

  test('delete clears the notes on old answers that name the file', async () => {
    const gone = await uploaded("pay 100%_review.txt", 'Salary is 100.');
    await worker.idle();
    await db.asUser(alice.id, async (q) => {
      const c = await q.query<{ id: string }>('insert into conversations (user_id) values ($1) returning id', [alice.id]);
      for (const [content, notice] of [
        ['a', 'Not searched (still processing: pay 100%_review.txt).'],
        ['b', 'Not searched (could not be read: other.txt).'],
      ]) {
        await q.query(
          `insert into messages (conversation_id, user_id, role, status, content, notice)
           values ($1, $2, 'assistant', 'not_found', $3, $4)`,
          [c.rows[0]!.id, alice.id, content, notice],
        );
      }
    });

    expect((await as(alice).delete(`/api/documents/${gone.id}`)).status).toBe(204);

    const r = await db.asSystem((q) => q.query('select content, notice from messages order by content'));
    expect(r.rows).toEqual([
      { content: 'a', notice: null },
      { content: 'b', notice: 'Not searched (could not be read: other.txt).' },
    ]);
  });
});
