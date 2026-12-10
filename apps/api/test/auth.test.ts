import { createHash, randomUUID } from 'node:crypto';
import type { Express } from 'express';
import request from 'supertest';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test, vi } from 'vitest';
import { createApp } from '../src/app.js';
import { rateLimit } from '../src/auth/limits.js';
import { hashPassword, verifyPassword } from '../src/auth/passwords.js';
import { loadConfig, type Config } from '../src/config.js';
import { createDb, type Db } from '../src/db/db.js';

const EMAIL = 'ada@example.test';
const PASSWORD = 'correct horse battery';

let db: Db;
let app: Express;

// A new app per test: rate limit counters start empty.
const appWith = (env: NodeJS.ProcessEnv = {}) => createApp({ db, config: loadConfig(env) });

beforeAll(async () => {
  db = await createDb({});
}, 60_000);
afterAll(async () => {
  await db.close();
});
beforeEach(async () => {
  await db.asSystem((q) => q.query('delete from users'));
  app = appWith();
});

const signup = (email = EMAIL, password = PASSWORD, target = app) =>
  request(target).post('/api/auth/signup').send({ email, password });
const login = (email = EMAIL, password = PASSWORD, target = app) =>
  request(target).post('/api/auth/login').send({ email, password });
const me = (cookie: string) => request(app).get('/api/auth/me').set('Cookie', cookie);

function setCookie(res: request.Response): string {
  const header = res.headers['set-cookie'] as unknown as string[] | undefined;
  const sid = header?.find((c) => c.startsWith('sid='));
  if (!sid) throw new Error('no sid cookie');
  return sid;
}
const cookieOf = (res: request.Response) => setCookie(res).split(';')[0]!;

async function count(table: string, userId?: string): Promise<number> {
  const where = userId ? ' where user_id = $1' : '';
  const r = await db.asSystem((q) =>
    q.query<{ n: number }>(`select count(*)::int n from ${table}${where}`, userId ? [userId] : []),
  );
  return r.rows[0]!.n;
}

describe('sign up and sign in', () => {
  test('signup then /me returns the email', async () => {
    const res = await signup();
    expect(res.status).toBe(201);
    expect(res.body).toEqual({ id: expect.any(String), email: EMAIL });
    const who = await me(cookieOf(res));
    expect(who.status).toBe(200);
    expect(who.body).toEqual(res.body);
  });

  test('email is trimmed and case-insensitive', async () => {
    expect((await signup('  Ada@Example.TEST ')).body.email).toBe(EMAIL);
    expect((await login('ADA@example.test')).status).toBe(200);
  });

  test('duplicate email is 409', async () => {
    await signup();
    const res = await signup('ADA@example.test', 'another password');
    expect(res.status).toBe(409);
    expect(res.body.error.code).toBe('email_taken');
    expect(await count('users')).toBe(1);
  });

  test.each([
    ['a short password', { email: EMAIL, password: '123456789' }],
    ['an enormous password', { email: EMAIL, password: 'x'.repeat(201) }],
    ['a bad email', { email: 'not-an-email', password: PASSWORD }],
    ['no fields', {}],
    ['non-string fields', { email: ['a@example.test'], password: 12345678901 }],
  ])('%s is 400', async (_label, body) => {
    const res = await request(app).post('/api/auth/signup').send(body);
    expect(res.status).toBe(400);
    expect(res.body).toEqual({ error: { code: 'invalid_input', message: expect.any(String) } });
    expect(await count('users')).toBe(0);
  });

  test('a short password message says how long it must be', async () => {
    expect((await signup(EMAIL, 'short')).body.error.message).toMatch(/10 characters/);
  });

  test('malformed JSON is 400 in the same shape and is not echoed back', async () => {
    const res = await request(app)
      .post('/api/auth/login')
      .set('Content-Type', 'application/json')
      .send('{"password": "hunter2hunter2');
    expect(res.status).toBe(400);
    expect(res.body.error.code).toBe('bad_request');
    expect(res.text).not.toContain('hunter2');
  });

  test('wrong password and unknown email give the identical 401 body', async () => {
    await signup();
    const wrong = await login(EMAIL, 'wrong password!');
    const unknown = await login('nobody@example.test', PASSWORD);
    expect(wrong.status).toBe(401);
    expect(unknown.status).toBe(401);
    expect(wrong.text).toBe(unknown.text);
    expect(wrong.headers['set-cookie']).toBeUndefined();
  });

  test('only hashes of the password and the session token are stored', async () => {
    const token = cookieOf(await signup()).slice('sid='.length);
    expect(Buffer.from(token, 'base64url')).toHaveLength(32);
    const rows = await db.asSystem(async (q) => ({
      users: (await q.query<{ password_hash: string }>('select password_hash from users')).rows,
      sessions: (await q.query<{ token_hash: string }>('select token_hash from sessions')).rows,
    }));
    expect(rows.users[0]!.password_hash).not.toContain(PASSWORD);
    expect(rows.sessions).toEqual([{ token_hash: createHash('sha256').update(token).digest('hex') }]);
  });

  test('the same password gets a different salt each time', async () => {
    const [one, two] = await Promise.all([hashPassword(PASSWORD), hashPassword(PASSWORD)]);
    expect(one).not.toBe(two);
    expect(await verifyPassword(PASSWORD, one)).toBe(true);
    expect(await verifyPassword('wrong password!', one)).toBe(false);
  });
});

