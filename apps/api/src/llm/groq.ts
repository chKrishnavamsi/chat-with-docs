import { setTimeout as delay } from 'node:timers/promises';
// The only code that calls Groq. As with Gemini there are no document blocks or citations, so sources go
// in as escaped text between random tags, the drafter replies in JSON that names blocks, and every quote
// is cut from our own text. Text only: no PDF pages. The free per-minute token limit is small, so only
// as many sources as fit are sent.
import Groq, { APIConnectionError } from 'groq-sdk';
import type { ChatCompletionCreateParamsNonStreaming } from 'groq-sdk/resources/chat/completions';
import type { Config } from '../config.js';
import type { Source } from '../retrieval/search.js';
import { APPROVE_SYSTEM, JSON_DRAFT_SYSTEM, REWRITE_SYSTEM, TAGGED_APPROVE_NOTE, TEXT_ONLY_APPROVE_NOTE } from './prompts.js';
import { citedSources, delimiter, reviewPrompt, rewriteContent, sendable } from './shared.js';
import { draftPrompt, jsonSchemas, readDraft, readVerdict, sourceText, unescapeText } from './tagged.js';
import { LlmError, type HistoryPair, type Llm, type Verdict } from './types.js';

type Request = ChatCompletionCreateParamsNonStreaming;
type Reply = { choices?: { finish_reason?: string; message?: { content?: string | null; refusal?: string | null } }[] };

/** The one SDK call used here; tests pass a fake. */
export type GroqClient = {
  chat: { completions: { create(request: Request, options: { signal: AbortSignal; maxRetries: number }): Promise<Reply> } };
};

type LlmConfig = Pick<
  Config,
  'groqApiKey' | 'groqDraftModel' | 'groqApproverModel' | 'groqRewriteModel' | 'groqMaxInputTokens'
>;

const ENDPOINT = 'https://api.groq.com';
/** Reply limits, reasoning included. Each plus the input budget stays under 8,000 tokens a minute. */
// The free plan also allows qwen only 1,000 output tokens a minute, so a review asks for less.
const MAX_TOKENS = { draft: 2000, approve: 900, rewrite: 1000 };
/** A rate limit that lifts this soon is waited out, this many times at most. */
const LONGEST_WAIT_S = 45;
const MAX_WAITS = 2;
const BLOCKED_CODES = new Set(['content_filter', 'content_policy_violation', 'safety']);
const SCHEMAS = jsonSchemas({ additionalProperties: false });
const BLOCKED = Symbol('blocked');
const UNREADABLE = Symbol('unreadable');

/**
 * A deliberately high guess, three bytes to a token: English runs nearer four, while figures and other
 * scripts take more tokens for the same length.
 */
export const estimateTokens = (text: string) => Math.ceil(Buffer.byteLength(text) / 3);

/** Reasoning stays out of the reply. Each family has its own settings, and others are sent none. */
function reasoning(model: string): Partial<Request> {
  if (model.startsWith('openai/gpt-oss')) return { reasoning_effort: 'low', include_reasoning: false };
  if (model.startsWith('qwen/qwen3.8')) return { reasoning_effort: 'low', reasoning_format: 'hidden' };
  return {};
}

const jsonFormat = (name: string, schema: Record<string, unknown>): Request['response_format'] => ({
  type: 'json_schema',
  json_schema: { name, strict: true, schema },
});

function request(model: string, system: string, content: string, maxTokens: number, format?: Request['response_format']): Request {
  return {
    model,
    messages: [
      { role: 'system', content: system },
      { role: 'user', content },
    ],
    max_completion_tokens: maxTokens,
    ...reasoning(model),
    ...(format ? { response_format: format } : {}),
  };
}

/** Room left for sources once everything else in the request is counted. */
const roomFor = (budget: number, ...fixed: string[]) => fixed.reduce((room, text) => room - estimateTokens(text), budget);

/**
 * The indexes of the sources to send, in their original order: every required one, then the others from
 * the best down until one does not fit in the room left. Null when the required ones alone do not fit.
 */
function select(sources: Source[], parts: Map<number, string>, room: number, required: Set<number>): number[] | null {
  const cost = (i: number) => estimateTokens(`${parts.get(i)!}\n\n`);
  const chosen = [...parts.keys()].filter((i) => required.has(i));
  let left = chosen.reduce((rest, i) => rest - cost(i), room);
  if (left < 0) return null;
  const others = [...parts.keys()].filter((i) => !required.has(i)).sort((a, b) => sources[a]!.rank - sources[b]!.rank);
  for (const i of others) {
    if (cost(i) > left) break;
    left -= cost(i);
    chosen.push(i);
  }
  return chosen.sort((a, b) => a - b);
}

