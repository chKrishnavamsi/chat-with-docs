import express, { type Express } from 'express';
import { errorHandler, HttpError, sameOrigin, securityHeaders } from './auth/middleware.js';
import { authRouter } from './auth/routes.js';
import type { Config } from './config.js';
import type { Db } from './db/db.js';
import { documentsRouter } from './documents/routes.js';
import type { Embedder } from './ingest/embedder.js';
import type { IngestWorker } from './ingest/worker.js';

export { HttpError, requireUser } from './auth/middleware.js';
export { rateLimit } from './auth/limits.js';

export type AppDeps = {
  db: Db;
  config: Config;
  /** Used by question answering to embed queries. */
  embedder?: Embedder;
  /** Without one there are no document routes. */
  worker?: IngestWorker;
};

// Later tasks add their dependencies to AppDeps (llm) and their routers below.
export function createApp({ db, config, worker }: AppDeps): Express {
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
  if (worker) app.use('/api/documents', documentsRouter(db, config, worker));

  // Our own 404, because Express's replaces the security headers. Static files go above this.
  app.use(() => {
    throw new HttpError(404, 'not_found', 'Not found.');
  });
  app.use(errorHandler);
  return app;
}
