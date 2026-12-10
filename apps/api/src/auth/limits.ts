import type { Request, RequestHandler } from 'express';
import { HttpError } from './middleware.js';

/**
 * Fixed-window counter held in memory: it resets on restart and is not shared between processes.
 * Every attempt counts, successful or not.
 */
export function rateLimit(opts: { windowMs: number; max: number; key: (req: Request) => string }): RequestHandler {
  const windows = new Map<string, { count: number; endsAt: number }>();
  let nextSweep = 0;
  return (req, res, next) => {
    const now = Date.now();
    if (now >= nextSweep) {
      for (const [key, window] of windows) if (window.endsAt <= now) windows.delete(key);
      nextSweep = now + opts.windowMs;
    }
    const key = opts.key(req);
    let window = windows.get(key);
    if (!window || window.endsAt <= now) {
      window = { count: 0, endsAt: now + opts.windowMs };
      windows.set(key, window);
    }
    if (window.count >= opts.max) {
      res.set('Retry-After', String(Math.ceil((window.endsAt - now) / 1000)));
      return next(new HttpError(429, 'rate_limited', 'Too many attempts. Please wait and try again.'));
    }
    window.count += 1;
    next();
  };
}
