// Sign-up with an emailed one-time code. The mailer is a fake: no network, no credentials.
import type { Express } from 'express';
import request from 'supertest';
import { afterAll, beforeAll, beforeEach, describe, expect, test, vi } from 'vitest';
import { createApp } from '../src/app.js';
import { loadConfig } from '../src/config.js';
import { createDb, type Db } from '../src/db/db.js';
import { codeIn, fakeMailer } from './fakes.js';

const EMAIL = 'ada@example.test';
const PASSWORD = 'correct horse battery';
const OTHER = 'another long password';
const ON = { SMTP_HOST: 'smtp.example.test', SMTP_USER: 'app@example.test', SMTP_PASS: 'not-a-real-pass' };

let db: Db;
let app: Express;
let mail: ReturnType<typeof fakeMailer>;

// A new app per test: rate limit counters start empty.
const appWith = (env: NodeJS.ProcessEnv = {}) =>
  createApp({ db, config: loadConfig({ ...ON, ...env }), mailer: mail });

beforeAll(async () => {
  db = await createDb({});
}, 60_000);
afterAll(async () => {
  await db.close();
});
beforeEach(async () => {
  await db.asSystem(async (q) => {
    await q.query('delete from users');
    await q.query('delete from pending_signups');
    await q.query('delete from mail_daily');
  });
  mail = fakeMailer();
  app = appWith();
});

const post = (route: string, body: object, target = app) => request(target).post(`/api/auth/${route}`).send(body);
const signup = (email = EMAIL, password = PASSWORD, target = app) => post('signup', { email, password }, target);
const verify = (pending: string, code: string, target = app) => post('verify', { pending, code }, target);
const resend = (pending: string, target = app) => post('resend', { pending }, target);
const login = (email = EMAIL, password = PASSWORD) => post('login', { email, password });
const wrong = (code: string) => String((Number(code) + 1) % 1_000_000).padStart(6, '0');

async function rows<T = any>(sql: string): Promise<T[]> {
  return db.asSystem(async (q) => (await q.query<T>(sql)).rows);
}
const count = async (table: string) => (await rows<{ n: number }>(`select count(*)::int n from ${table}`))[0]!.n;
const cooldownOver = () => db.asSystem((q) => q.query(`update pending_signups set sent_at = now() - interval '61 seconds'`));

/** A signed-up but not yet verified visitor. */
async function begin(email = EMAIL, password = PASSWORD, target = app) {
  const res = await signup(email, password, target);
  expect(res.status).toBe(202);
  return { pending: res.body.pending as string, code: codeIn(mail.sent.at(-1)) };
}
/** An account that already exists. */
async function register(email = EMAIL, password = PASSWORD) {
  const { pending, code } = await begin(email, password);
  expect((await verify(pending, code)).status).toBe(201);
  mail.sent.length = 0;
}

describe('with verification off', () => {
  test('sign-up makes the account at once and there is no code route', async () => {
    const off = createApp({ db, config: loadConfig({}), mailer: mail });
    expect((await signup(EMAIL, PASSWORD, off)).status).toBe(201);
    expect(mail.sent).toEqual([]);
    expect((await verify('x'.repeat(43), '123456', off)).status).toBe(404);
    expect((await resend('x'.repeat(43), off)).status).toBe(404);
  });
});

