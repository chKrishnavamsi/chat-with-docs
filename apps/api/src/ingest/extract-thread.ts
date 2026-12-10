// Runs in a worker thread: parsing a hostile document must not be able to stall or exhaust the server.
import { parentPort, workerData } from 'node:worker_threads';
import { chunk, type Chunk } from './chunk.js';
import { detectKind, extract, IngestError, type Kind } from './extract.js';

export type ThreadInput = { bytes: Uint8Array; name: string; maxPages: number };
export type ThreadResult = { kind: Kind; pages: number | null; unreadablePages: number[]; chunks: Chunk[] };
export type ThreadReply = { ok: true; result: ThreadResult } | { ok: false; reason: string | null };

async function run({ bytes, name, maxPages }: ThreadInput): Promise<ThreadResult> {
  const kind = detectKind(bytes, name);
  const { units, pages, unreadablePages } = await extract(bytes, kind, { maxPages });
  return { kind, pages, unreadablePages, chunks: chunk(units) };
}

const reply = (message: ThreadReply) => parentPort!.postMessage(message);

try {
  reply({ ok: true, result: await run(workerData as ThreadInput) });
} catch (error) {
  // Only an IngestError's message is written for the user; others can quote the document.
  reply({ ok: false, reason: error instanceof IngestError ? error.message : null });
}
