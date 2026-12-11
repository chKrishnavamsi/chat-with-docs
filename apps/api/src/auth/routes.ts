import { randomBytes } from 'node:crypto';
import { deleteAccountSchema, loginSchema, signupSchema, type UserDto } from '@cwyd/shared';
import { Router, type CookieOptions, type Response } from 'express';
import type { Config } from '../config.js';
import type { Db } from '../db/db.js';
import { rateLimit } from './limits.js';
import type { Mailer } from './mailer.js';
import { hashToken, HttpError, requireUser, SESSION_COOKIE, SESSION_DAYS, sessionToken } from './middleware.js';
import { parse } from './parse.js';
import { hashPassword, verifyPassword } from './passwords.js';
import { verification } from './verify.js';

const MINUTE = 60_000;

// Passwords are hashed and checked outside transactions: scrypt is slow and PGlite has one connection.
/** With a mailer, sign-up needs the code that is mailed; without one the account is made at once. */
export function authRouter(db: Db, config: Config, mailer?: Mailer): Router {
  const router = Router();
  const signedIn = requireUser(db);
  const cookie: CookieOptions = { httpOnly: true, sameSite: 'lax', secure: config.secureCookies, path: '/' };
  // Checked for unknown emails, so that they take as long as a wrong password.
  const decoy = hashPassword(randomBytes(32).toString('base64'));

  const signupLimit = rateLimit({ windowMs: 60 * MINUTE, max: 5, key: (req) => req.ip ?? '' });
  // First in line: it caps the hashing one client can ask for and the keys it can add below.
  const loginIpLimit = rateLimit({ windowMs: 15 * MINUTE, max: 60, key: (req) => req.ip ?? '' });
  const loginLimit = rateLimit({
    windowMs: 15 * MINUTE,
    max: 10,
    key: (req) => `${req.ip} ${String(req.body?.email).trim().toLowerCase().slice(0, 254)}`,
  });
  // A stolen session must not allow unlimited password guesses.
  const deleteLimit = rateLimit({ windowMs: 15 * MINUTE, max: 10, key: (req) => req.userId });

  async function startSession(res: Response, userId: string): Promise<void> {
    const token = randomBytes(32).toString('base64url');
    await db.asSystem(async (q) => {
      await q.query('DELETE FROM sessions WHERE expires_at <= now()');
      await q.query(
        `INSERT INTO sessions (token_hash, user_id, expires_at) VALUES ($1, $2, now() + make_interval(days => $3))`,
        [hashToken(token), userId, SESSION_DAYS],
      );
    });
    res.cookie(SESSION_COOKIE, token, { ...cookie, maxAge: SESSION_DAYS * 24 * 60 * MINUTE });
  }

  const verify = mailer && verification(db, config, mailer, startSession);
  if (verify) router.use(verify.router);

  router.post('/signup', signupLimit, async (req, res) => {
    const { email, password } = parse(signupSchema, req.body);
    const hash = await hashPassword(password);
    if (verify) return void res.status(202).json(await verify.begin(res, email, hash));
    const created = await db.asSystem((q) =>
      q.query<UserDto>(
        'INSERT INTO users (email, password_hash) VALUES ($1, $2) ON CONFLICT (email) DO NOTHING RETURNING id, email',
        [email, hash],
      ),
    );
    const user = created.rows[0];
    if (!user) throw new HttpError(409, 'email_taken', 'An account with this email already exists.');
    await startSession(res, user.id);
    res.status(201).json(user);
  });

  router.post('/login', loginIpLimit, loginLimit, async (req, res) => {
    const { email, password } = parse(loginSchema, req.body);
    const found = await db.asSystem((q) =>
      q.query<UserDto & { password_hash: string }>('SELECT id, email, password_hash FROM users WHERE email = $1', [email]),
    );
    const user = found.rows[0];
    const matches = await verifyPassword(password, user?.password_hash ?? (await decoy));
    if (!user || !matches) throw new HttpError(401, 'invalid_credentials', 'Wrong email or password.');
    await startSession(res, user.id);
    res.json({ id: user.id, email: user.email } satisfies UserDto);
  });

  router.post('/logout', async (req, res) => {
    const token = sessionToken(req);
    if (token) await db.asSystem((q) => q.query('DELETE FROM sessions WHERE token_hash = $1', [hashToken(token)]));
    res.clearCookie(SESSION_COOKIE, cookie).status(204).end();
  });

  router.get('/me', signedIn, async (req, res) => {
    const found = await db.asSystem((q) => q.query<UserDto>('SELECT id, email FROM users WHERE id = $1', [req.userId]));
    // Told only where there is something to say about where documents go.
    const { llmProvider } = config;
    const notice = llmProvider === 'gemini' || llmProvider === 'groq' ? { llmProvider } : {};
    res.json({ ...found.rows[0]!, ...notice } satisfies UserDto);
  });

  router.delete('/account', signedIn, deleteLimit, async (req, res) => {
    const { password } = parse(deleteAccountSchema, req.body);
    const found = await db.asSystem((q) =>
      q.query<{ password_hash: string }>('SELECT password_hash FROM users WHERE id = $1', [req.userId]),
    );
    // Not 401: the session is still good, and the client must not sign the user out.
    if (!(await verifyPassword(password, found.rows[0]?.password_hash ?? (await decoy)))) {
      throw new HttpError(403, 'wrong_password', 'That password is not correct.');
    }
    // Everything the user owns hangs off this row with ON DELETE CASCADE.
    await db.asSystem(async (q) => {
      await q.query('DELETE FROM pending_signups WHERE email = (SELECT email FROM users WHERE id = $1)', [req.userId]);
      await q.query('DELETE FROM users WHERE id = $1', [req.userId]);
    });
    res.clearCookie(SESSION_COOKIE, cookie).status(204).end();
  });

  return router;
}