describe('sign up with a code', () => {
  test('no account and no session until the right code is entered', async () => {
    const res = await signup('  Ada@Example.TEST ');
    expect(res.status).toBe(202);
    expect(res.body).toEqual({ pending: expect.any(String), resendAfter: 60 });
    expect(res.headers['set-cookie']).toBeUndefined();
    expect(await count('users')).toBe(0);
    expect(await count('sessions')).toBe(0);
    expect((await login()).status).toBe(401);
    expect(mail.sent).toEqual([{ to: EMAIL, subject: expect.any(String), text: expect.stringContaining('10 minutes') }]);

    const done = await verify(res.body.pending, codeIn(mail.sent[0]));
    expect(done.status).toBe(201);
    expect(done.body).toEqual({ id: expect.any(String), email: EMAIL });
    const cookie = (done.headers['set-cookie'] as unknown as string[])[0]!.split(';')[0]!;
    expect((await request(app).get('/api/auth/me').set('Cookie', cookie)).body).toEqual(done.body);
    expect((await login()).status).toBe(200);
    expect(await count('pending_signups')).toBe(0);
  });

  test('neither the code, the password nor the token is stored as it is', async () => {
    const { pending, code } = await begin();
    const stored = JSON.stringify(await rows('select * from pending_signups'));
    expect(stored).not.toContain(PASSWORD);
    expect(stored).not.toContain(pending);
    expect(stored).not.toMatch(new RegExp(`"${code}"`));
    expect((await rows('select code_hash from pending_signups'))[0].code_hash).toMatch(/^[0-9a-f]{64}$/);
  });

  test('the restricted database role cannot read pending sign-ups', async () => {
    await begin();
    await expect(
      db.asUser('00000000-0000-0000-0000-000000000000', (q) => q.query('select * from pending_signups')),
    ).rejects.toThrow();
  });

  test('a code works once', async () => {
    const { pending, code } = await begin();
    await verify(pending, code);
    const again = await verify(pending, code);
    expect(again.status).toBe(410);
    expect(again.body.error.code).toBe('signup_expired');
  });

  test('two verifications at once make one account', async () => {
    const { pending, code } = await begin();
    const results = await Promise.all([verify(pending, code), verify(pending, code)]);
    expect(results.map((r) => r.status).sort()).toEqual([201, 410]);
    expect(await count('users')).toBe(1);
    expect(await count('sessions')).toBe(1);
  });

  test('two pending sign-ups for one address, verified at once, make one account', async () => {
    const one = await begin();
    const two = await begin(EMAIL, OTHER);
    const results = await Promise.all([verify(one.pending, one.code), verify(two.pending, two.code)]);
    expect(results.map((r) => r.status).sort()).toEqual([201, 409]);
    expect(await count('users')).toBe(1);
  });

  test('a second sign-up for the address cannot take over the first', async () => {
    const mine = await begin(EMAIL, PASSWORD);
    const theirs = await begin(EMAIL, OTHER);
    // Their mail landed in my inbox; their code does not open my sign-up, nor mine theirs.
    if (mine.code !== theirs.code) {
      expect((await verify(mine.pending, theirs.code)).status).toBe(400);
      expect((await verify(theirs.pending, mine.code)).status).toBe(400);
    }
    expect((await verify(mine.pending, mine.code)).status).toBe(201);
    expect((await login(EMAIL, PASSWORD)).status).toBe(200);
    expect((await login(EMAIL, OTHER)).status).toBe(401);
  });

  test('five wrong codes kill the code, even for the right one', async () => {
    const { pending, code } = await begin();
    for (let i = 0; i < 4; i++) {
      const res = await verify(pending, wrong(code));
      expect(res.status).toBe(400);
      expect(res.body.error.code).toBe('wrong_code');
    }
    expect((await verify(pending, wrong(code))).body.error.code).toBe('code_dead');
    const res = await verify(pending, code);
    expect(res.status).toBe(410);
    expect(res.body.error.code).toBe('code_dead');
    expect(await count('users')).toBe(0);
  });

  test('a code expires after 10 minutes and a new one can be sent', async () => {
    const { pending, code } = await begin();
    const left = await rows(
      `select expires_at between now() + interval '9 minutes' and now() + interval '10 minutes' as ok from pending_signups`,
    );
    expect(left).toEqual([{ ok: true }]);
    await db.asSystem((q) => q.query(`update pending_signups set expires_at = now() - interval '1 second'`));
    expect((await verify(pending, code)).body.error.code).toBe('code_expired');
    await cooldownOver();
    expect((await resend(pending)).status).toBe(202);
    expect((await verify(pending, codeIn(mail.sent.at(-1)))).status).toBe(201);
  });

  test('long expired sign-ups are removed', async () => {
    await begin();
    await db.asSystem((q) => q.query(`update pending_signups set expires_at = now() - interval '61 minutes'`));
    await begin('other@example.test');
    expect(await rows('select email from pending_signups')).toEqual([{ email: 'other@example.test' }]);
  });

  test.each([
    ['no code', { pending: 'x'.repeat(43) }],
    ['a short code', { pending: 'x'.repeat(43), code: '12345' }],
    ['letters', { pending: 'x'.repeat(43), code: 'abcdef' }],
    ['no token', { code: '123456' }],
  ])('%s is 400', async (_label, body) => {
    const res = await post('verify', body);
    expect(res.status).toBe(400);
    expect(res.body.error.code).toBe('invalid_input');
  });

  test('a code typed with spaces is accepted', async () => {
    const { pending, code } = await begin();
    expect((await verify(pending, ` ${code.slice(0, 3)} ${code.slice(3)} `)).status).toBe(201);
  });
});