const body = (parts: Map<number, string>, sent: number[], prompt: string) =>
  [...sent.map((i) => parts.get(i)!), prompt].join('\n\n');

/** The drafter's request, and which sources are in it. */
function draftRequest(config: LlmConfig, question: string, sources: Source[], feedback: string | null) {
  const tag = delimiter('source');
  const parts = new Map(sendable(sources).map((i) => [i, sourceText(tag, sources[i]!, String(i + 1))]));
  const prompt = draftPrompt(tag, question, feedback);
  const format = jsonFormat('answer', SCHEMAS.draft);
  const room = roomFor(config.groqMaxInputTokens, JSON_DRAFT_SYSTEM, prompt, JSON.stringify(format));
  const sent = select(sources, parts, room, new Set()) ?? [];
  if (!sent.length) {
    throw new LlmError('failed', 'The best matching passage is too long to send within the free Groq limit.');
  }
  const content = body(parts, sent, prompt);
  return { params: request(config.groqDraftModel, JSON_DRAFT_SYSTEM, content, MAX_TOKENS.draft, format), sent };
}

/** The approver's request, or null when the cited sources cannot all be sent. */
function approveRequest(config: LlmConfig, input: Parameters<Llm['approve']>[0]): Request | null {
  const tag = delimiter('source');
  const cited = citedSources(input.draft);
  const parts = new Map(
    sendable(input.sources).map((i) => [i, sourceText(tag, input.sources[i]!, `S${i + 1}${cited.has(i) ? ' (cited)' : ''}`)]),
  );
  const system = APPROVE_SYSTEM + TAGGED_APPROVE_NOTE + TEXT_ONLY_APPROVE_NOTE;
  const prompt = `The source passages above are between ${tag} tags.\n\n${reviewPrompt(input)}`;
  const format = jsonFormat('review', SCHEMAS.verdict);
  const room = roomFor(config.groqMaxInputTokens, system, prompt, JSON.stringify(format));
  const sent = select(input.sources, parts, room, cited);
  return sent && request(config.groqApproverModel, system, body(parts, sent, prompt), MAX_TOKENS.approve, format);
}

/** The follow-up with as much of the recent conversation as fits. */
function rewriteRequest(config: LlmConfig, history: HistoryPair[], question: string): Request | null {
  for (let from = 0; from <= history.length; from++) {
    const content = rewriteContent(history.slice(from), question);
    if (roomFor(config.groqMaxInputTokens, REWRITE_SYSTEM, content) >= 0) {
      return request(config.groqRewriteModel, REWRITE_SYSTEM, content, MAX_TOKENS.rewrite);
    }
  }
  return null;
}

/** What can be read from an SDK error. */
type Failure = { status?: unknown; error?: { code?: unknown; error?: { code?: unknown } } };

/** The error code of a response body, only if it is shaped like a code and so cannot quote anything. */
function errorCode(failure: Failure): string | undefined {
  const code = String(failure.error?.error?.code ?? failure.error?.code ?? '');
  return /^[a-z0-9_]{1,40}$/i.test(code) ? code : undefined;
}

/** The model's output did not fit the schema. It samples, so asking again often succeeds. */
const isUnfit = (error: unknown) =>
  (error as Failure).status === 400 && errorCode(error as Failure)?.toLowerCase() === 'json_validate_failed';

const worthRetrying = (error: unknown) => Number((error as Failure).status) >= 500 || isUnfit(error);

/** Seconds the service asks to wait out a rate limit, if that is short enough to be worth it. */
function shortWait(error: unknown): number | undefined {
  const failure = error as Failure & { headers?: { get?: (name: string) => string | null } };
  if (failure.status !== 429) return undefined;
  const seconds = Number(failure.headers?.get?.('retry-after') ?? NaN);
  return seconds >= 0 && seconds <= LONGEST_WAIT_S ? seconds : undefined;
}

/** SDK errors as reasons a user can act on. Messages never include request or response bodies. */
function plainError(error: unknown): unknown {
  if (error instanceof APIConnectionError) {
    return new LlmError('unavailable', 'Could not reach the answering service. Please try again.');
  }
  const status = (error as Failure).status;
  if (typeof status !== 'number') return error;
  if (status === 401 || status === 403) {
    return new LlmError('invalid_key', 'The Groq API key was refused. Check GROQ_API_KEY.');
  }
  if (status === 404) {
    return new LlmError(
      'failed',
      'The model was not found. Check GROQ_DRAFT_MODEL, GROQ_APPROVER_MODEL and GROQ_REWRITE_MODEL.',
    );
  }
  // 413 is how a request over the per-minute token limit is refused.
  if (status === 413 || status === 429) {
    return new LlmError('rate_limited', 'The free Groq limit has been reached, try again later.');
  }
  if (status >= 500) {
    return new LlmError('unavailable', 'The answering service is unavailable right now. Please try again later.');
  }
  return new LlmError('failed', 'The answering service returned an error.');
}