describe('sessions', () => {
  test('unauthenticated /me is 401', async () => {
    const res = await request(app).get('/api/auth/me');
    expect(res.status).toBe(401);
    expect(res.body.error.code).toBe('unauthenticated');
  });

  test.each(['sid=nonsense', 'sid=', 'sid=%E0%A4%A', 'other=1'])('the cookie %s is 401', async (cookie) => {
    expect((await me(cookie)).status).toBe(401);
  });

  test('the session cookie is found among other cookies', async () => {
    const cookie = cookieOf(await signup());
    expect((await me(`theme=dark; ${cookie}; x=1`)).status).toBe(200);
  });

  test('logout invalidates the old cookie and leaves other sessions alone', async () => {
    const first = cookieOf(await signup());
    const second = cookieOf(await login());
    const out = await request(app).post('/api/auth/logout').set('Cookie', first);
    expect(out.status).toBe(204);
    expect(setCookie(out)).toMatch(/^sid=;.*Expires=Thu, 01 Jan 1970/);
    expect((await me(first)).status).toBe(401);
    expect((await me(second)).status).toBe(200);
  });

  test('logout without a session is harmless', async () => {
    expect((await request(app).post('/api/auth/logout')).status).toBe(204);
  });

  test('an expired session is 401 and is cleared out at the next login', async () => {
    const cookie = cookieOf(await signup());
    await db.asSystem((q) => q.query(`update sessions set expires_at = now() - interval '1 second'`));
    expect((await me(cookie)).status).toBe(401);
    await login();
    expect(await count('sessions')).toBe(1);
  });

  test('cookie flags: HttpOnly, SameSite=Lax, 7 days, whole site', async () => {
    const cookie = setCookie(await signup());
    expect(cookie).toMatch(/; HttpOnly/);
    expect(cookie).toMatch(/; SameSite=Lax/);
    expect(cookie).toMatch(/; Max-Age=604800/);
    expect(cookie).toMatch(/; Path=\//);
    expect(cookie).not.toMatch(/Secure/);
  });

  test('the cookie is Secure in production', async () => {
    const res = await signup(EMAIL, PASSWORD, appWith({ NODE_ENV: 'production' }));
    expect(setCookie(res)).toMatch(/; Secure/);
  });

  test('the stored session expires in 7 days', async () => {
    await signup();
    const r = await db.asSystem((q) =>
      q.query(
        `select expires_at between now() + interval '6 days 23 hours' and now() + interval '7 days' as ok from sessions`,
      ),
    );
    expect(r.rows).toEqual([{ ok: true }]);
  });
});

describe('request security', () => {
  test.each(['https://evil.example', 'null', 'http://app.example.evil.example', 'http://app.example:81'])(
    'a state-changing request from %s is 403',
    async (origin) => {
      const res = await signup().set('Host', 'app.example').set('Origin', origin);
      expect(res.status).toBe(403);
      expect(res.body.error.code).toBe('foreign_origin');
      expect(await count('users')).toBe(0);
    },
  );

  test('the same origin is accepted', async () => {
    const res = await signup().set('Host', 'app.example').set('Origin', 'https://app.example');
    expect(res.status).toBe(201);
  });

  test('a foreign origin may still read', async () => {
    const res = await request(app).get('/api/auth/me').set('Origin', 'https://evil.example');
    expect(res.status).toBe(401);
  });

  test('X-Forwarded-Host counts only behind a trusted proxy', async () => {
    const through = (target: Express) =>
      signup(EMAIL, PASSWORD, target)
        .set('Host', 'internal:4000')
        .set('X-Forwarded-Host', 'app.example')
        .set('Origin', 'https://app.example');
    expect((await through(app)).status).toBe(403);
    expect((await through(appWith({ TRUST_PROXY: '1' }))).status).toBe(201);
  });

  test.each(['/api/auth/me', '/api/nope', '/'])('security headers on %s', async (url) => {
    const res = await request(app).get(url);
    expect(res.headers['content-security-policy']).toBe(
      "default-src 'self'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; " +
        "img-src 'self' data:; connect-src 'self'; frame-src 'self'; frame-ancestors 'self'; " +
        "base-uri 'self'; form-action 'self'",
    );
    expect(res.headers['x-frame-options']).toBe('SAMEORIGIN');
    expect(res.headers['x-content-type-options']).toBe('nosniff');
    expect(res.headers['referrer-policy']).toBe('same-origin');
    expect(res.headers['x-powered-by']).toBeUndefined();
  });

  test('API responses are not cached', async () => {
    expect((await me(cookieOf(await signup()))).headers['cache-control']).toBe('no-store');
  });

  test('an unknown API route is a JSON 404', async () => {
    const res = await request(app).get('/api/nope');
    expect(res.status).toBe(404);
    expect(res.body.error.code).toBe('not_found');
  });

  test('an unexpected failure is a plain 500 and the log carries no request data', async () => {
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});
    const broken = createApp({
      db: { ...db, asSystem: () => Promise.reject(new Error(`failing row contains (${PASSWORD})`)) },
      config: loadConfig({}),
    });
    const res = await login(EMAIL, PASSWORD, broken);
    expect(res.status).toBe(500);
    expect(res.body).toEqual({ error: { code: 'internal', message: expect.any(String) } });
    const logged = log.mock.calls.flat().join('\n');
    expect(logged).toContain('/api/auth/login');
    expect(logged).not.toContain(PASSWORD);
    expect(logged).not.toContain(EMAIL);
    log.mockRestore();
  });
});

