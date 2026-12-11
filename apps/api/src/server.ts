import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createApp } from './app.js';
import { purgePending } from './auth/verify.js';
import { config } from './config.js';
import { createDb } from './db/db.js';
import { localEmbedder } from './ingest/embedder.js';
import { createWorker } from './ingest/worker.js';
import { createLlm } from './llm/index.js';

const db = await createDb({
  dataDir: path.join(config.dataDir, 'db'),
  databaseUrl: config.databaseUrl,
  appDatabaseUrl: config.appDatabaseUrl,
});

const embedder = localEmbedder(path.join(config.dataDir, 'models'));
const worker = createWorker({ db, config, embedder });
// Documents a previous run left half processed.
await worker.resume();
await purgePending(db);
if (!config.smtp) {
  console.warn(
    'Email addresses are not verified: anyone can sign up with any address. ' +
      'Set SMTP_HOST, SMTP_USER and SMTP_PASS in .env to require an emailed code.',
  );
}

const key = config.llmProvider === 'gemini' ? config.geminiApiKey : config.anthropicApiKey;
if (!key) {
  const name =
    config.llmProvider === 'gemini' ? 'GEMINI_API_KEY' : config.llmProvider ? 'ANTHROPIC_API_KEY' : 'ANTHROPIC_API_KEY or GEMINI_API_KEY';
  console.warn(`${name} is not set: documents work, but questions will not be answered. Add it to .env and restart.`);
}
const llm = createLlm(config);
// The same two levels up from src/ and from dist/.
const webDir = fileURLToPath(new URL('../../web/out', import.meta.url));
const server = createApp({ db, config, embedder, worker, llm, webDir }).listen(config.port, config.host, (error) => {
  if (error) {
    console.error(`Could not listen on ${config.host} port ${config.port}: ${error.message}`);
    process.exit(1);
  }
  console.log(`Ready: open http://localhost:${config.port}`);
});

// Close the embedded database properly rather than being killed in the middle of a write.
let stopping = false;
for (const signal of ['SIGINT', 'SIGTERM'] as const) {
  process.on(signal, () => {
    if (stopping) return;
    stopping = true;
    server.close();
    server.closeAllConnections();
    db.close().then(
      () => process.exit(0),
      () => process.exit(1),
    );
  });
}