/** Status and code only. Never the body or the message: they can quote documents. */
function logFailure(error: unknown): void {
  const failure = error as Failure;
  if (typeof failure.status === 'number') {
    console.error(`groq request failed: status=${failure.status} code=${errorCode(failure) ?? '-'}`);
  } else if (error instanceof APIConnectionError) {
    console.error(`groq request failed: ${error.constructor.name}`);
  }
}

function sdkClient(apiKey: string): GroqClient {
  // Headers from the environment could replace our key.
  delete process.env.GROQ_CUSTOM_HEADERS;
  // Key, address and logging are given, so that no other setting on the machine decides them.
  const sdk = new Groq({ apiKey, baseURL: ENDPOINT, logLevel: 'off' });
  return { chat: { completions: { create: (params, options) => sdk.chat.completions.create(params, options) } } };
}

export function groqLlm(config: LlmConfig, injected?: GroqClient): Llm {
  let created: GroqClient | undefined;
  /** The key is checked on every call, so the app starts and runs without one. */
  const client = (): GroqClient => {
    if (!config.groqApiKey) {
      throw new LlmError(
        'missing_key',
        'No Groq API key is set, so questions cannot be answered. Set GROQ_API_KEY and restart the server.',
      );
    }
    return injected ?? (created ??= sdkClient(config.groqApiKey));
  };

  /** The finished reply's text, or why there is none to use. */
  const send = async (params: Request, signal: AbortSignal): Promise<string | typeof BLOCKED | typeof UNREADABLE | null> => {
    const c = client();
    // The SDK would also retry a rate limit, which spends the free quota, so it retries nothing.
    const once = () => c.chat.completions.create(params, { signal, maxRetries: 0 });
    let reply: Reply;
    try {
      const waited = async (): Promise<Reply> => {
        for (let waits = 0; ; waits++) {
          try {
            return await once();
          } catch (error) {
            const seconds = shortWait(error);
            if (signal.aborted || seconds === undefined || waits === MAX_WAITS) throw error;
            logFailure(error);
            await delay(seconds * 1000, undefined, { signal });
          }
        }
      };
      reply = await waited().catch((error) => {
        if (signal.aborted || !worthRetrying(error)) throw error;
        logFailure(error);
        return waited();
      });
    } catch (error) {
      if (signal.aborted) throw error;
      logFailure(error);
      const failure = error as Failure;
      if (isUnfit(error)) return UNREADABLE;
      if (failure.status === 400 && BLOCKED_CODES.has(errorCode(failure)?.toLowerCase() ?? '')) return BLOCKED;
      throw plainError(error);
    }
    const choice = reply.choices?.[0];
    if (choice?.finish_reason === 'content_filter' || choice?.message?.refusal) return BLOCKED;
    // Anything but a natural end, such as the length limit, leaves nothing to use. Reasoning is never read.
    return choice?.finish_reason === 'stop' ? (choice.message?.content ?? '') : null;
  };

  return {
    async rewrite(history, question, signal) {
      client();
      const params = rewriteRequest(config, history, question);
      if (!params) return question;
      const output = await send(params, signal);
      // The rewrite only helps search: anything unusable falls back to the question as asked.
      if (typeof output !== 'string' || output.includes('<think>')) return question;
      const rewritten = output.trim();
      return rewritten && rewritten.length <= 2000 ? unescapeText(rewritten) : question;
    },

    async draft(question, sources, feedback, signal) {
      client();
      if (!sendable(sources).length) return { kind: 'not_found' };
      const { params, sent } = draftRequest(config, question, sources, feedback);
      const output = await send(params, signal);
      if (output === BLOCKED) return { kind: 'refused' };
      if (output === null) throw new LlmError('failed', 'The answer was cut off before it was finished.');
      return readDraft(output === UNREADABLE ? undefined : output, sources, new Set(sent));
    },

    async approve(input, signal): Promise<Verdict> {
      client();
      const reject = (reasons: string): Verdict => ({ approved: false, reasons });
      const params = approveRequest(config, input);
      // Every cited passage has to be seen, or the answer is not approved.
      if (!params) return reject('The cited passages are too long to be reviewed within the free Groq limit. Cite fewer.');
      const output = await send(params, signal);
      if (output === BLOCKED) return reject('The reviewer declined to review this answer.');
      if (output === null) return reject('The review was cut off.');
      return readVerdict(output === UNREADABLE ? undefined : output);
    },
  };
}
