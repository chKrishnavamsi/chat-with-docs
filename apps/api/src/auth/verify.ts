// Sign-up with an emailed one-time code. Nothing is an account, and nobody is signed in, until the
// code is entered. Each sign-up is its own record, found only with the token its browser was given,
// so a second sign-up for an address cannot change the password behind someone else's code.
import { createHmac, randomBytes, randomInt, timingSafeEqual } from 'node:crypto';
import { resendSchema, verifySchema, type PendingSignupDto, type UserDto } from '@cwyd/shared';
import { Router, type Response } from 'express';
import type { Config } from '../config.js';
import type { Db } from '../db/db.js';
import { rateLimit, windowCounter } from './limits.js';
import type { Mail, Mailer } from './mailer.js';
import { hashToken, HttpError } from './middleware.js';
import { parse } from './parse.js';

const MINUTE = 60_000;
const CODE_MINUTES = 10;
const ATTEMPTS = 5;
const COOLDOWN_SECONDS = 60;

/** Keyed with the sign-up's token, which is not stored: a copy of the database cannot try codes. */
const hashCode = (token: string, code: string) => createHmac('sha256', token).update(code).digest('hex');
const newCode = () => String(randomInt(1_000_000)).padStart(6, '0');

const codeMail = (to: string, code: string): Mail => ({
  to,
  subject: 'Your sign-up code',
  text:
    `Your code for Chat With Your Documents is ${code}\n\n` +
    `It works once, for ${CODE_MINUTES} minutes. If you did not try to sign up, ignore this mail: ` +
    'no account is made without the code.\n',
});
const takenMail = (to: string): Mail => ({
  to,
  subject: 'You already have an account',
  text:
    'Someone, perhaps you, tried to sign up to Chat With Your Documents with this address. You already ' +
    'have an account, so nothing was changed. Sign in with your existing password.\n',
});

/** An expired code can still be replaced for an hour; after that its record goes. */
export async function purgePending(db: Db): Promise<void> {
  await db.asSystem((q) => q.query(`DELETE FROM pending_signups WHERE expires_at <= now() - interval '1 hour'`));
}

const gone = () => new HttpError(410, 'signup_expired', 'This sign-up has expired. Please start again.');
const dead = () => new HttpError(410, 'code_dead', 'Too many wrong codes. Ask for a new one.');

