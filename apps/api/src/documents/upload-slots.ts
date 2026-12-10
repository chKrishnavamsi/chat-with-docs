import type { RequestHandler } from 'express';
import { HttpError } from '../auth/middleware.js';

const RETRY_SECONDS = 5;

/**
 * Limits uploads in flight. Each one is held in memory until it is stored, so without this a burst
 * of large files could exhaust the server. Goes before whatever reads the body.
 */
export function uploadSlots(limits: { total: number; perUser: number }): RequestHandler {
  const held = new Map<string, number>();
  let total = 0;
  return (req, res, next) => {
    // The connection went while the request was being authenticated: close will not fire again.
    if (res.closed) return;
    const mine = held.get(req.userId) ?? 0;
    if (total >= limits.total || mine >= limits.perUser) {
      res.set('Retry-After', String(RETRY_SECONDS));
      return next(new HttpError(429, 'too_many_uploads', 'Other uploads are still in progress. Please try again shortly.'));
    }
    total += 1;
    held.set(req.userId, mine + 1);
    res.once('close', () => {
      total -= 1;
      const left = held.get(req.userId)! - 1;
      if (left) held.set(req.userId, left);
      else held.delete(req.userId);
    });
    next();
  };
}