describe('resend', () => {
  test('waits 60 seconds, then replaces the code and its attempts', async () => {
    const first = await begin();
    const early = await resend(first.pending);
    expect(early.status).toBe(429);
    expect(early.body.error.code).toBe('resend_too_soon');
    expect(Number(early.headers['retry-after'])).toBeGreaterThan(0);
    expect(mail.sent).toHaveLength(1);

    for (let i = 0; i < 5; i++) await verify(first.pending, wrong(first.code));
    await cooldownOver();
    const res = await resend(first.pending);
    expect(res.status).toBe(202);
    expect(res.body).toEqual({ resendAfter: 60 });
    const code = codeIn(mail.sent.at(-1));
    if (code !== first.code) expect((await verify(first.pending, first.code)).status).toBe(400);
    expect((await verify(first.pending, code)).status).toBe(201);
  });

  test('two requests at once send one mail', async () => {
    const { pending } = await begin();
    await cooldownOver();
    const results = await Promise.all([resend(pending), resend(pending)]);
    expect(results.map((r) => r.status).sort()).toEqual([202, 429]);
    expect(mail.sent).toHaveLength(2);
  });

  test('an unknown sign-up says to start again', async () => {
    const res = await resend('x'.repeat(43));
    expect(res.status).toBe(410);
    expect(res.body.error.code).toBe('signup_expired');
  });
});

describe('an address that already has an account', () => {
  test('looks the same to the visitor; the owner is told by mail', async () => {
    await register();
    const res = await signup(EMAIL, OTHER);
    expect(res.status).toBe(202);
    expect(res.body).toEqual({ pending: expect.any(String), resendAfter: 60 });
    expect(mail.sent).toHaveLength(1);
    expect(mail.sent[0]!.to).toBe(EMAIL);
    expect(mail.sent[0]!.text).toMatch(/already have an account/i);
    expect(mail.sent[0]!.text).not.toMatch(/\d{6}/);

    const guess = await verify(res.body.pending, '123456');
    expect([guess.status, guess.body.error.code]).toEqual([400, 'wrong_code']);
    expect((await resend(res.body.pending)).body.error.code).toBe('resend_too_soon');
    await cooldownOver();
    expect((await resend(res.body.pending)).status).toBe(202);
    expect(mail.sent[1]!.text).toMatch(/already have an account/i);
    // The account is untouched.
    expect((await login(EMAIL, PASSWORD)).status).toBe(200);
    expect((await login(EMAIL, OTHER)).status).toBe(401);
  });

  test('an account made before verification was turned on still signs in', async () => {
    await signup(EMAIL, PASSWORD, createApp({ db, config: loadConfig({}) }));
    expect((await login()).status).toBe(200);
  });

  test('deleting an account leaves no pending sign-up behind', async () => {
    await register();
    await signup(EMAIL, OTHER);
    await begin('other@example.test');
    const signedIn = await login();
    const cookie = (signedIn.headers['set-cookie'] as unknown as string[])[0]!.split(';')[0]!;
    const res = await request(app).delete('/api/auth/account').set('Cookie', cookie).send({ password: PASSWORD });
    expect(res.status).toBe(204);
    expect(await rows('select email from pending_signups')).toEqual([{ email: 'other@example.test' }]);
  });
});

