import { createHash } from 'node:crypto';
import type { ErrorRequestHandler, Request, RequestHandler } from 'express';
import type { Db } from '../db/db.js';

declare global {
  namespace Express {
    interface Request {
      /** Set by requireUser; only read it in routes behind that middleware. */
      userId: string;
    }
  }
}

/** An error whose message is meant for the client. */
export class HttpError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
    /** Extra fields for the client, such as which document is in the way. */
    readonly details?: Record<string, string>,
  ) {
    super(message);
  }
}

export const SESSION_COOKIE = 'sid';
export const SESSION_DAYS = 7;

/** Only this hash is stored, so a copy of the database holds no usable session. */
export const hashToken = (token: string): string => createHash('sha256').update(token).digest('hex');

export function sessionToken(req: Request): string | undefined {
  for (const part of (req.headers.cookie ?? '').split(';')) {
    const [name, value] = part.split('=');
    // Tokens are base64url, so there is nothing to decode.
    if (name?.trim() === SESSION_COOKIE && value) return value.trim();
  }
  return undefined;
}

export function requireUser(db: Db): RequestHandler {
  return async (req, _res, next) => {
    const token = sessionToken(req);
    const userId =
      token &&
      (await db.asSystem(async (q) => {
        const found = await q.query<{ user_id: string }>(
          'SELECT user_id FROM sessions WHERE token_hash = $1 AND expires_at > now()',
          [hashToken(token)],
        );
        return found.rows[0]?.user_id;
      }));
    if (!userId) throw new HttpError(401, 'unauthenticated', 'Please sign in.');
    req.userId = userId;
    next();
  };
}

export function securityHeaders(): RequestHandler {
  const headers: Record<string, string> = {
    // Inline script and style are what the Next static export needs. Everything else is same
    // origin, so text from a document cannot make the page load or send anything elsewhere.
    'Content-Security-Policy': [
      "default-src 'self'",
      "script-src 'self' 'unsafe-inline'",
      "style-src 'self' 'unsafe-inline'",
      "img-src 'self' data:",
      "connect-src 'self'",
      "frame-src 'self'",
      "frame-ancestors 'self'",
      // Neither falls back to default-src.
      "base-uri 'self'",
      "form-action 'self'",
    ].join('; '),
    'X-Frame-Options': 'SAMEORIGIN',
    'X-Content-Type-Options': 'nosniff',
    'Referrer-Policy': 'same-origin',
  };
  return (_req, res, next) => {
    res.set(headers);
    next();
  };
}

/**
 * Refuses state-changing requests sent by another site's page. Browsers always name the origin of
 * such a request; clients that send none are not browsers and carry no one else's cookie.
 */
export const sameOrigin: RequestHandler = (req, _res, next) => {
  const origin = req.get('origin');
  if (['GET', 'HEAD', 'OPTIONS'].includes(req.method) || origin === undefined) return next();
  // Hosts, not schemes: behind a TLS proxy without TRUST_PROXY this process sees plain http.
  // req.host honours X-Forwarded-Host only from a trusted proxy.
  if (URL.canParse(origin) && new URL(origin).host === req.host) return next();
  throw new HttpError(403, 'foreign_origin', 'This request came from another site.');
};

export const errorHandler: ErrorRequestHandler = (error, req, res, next) => {
  if (res.headersSent) return next(error);
  const send = (status: number, code: string, message: string, details?: Record<string, string>) =>
    res.status(status).json({ error: { ...details, code, message } });
  if (error instanceof HttpError) return send(error.status, error.code, error.message, error.details);
  // body-parser and friends: the request was at fault. Their messages can quote it, so ours.
  const status: unknown = error?.status;
  if (typeof status === 'number' && status >= 400 && status < 500) {
    return send(status, 'bad_request', 'The request could not be read.');
  }
  // Error messages can quote row values or request data, so only the type, code and stack.
  const frames = String(error?.stack ?? '')
    .split('\n')
    .filter((line) => line.startsWith('    at '));
  const summary = `${req.method} ${req.baseUrl}${req.path} failed: ${error?.name} ${error?.code ?? ''}`;
  console.error([summary, ...frames].join('\n'));
  return send(500, 'internal', 'Something went wrong. Please try again.');
};
