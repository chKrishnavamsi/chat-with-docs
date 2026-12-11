import { existsSync } from 'node:fs';
import express, { type Express } from 'express';
import { smtpMailer, type Mailer } from './auth/mailer.js';
import { errorHandler, HttpError, sameOrigin, securityHeaders } from './auth/middleware.js';
import { authRouter } from './auth/routes.js';
import { chatRouter } from './chat/routes.js';
import type { Config } from './config.js';
import type { Db } from './db/db.js';
import { documentsRouter } from './documents/routes.js';
import type { Embedder } from './ingest/embedder.js';
import type { IngestWorker } from './ingest/worker.js';
import type { Llm } from './llm/types.js';
import { webApp } from './web.js';

export { HttpError, requireUser } from './auth/middleware.js';
export { rateLimit } from './auth/limits.js';

export type AppDeps = {
  db: Db;
  config: Config;
  /** Used by question answering to embed queries. */
  embedder?: Embedder;
  /** Without one there are no document routes. */
  worker?: IngestWorker;
  /** With an embedder, enables the conversation routes. */
  llm?: Llm;
  /** Used instead of SMTP when verification is on. */
  mailer?: Mailer;
  /** The web app's static export, served when the folder exists. */
  webDir?: string;
};

// Each router is mounted only when its dependencies are given, so tests can build what they need.
export function createApp({ db, config, embedder, worker, llm, mailer, webDir }: AppDeps): Express {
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

  // The settings decide whether addresses are verified, never the presence of a mailer.
  app.use('/api/auth', authRouter(db, config, config.smtp ? (mailer ?? smtpMailer(config.smtp)) : undefined));
  if (worker) app.use('/api/documents', documentsRouter(db, config, worker));
  if (llm && embedder) app.use('/api/conversations', chatRouter({ db, config, embedder, llm }));

  if (webDir && existsSync(webDir)) app.use(webApp(webDir));

  // Our own 404, because Express's replaces the security headers.
  app.use(() => {
    throw new HttpError(404, 'not_found', 'Not found.');
  });
  app.use(errorHandler);
  return app;
}