describe('rate limits', () => {
  afterEach(() => vi.useRealTimers());

  test('the 6th signup from one IP is 429', async () => {
    for (let i = 0; i < 5; i++) expect((await signup(`u${i}@example.test`)).status).toBe(201);
    const res = await signup('u5@example.test');
    expect(res.status).toBe(429);
    expect(res.body.error.code).toBe('rate_limited');
    expect(Number(res.headers['retry-after'])).toBeGreaterThan(0);
    expect(await count('users')).toBe(5);
  });

  test.each([
    ['without a trusted proxy a spoofed X-Forwarded-For does not help', {}, 429],
    ['behind a trusted proxy each client has its own limit', { TRUST_PROXY: '1' }, 201],
  ])('%s', async (_label, env, sixth) => {
    const target = appWith(env);
    for (let i = 0; i < 5; i++) {
      await signup(`u${i}@example.test`, PASSWORD, target).set('X-Forwarded-For', `10.0.0.${i}`);
    }
    const res = await signup('u5@example.test', PASSWORD, target).set('X-Forwarded-For', '10.0.0.9');
    expect(res.status).toBe(sixth);
  });

  test('the 11th login for one email is 429, other emails are not affected', async () => {
    await signup();
    for (let i = 0; i < 10; i++) expect((await login(EMAIL, 'wrong password!')).status).toBe(401);
    expect((await login()).status).toBe(429);
    expect((await login(' ADA@example.test')).status).toBe(429);
    expect((await login('other@example.test')).status).toBe(401);
  });

  // No password: refused as invalid before any hashing, but still counted.
  const attempt = (email: string) => request(app).post('/api/auth/login').send({ email });

  test('one IP rotating emails is 429 after 60 logins', async () => {
    for (let i = 0; i < 60; i++) expect((await attempt(`u${i}@example.test`)).status).toBe(400);
    const res = await login('fresh@example.test');
    expect(res.status).toBe(429);
    expect(res.body.error.code).toBe('rate_limited');
    expect(Number(res.headers['retry-after'])).toBeGreaterThan(0);
  });

  test('a login refused for the IP is not counted against the email', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    const minutes = (n: number) => vi.setSystemTime(new Date(Date.UTC(2030, 0, 1, 0, n)));
    minutes(0);
    for (let i = 0; i < 60; i++) await attempt(`u${i}@example.test`);
    minutes(10);
    for (let i = 0; i < 10; i++) expect((await attempt(EMAIL)).status).toBe(429);
    // The IP's window has ended. Had those been counted, the email's would still be full.
    minutes(15);
    expect((await attempt(EMAIL)).status).toBe(400);
  });

  test('a window ends and the count starts again', () => {
    vi.useFakeTimers();
    const limit = rateLimit({ windowMs: 1000, max: 2, key: () => 'k' });
    const run = () => {
      let error: unknown;
      limit({} as never, { set: () => {} } as never, (e?: unknown) => (error = e));
      return error;
    };
    expect(run()).toBeUndefined();
    expect(run()).toBeUndefined();
    expect(run()).toMatchObject({ status: 429 });
    vi.advanceTimersByTime(1000);
    expect(run()).toBeUndefined();
  });
});

