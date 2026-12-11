// npm run eval: asks the questions in samples/questions.json against the real models, through the
// app's own API, and says which answers were right. Needs ANTHROPIC_API_KEY (costs a little money), or
// GROQ_API_KEY or GEMINI_API_KEY (free tiers, whose rate limits can make questions fail).
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { existsSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import type { AddressInfo } from 'node:net';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { ConversationDto, DocumentDto, MessageDto } from '@cwyd/shared';
import { createApp } from '../apps/api/src/app.js';
import { loadConfig, withoutSmtp } from '../apps/api/src/config.js';
import { createDb } from '../apps/api/src/db/db.js';
import { localEmbedder } from '../apps/api/src/ingest/embedder.js';
import { createWorker } from '../apps/api/src/ingest/worker.js';
import { createLlm, providerKey } from '../apps/api/src/llm/index.js';
import { grade, type EvalFile } from './grade.js';

const envFile = fileURLToPath(new URL('../.env', import.meta.url));
if (existsSync(envFile)) process.loadEnvFile(envFile);
// It signs up a made-up address, so no mail setting from .env may apply.
const config = loadConfig(withoutSmtp(process.env));
const key = providerKey(config);
if (!key.value) {
  console.error(
    `${key.name} is not set. The evaluation asks the real models, so it needs a key.\n` +
      'Add it to .env and run "npm run eval" again. Nothing was run.',
  );
  process.exit(1);
}
console.log(`Provider: ${config.llmProvider}`);

const samples = new URL('../samples/', import.meta.url);
const evaluation: EvalFile = JSON.parse(await readFile(new URL('questions.json', samples), 'utf8'));

// A database in memory, so nothing touches ./data except the downloaded embedding model.
const db = await createDb({});
const embedder = localEmbedder(path.join(config.dataDir, 'models'));
const worker = createWorker({ db, config, embedder });
const app = createApp({ db, config: { ...config, secureCookies: false }, embedder, worker, llm: createLlm(config) });
const server = app.listen(0, '127.0.0.1');
await once(server, 'listening');
const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

let cookie = '';
async function call(route: string, init: RequestInit = {}): Promise<Response> {
  const response = await fetch(base + route, { ...init, headers: { ...init.headers, cookie } });
  if (!response.ok) throw new Error(`${init.method ?? 'GET'} ${route}: ${response.status} ${await response.text()}`);
  return response;
}
const json = (body: unknown): RequestInit => ({
  method: 'POST',
  headers: { 'content-type': 'application/json' },
  body: JSON.stringify(body),
});

async function upload(route: string, file: string): Promise<DocumentDto> {
  const form = new FormData();
  form.set('file', new Blob([await readFile(new URL(file, samples))]), file);
  const document = (await (await call(route, { method: 'POST', body: form })).json()) as DocumentDto;
  await worker.idle();
  const all = (await (await call('/api/documents')).json()) as DocumentDto[];
  const now = all.find((d) => d.id === document.id)!;
  if (now.status !== 'ready') throw new Error(`${file} did not become ready: ${now.error}`);
  console.log(`  ready: ${now.name} (version ${now.version})`);
  return now;
}

/** The finished answer, from the stream of progress events. */
async function ask(conversationId: string, question: string): Promise<MessageDto> {
  const events = await (await call(`/api/conversations/${conversationId}/ask`, json({ question }))).text();
  const done = /^event: done\ndata: (.*)$/m.exec(events);
  if (!done) throw new Error(`No answer in the stream: ${events}`);
  return JSON.parse(done[1]!) as MessageDto;
}

let passed = 0;
try {
  const account = { email: `eval-${randomBytes(6).toString('hex')}@example.com`, password: randomBytes(24).toString('base64') };
  const signup = await call('/api/auth/signup', json(account));
  cookie = signup.headers.getSetCookie()[0]!.split(';')[0]!;

  console.log('Uploading the sample documents...');
  for (const { file, newVersion } of evaluation.documents) {
    const { id } = await upload('/api/documents', file);
    if (newVersion) await upload(`/api/documents/${id}/versions`, newVersion);
  }

  console.log(`\nAsking ${evaluation.questions.length} questions...\n`);
  let conversation = '';
  for (const wanted of evaluation.questions) {
    if (!wanted.followUp || !conversation) {
      conversation = ((await (await call('/api/conversations', { method: 'POST' })).json()) as ConversationDto).id;
    }
    // For free tiers with a per-minute limit: EVAL_PAUSE_MS spaces the questions out.
    await new Promise((resume) => setTimeout(resume, Number(process.env.EVAL_PAUSE_MS) || 0));
    const started = performance.now();
    const answer = await ask(conversation, wanted.question);
    const seconds = ((performance.now() - started) / 1000).toFixed(1);
    const failures = grade(wanted, answer);
    if (!failures.length) passed += 1;
    console.log(`${failures.length ? 'FAIL' : 'pass'}  ${answer.status}  ${seconds} s  ${wanted.question}`);
    if (failures.length) console.log(`      ${failures.join('; ')}\n      ${answer.content.replaceAll('\n', '\n      ')}`);
  }
  console.log(`\n${passed} of ${evaluation.questions.length} passed.`);
} finally {
  server.close();
  server.closeAllConnections();
  await db.close();
}
process.exitCode = passed === evaluation.questions.length ? 0 : 1;