export function verification(
  db: Db,
  config: Config,
  mailer: Mailer,
  startSession: (res: Response, userId: string) => Promise<void>,
) {
  // However many clients ask, one inbox gets this much, and can be guessed at this much.
  const mailsTo = windowCounter({ windowMs: 60 * MINUTE, max: 5 });
  const guessesFor = windowCounter({ windowMs: 60 * MINUTE, max: 20 });

  function limit(res: Response, take: (key: string) => number, email: string): void {
    const wait = take(email);
    if (!wait) return;
    res.set('Retry-After', String(wait));
    throw new HttpError(429, 'rate_limited', 'Too many attempts for this address. Please wait and try again.');
  }

  /** Mails the code, or tells the owner of an existing account instead. The caller cannot tell which. */
  async function mail(email: string, code: string): Promise<void> {
    const taken = await db.asSystem(async (q) => {
      const day = await q.query(
        `INSERT INTO mail_daily (day, sent) VALUES (current_date, 1)
         ON CONFLICT (day) DO UPDATE SET sent = mail_daily.sent + 1 WHERE mail_daily.sent < $1
         RETURNING sent`,
        [config.maxMailsPerDay],
      );
      if (!day.rows.length) {
        throw new HttpError(429, 'mail_limit', 'No more codes can be sent today. Please try again tomorrow.');
      }
      return (await q.query('SELECT 1 FROM users WHERE email = $1', [email])).rows.length > 0;
    });
    try {
      await mailer.send(taken ? takenMail(email) : codeMail(email, code));
    } catch (error) {
      // The message can quote the address or the mail, so only the kind of failure is logged.
      const { code: kind, responseCode } = error as { code?: string; responseCode?: number };
      console.error(`mail not sent: ${kind ?? ''} ${responseCode ?? ''}`);
      throw new HttpError(502, 'mail_failed', 'The email could not be sent. Check the address and try again later.');
    }
  }

  /** The record is written after the mail has gone, so a failure leaves nothing behind. */
  async function begin(res: Response, email: string, passwordHash: string): Promise<PendingSignupDto> {
    limit(res, mailsTo, email);
    await purgePending(db);
    const pending = randomBytes(32).toString('base64url');
    const code = newCode();
    await mail(email, code);
    await db.asSystem((q) =>
      q.query(
        `INSERT INTO pending_signups (token_hash, email, password_hash, code_hash, expires_at)
         VALUES ($1, $2, $3, $4, now() + make_interval(mins => $5))`,
        [hashToken(pending), email, passwordHash, hashCode(pending, code), CODE_MINUTES],
      ),
    );
    return { pending, resendAfter: COOLDOWN_SECONDS };
  }

  const router = Router();
  const resendIpLimit = rateLimit({ windowMs: 60 * MINUTE, max: 10, key: (req) => req.ip ?? '' });
  const verifyIpLimit = rateLimit({ windowMs: 15 * MINUTE, max: 30, key: (req) => req.ip ?? '' });

  router.post('/resend', resendIpLimit, async (req, res) => {
    const { pending } = parse(resendSchema, req.body);
    const id = hashToken(pending);
    await purgePending(db);
    // The cooldown is claimed before sending, so that two requests cannot both send.
    const claim = await db.asSystem(async (q) => {
      const found = await q.query<{ email: string; sent_at: string; wait: number }>(
        `SELECT email, sent_at::text AS sent_at,
                ceil(extract(epoch FROM sent_at + make_interval(secs => $2) - now()))::int AS wait
         FROM pending_signups WHERE token_hash = $1 FOR UPDATE`,
        [id, COOLDOWN_SECONDS],
      );
      const row = found.rows[0];
      if (row && row.wait <= 0) await q.query('UPDATE pending_signups SET sent_at = now() WHERE token_hash = $1', [id]);
      return row;
    });
    if (!claim) throw gone();
    if (claim.wait > 0) {
      res.set('Retry-After', String(claim.wait));
      throw new HttpError(429, 'resend_too_soon', 'Please wait a minute before asking for another code.');
    }
    const code = newCode();
    try {
      limit(res, mailsTo, claim.email);
      await mail(claim.email, code);
    } catch (error) {
      // Nothing was sent: the old code stays, and so does the right to ask again.
      await db.asSystem((q) =>
        q.query('UPDATE pending_signups SET sent_at = $2::timestamptz WHERE token_hash = $1', [id, claim.sent_at]),
      );
      throw error;
    }
    await db.asSystem((q) =>
      q.query(
        `UPDATE pending_signups SET code_hash = $2, attempts = 0, expires_at = now() + make_interval(mins => $3)
         WHERE token_hash = $1`,
        [id, hashCode(pending, code), CODE_MINUTES],
      ),
    );
    res.status(202).json({ resendAfter: COOLDOWN_SECONDS });
  });

  router.post('/verify', verifyIpLimit, async (req, res) => {
    const { pending, code } = parse(verifySchema, req.body);
    const id = hashToken(pending);
    await purgePending(db);
    const found = await db.asSystem((q) =>
      q.query<{ email: string }>('SELECT email FROM pending_signups WHERE token_hash = $1', [id]),
    );
    if (!found.rows[0]) throw gone();
    limit(res, guessesFor, found.rows[0].email);

    // One transaction: the attempt is counted, and the code used up, before another request can look.
    // Failures are returned rather than thrown, so that the count is not rolled back.
    const outcome = await db.asSystem(async (q): Promise<UserDto | HttpError> => {
      const tried = await q.query<{ email: string; password_hash: string; code_hash: string; attempts: number }>(
        `UPDATE pending_signups SET attempts = attempts + 1
         WHERE token_hash = $1 AND attempts < $2 AND expires_at > now()
         RETURNING email, password_hash, code_hash, attempts`,
        [id, ATTEMPTS],
      );
      const row = tried.rows[0];
      if (!row) {
        const left = await q.query<{ attempts: number }>('SELECT attempts FROM pending_signups WHERE token_hash = $1', [id]);
        if (!left.rows[0]) return gone();
        if (left.rows[0].attempts >= ATTEMPTS) return dead();
        return new HttpError(410, 'code_expired', 'That code has expired. Ask for a new one.');
      }
      if (!timingSafeEqual(Buffer.from(hashCode(pending, code), 'hex'), Buffer.from(row.code_hash, 'hex'))) {
        if (row.attempts >= ATTEMPTS) return dead();
        return new HttpError(400, 'wrong_code', 'That code is not right. Check the latest mail and try again.');
      }
      await q.query('DELETE FROM pending_signups WHERE token_hash = $1', [id]);
      const created = await q.query<UserDto>(
        'INSERT INTO users (email, password_hash) VALUES ($1, $2) ON CONFLICT (email) DO NOTHING RETURNING id, email',
        [row.email, row.password_hash],
      );
      // Only reachable with a code that reached the inbox, so this tells a stranger nothing.
      return created.rows[0] ?? new HttpError(409, 'email_taken', 'An account with this email already exists. Sign in.');
    });
    if (outcome instanceof HttpError) throw outcome;
    await startSession(res, outcome.id);
    res.status(201).json(outcome);
  });

  return { begin, router };
}