describe('account deletion', () => {
  async function seed(userId: string): Promise<void> {
    await db.asUser(userId, async (q) => {
      const documentId = randomUUID();
      const conversationId = randomUUID();
      await q.query(
        `insert into documents (id, user_id, name, kind, file, size) values ($1, $2, 'a.txt', 'txt', ''::bytea, 0)`,
        [documentId, userId],
      );
      await q.query(
        `insert into chunks (document_id, user_id, ordinal, char_start, char_end, blocks, text) values ($1, $2, 0, 0, 1, '[]', 'x')`,
        [documentId, userId],
      );
      await q.query('insert into conversations (id, user_id) values ($1, $2)', [conversationId, userId]);
      await q.query(`insert into messages (conversation_id, user_id, role, content) values ($1, $2, 'user', 'x')`, [
        conversationId,
        userId,
      ]);
    });
  }
  const remove = (cookie: string, body: object) =>
    request(app).delete('/api/auth/account').set('Cookie', cookie).send(body);
  const OWNED = ['documents', 'chunks', 'conversations', 'messages', 'sessions'];

  test('requires a session', async () => {
    expect((await request(app).delete('/api/auth/account').send({ password: PASSWORD })).status).toBe(401);
  });

  test.each([
    ['no password', {}, 400],
    ['the wrong password', { password: 'wrong password!' }, 403],
  ])('with %s nothing is removed', async (_label, body, status) => {
    const res = await signup();
    await seed(res.body.id);
    expect((await remove(cookieOf(res), body)).status).toBe(status);
    expect(await count('users')).toBe(1);
    for (const table of OWNED) expect(await count(table), table).toBe(1);
  });

  test('removes the user and everything they own, and nothing of anyone else', async () => {
    const mine = await signup();
    const theirs = await signup('other@example.test');
    await login(); // a second session
    await seed(mine.body.id);
    await seed(theirs.body.id);

    const res = await remove(cookieOf(mine), { password: PASSWORD });

    expect(res.status).toBe(204);
    expect(setCookie(res)).toMatch(/^sid=;/);
    expect((await me(cookieOf(mine))).status).toBe(401);
    expect((await login()).status).toBe(401);
    for (const table of OWNED) {
      expect(await count(table, mine.body.id), table).toBe(0);
      expect(await count(table, theirs.body.id), table).toBe(1);
    }
    expect(await count('users')).toBe(1);
  });

  test('password guesses are limited', async () => {
    const cookie = cookieOf(await signup());
    for (let i = 0; i < 10; i++) await remove(cookie, { password: 'wrong password!' });
    expect((await remove(cookie, { password: PASSWORD })).status).toBe(429);
    expect(await count('users')).toBe(1);
  });
});
