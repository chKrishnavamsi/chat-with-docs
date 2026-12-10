import { Worker } from 'node:worker_threads';
import type { ThreadInput, ThreadReply, ThreadResult } from './extract-thread.js';
import { IngestError } from './text.js';

// In the build, both this code and the thread entry are files directly in dist/.
const ENTRY = new URL(
  import.meta.url.endsWith('.ts') ? './extract-thread-dev.mjs' : './extract-thread.js',
  import.meta.url,
);

export type ThreadLimits = { timeoutMs: number; memoryMb: number; entry?: URL };

const failed = () => new IngestError('This file could not be processed. It may be damaged.');

/** Extracts and chunks one document in a thread that is killed if it takes too long or too much. */
export function runExtraction(input: ThreadInput, limits: ThreadLimits): Promise<ThreadResult> {
  // A copy of its own, so that it can be handed over rather than copied twice.
  const bytes = new Uint8Array(input.bytes);
  const thread = new Worker(limits.entry ?? ENTRY, {
    workerData: { ...input, bytes },
    transferList: [bytes.buffer],
    resourceLimits: { maxOldGenerationSizeMb: limits.memoryMb },
  });
  let timer: NodeJS.Timeout | undefined;
  return new Promise<ThreadResult>((resolve, reject) => {
    timer = setTimeout(
      () => reject(new IngestError('This file took too long to read. Split it into smaller files.')),
      limits.timeoutMs,
    );
    thread.on('message', (reply: ThreadReply) => {
      if (reply.ok) resolve(reply.result);
      else reject(reply.reason === null ? failed() : new IngestError(reply.reason));
    });
    thread.on('error', (error: NodeJS.ErrnoException) =>
      reject(
        error.code === 'ERR_WORKER_OUT_OF_MEMORY'
          ? new IngestError('This file needs too much memory to read. Split it into smaller files.')
          : failed(),
      ),
    );
    thread.on('exit', () => reject(failed()));
  }).finally(() => {
    clearTimeout(timer);
    void thread.terminate();
  });
}
