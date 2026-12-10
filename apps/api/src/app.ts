import express, { type Express } from 'express';
import { errorHandler, HttpError, sameOrigin, securityHeaders } from './auth/middleware.js';
import { authRouter } from './auth/routes.js';
import type { Config } from './config.js';
import type { Db } from './db/db.js';

export { HttpError, requireUser } from './auth/middleware.js';
export { rateLimit } from './auth/limits.js';

// Later tasks add their dependencies here (embedder, llm, worker) and their routers below.
export function createApp({ db, config }: { db: Db; config: Config }): Express {
  const app = express();
  app.disable('x-powered-by');
  app.set('trust proxy', config.trustProxy);
  app.use(securityHeaders());
  app.use('/api', (_req, res, next) => {
    res.set('Cache-Control', 'no-store');
    next();
  });
  app.use(sameOrigin);
  app.use(express.json({ limit: '32kb' }));

  app.use('/api/auth', authRouter(db, config));

  // Our own 404, because Express's replaces the security headers. Static files go above this.
  app.use(() => {
    throw new HttpError(404, 'not_found', 'Not found.');
  });
  app.use(errorHandler);
  return app;
}
