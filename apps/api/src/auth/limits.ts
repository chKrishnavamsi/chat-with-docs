import type { Request, RequestHandler } from 'express';
import { HttpError } from './middleware.js';

/**
 * Fixed-window counter held in memory: it resets on restart and is not shared between processes.
 * Every attempt counts, successful or not. Returns 0 if allowed, else the seconds left to wait.
 */
export function windowCounter({ windowMs, max }: { windowMs: number; max: number }): (key: string) => number {
  const windows = new Map<string, { count: number; endsAt: number }>();
  let nextSweep = 0;
  return (key) => {
    const now = Date.now();
    if (now >= nextSweep) {
      for (const [old, window] of windows) if (window.endsAt <= now) windows.delete(old);
      nextSweep = now + windowMs;
    }
    let window = windows.get(key);
    if (!window || window.endsAt <= now) {
      window = { count: 0, endsAt: now + windowMs };
      windows.set(key, window);
    }
    if (window.count >= max) return Math.ceil((window.endsAt - now) / 1000);
    window.count += 1;
    return 0;
  };
}

export function rateLimit(opts: { windowMs: number; max: number; key: (req: Request) => string }): RequestHandler {
  const take = windowCounter(opts);
  return (req, res, next) => {
    const wait = take(opts.key(req));
    if (!wait) return next();
    res.set('Retry-After', String(wait));
    next(new HttpError(429, 'rate_limited', 'Too many attempts. Please wait and try again.'));
  };
}