describe('sending is limited', () => {
  const behindProxy = () => appWith({ TRUST_PROXY: '1' });
  const from = (ip: string, route: string, body: object, target: Express) =>
    post(route, body, target).set('X-Forwarded-For', ip);

  test('5 mails an hour to one address, whoever asks and whatever it is called', async () => {
    const target = behindProxy();
    for (let i = 0; i < 5; i++) {
      const res = await from(`10.0.0.${i}`, 'signup', { email: EMAIL, password: PASSWORD }, target);
      expect(res.status).toBe(202);
    }
    const res = await from('10.0.0.9', 'signup', { email: 'ADA@example.test', password: PASSWORD }, target);
    expect(res.status).toBe(429);
    expect(Number(res.headers['retry-after'])).toBeGreaterThan(0);
    expect(mail.sent).toHaveLength(5);
  });

  test('resends count towards the address limit', async () => {
    const { pending } = await begin();
    for (let i = 0; i < 4; i++) {
      await cooldownOver();
      expect((await resend(pending)).status).toBe(202);
    }
    await cooldownOver();
    expect((await resend(pending)).body.error.code).toBe('rate_limited');
    expect(mail.sent).toHaveLength(5);
  });

  test('one client can ask for only 10 resends an hour', async () => {
    for (let i = 0; i < 10; i++) expect((await resend('x'.repeat(43))).status).toBe(410);
    expect((await resend('x'.repeat(43))).status).toBe(429);
  });

  test('one client can try only 30 codes in 15 minutes', async () => {
    for (let i = 0; i < 30; i++) expect((await verify('x'.repeat(43), '123456')).status).toBe(410);
    expect((await verify('x'.repeat(43), '123456')).status).toBe(429);
  });

  test('one address can be guessed at only 20 times an hour, whoever asks', async () => {
    const target = behindProxy();
    const ids: string[] = [];
    for (let i = 0; i < 5; i++) {
      ids.push((await from(`10.1.0.${i}`, 'signup', { email: EMAIL, password: PASSWORD }, target)).body.pending);
    }
    await db.asSystem((q) => q.query('update pending_signups set code_hash = $1', ['0'.repeat(64)]));
    for (let i = 0; i < 20; i++) {
      const res = await from(`10.2.0.${i}`, 'verify', { pending: ids[i % 5], code: '123456' }, target);
      expect(res.body.error.code).not.toBe('rate_limited');
    }
    const res = await from('10.2.0.99', 'verify', { pending: ids[0], code: '123456' }, target);
    expect(res.status).toBe(429);
  });

  test('a daily cap on all mail, which a restart does not reset', async () => {
    const capped = () => appWith({ MAX_MAILS_PER_DAY: '2' });
    const target = capped();
    await begin('a@example.test', PASSWORD, target);
    const second = await begin('b@example.test', PASSWORD, target);
    const res = await signup('c@example.test', PASSWORD, capped());
    expect(res.status).toBe(429);
    expect(res.body.error.code).toBe('mail_limit');
    await cooldownOver();
    expect((await resend(second.pending, capped())).body.error.code).toBe('mail_limit');
    expect(mail.sent).toHaveLength(2);
    // A code already sent still works.
    expect((await verify(second.pending, second.code, capped())).status).toBe(201);
  });
});

describe('when the mail cannot be sent', () => {
  test('sign-up says so, keeps nothing, can be tried again, and logs no secrets', async () => {
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});
    mail.failing = true;
    const res = await signup();
    expect(res.status).toBe(502);
    expect(res.body.error.code).toBe('mail_failed');
    expect(res.text).not.toMatch(/EAUTH|535/);
    expect(await count('pending_signups')).toBe(0);
    const logged = log.mock.calls.flat().join('\n');
    expect(logged).toContain('EAUTH');
    expect(logged).not.toMatch(/\d{6}/);
    expect(logged).not.toContain(PASSWORD);
    expect(logged).not.toContain(EMAIL);
    expect(logged).not.toContain(ON.SMTP_PASS);
    log.mockRestore();
    mail.failing = false;
    expect((await signup()).status).toBe(202);
  });

  test('a failed resend leaves the old code working and can be tried again at once', async () => {
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});
    const first = await begin();
    await cooldownOver();
    mail.failing = true;
    expect((await resend(first.pending)).body.error.code).toBe('mail_failed');
    mail.failing = false;
    expect((await resend(first.pending)).status).toBe(202);
    log.mockRestore();

    const other = await begin('b@example.test');
    await cooldownOver();
    const quiet = vi.spyOn(console, 'error').mockImplementation(() => {});
    mail.failing = true;
    await resend(other.pending);
    quiet.mockRestore();
    expect((await verify(other.pending, other.code)).status).toBe(201);
  });
});
