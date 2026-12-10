// Serves the web app's static export: /sign-in is sign-in.html, and anything unknown is 404.html.
import { existsSync } from 'node:fs';
import path from 'node:path';
import express, { Router } from 'express';

/** A page's address with a stray slash on it. Letters only, so it can never name another site. */
const SLASHED = /^((?:\/[a-z0-9-]+)+)\/$/i;
const PAGE = /^(?:\/[a-z0-9-]+)+$/i;

export function webApp(dir: string): Router {
  const router = Router();
  router.use((req, res, next) => {
    if (!['GET', 'HEAD'].includes(req.method) || req.path === '/api' || req.path.startsWith('/api/')) return next('router');
    const query = req.url.slice(req.path.length);
    const slashed = SLASHED.exec(req.path);
    if (slashed) return res.redirect(308, `${slashed[1]}${query}`);
    if (PAGE.test(req.path)) req.url = `${req.path}.html${query}`;
    next();
  });
  router.use(
    express.static(dir, {
      redirect: false,
      cacheControl: false,
      setHeaders: (res, file) => {
        const hashed = path.relative(dir, file).startsWith(`_next${path.sep}static${path.sep}`);
        res.set('Cache-Control', hashed ? 'public, max-age=31536000, immutable' : 'no-cache');
      },
    }),
  );
  router.use((_req, res, next) => {
    const lost = path.resolve(dir, '404.html');
    if (!existsSync(lost)) return next();
    res.status(404).sendFile(lost, { cacheControl: false, dotfiles: 'allow', headers: { 'Cache-Control': 'no-cache' } });
  });
  return router;
}
