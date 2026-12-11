import { createHash } from 'node:crypto';
import type { Mail } from '../src/auth/mailer.js';
import type { Embedder } from '../src/ingest/embedder.js';
import type { Draft, Llm, Verdict } from '../src/llm/types.js';

/** Deterministic bag-of-words vectors: texts that share words are close. No model, no network. */
export function fakeEmbedder(): Embedder {
  const vector = (text: string): number[] => {
    const v = new Array<number>(384).fill(0);
    for (const word of text.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? ['']) {
      v[createHash('sha256').update(word).digest().readUInt16BE(0) % 384]! += 1;
    }
    const length = Math.hypot(...v);
    return v.map((x) => x / length);
  };
  return {
    embed: async (texts) => texts.map(vector),
    embedQuery: async (text) => vector(text),
  };
}

type Rewrite = Parameters<Llm['rewrite']>;
type DraftArgs = Parameters<Llm['draft']>;
type ApproveArgs = Parameters<Llm['approve']>;
type Step<A extends unknown[], R> = R | Error | ((...args: A) => R | Promise<R>);

/**
 * Plays the given drafts and verdicts in order and records every call. A step can be a value, an
 * Error to throw, or a function. Running out of steps fails the test.
 */
export function fakeLlm(script: {
  rewrite?: Step<Rewrite, string>;
  drafts?: Step<DraftArgs, Draft>[];
  verdicts?: Step<ApproveArgs, Verdict>[];
}) {
  const calls = {
    rewrite: [] as { history: Rewrite[0]; question: string }[],
    draft: [] as { question: string; sources: DraftArgs[1]; feedback: string | null }[],
    approve: [] as ApproveArgs[0][],
  };
  const play = async <A extends unknown[], R>(step: Step<A, R> | undefined, args: A, what: string): Promise<R> => {
    if (step === undefined) throw new Error(`unexpected ${what} call`);
    if (step instanceof Error) throw step;
    if (typeof step === 'function') return (step as (...a: A) => R | Promise<R>)(...args);
    return step;
  };
  const drafts = [...(script.drafts ?? [])];
  const verdicts = [...(script.verdicts ?? [])];
  const llm: Llm = {
    rewrite: (history, question, signal) => {
      calls.rewrite.push({ history, question });
      return play(script.rewrite ?? `standalone: ${question}`, [history, question, signal] as Rewrite, 'rewrite');
    },
    draft: (question, sources, feedback, signal) => {
      calls.draft.push({ question, sources, feedback });
      return play(drafts.shift(), [question, sources, feedback, signal] as DraftArgs, 'draft');
    },
    approve: (input, signal) => {
      calls.approve.push(input);
      return play(verdicts.shift(), [input, signal] as ApproveArgs, 'approve');
    },
  };
  return { llm, calls };
}

/** A promise that settles only when the signal aborts, like a model call that honours it. */
export const untilAborted = (signal: AbortSignal) =>
  new Promise<never>((_resolve, reject) => signal.addEventListener('abort', () => reject(signal.reason), { once: true }));

/** Keeps what would have been mailed. Set `failing` to make sends fail the way SMTP errors do. */
export function fakeMailer() {
  const sent: Mail[] = [];
  const mailer = {
    sent,
    failing: false,
    async send(mail: Mail) {
      if (mailer.failing) {
        throw Object.assign(new Error(`535 rejected ${mail.to} ${mail.text}`), { code: 'EAUTH', responseCode: 535 });
      }
      sent.push(mail);
    },
  };
  return mailer;
}

/** The six-digit code in a mail. */
export const codeIn = (mail: Mail | undefined): string => {
  const found = /\b\d{6}\b/.exec(mail?.text ?? '');
  if (!found) throw new Error('no code in the mail');
  return found[0];
};
