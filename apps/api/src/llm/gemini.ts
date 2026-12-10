// The only code that calls Google Gemini. It has no document blocks or citations, so sources go in as
// escaped text between random tags, the drafter replies in JSON that names blocks, and every quote is
// cut from our own text.
import { GoogleGenAI, type GoogleGenAIRequestOptions, type Interactions } from '@google/genai';
import { z } from 'zod';
import type { Config } from '../config.js';
import type { Source } from '../retrieval/search.js';
import { APPROVE_SYSTEM, JSON_DRAFT_SYSTEM, NOT_IN_DOCUMENTS, REWRITE_SYSTEM, TAGGED_APPROVE_NOTE } from './prompts.js';
import {
  blockText,
  citedSources,
  delimiter,
  location,
  reviewPrompt,
  revisionNote,
  rewriteContent,
  sendable,
  wrap,
} from './shared.js';
import { LlmError, type Draft, type DraftSegment, type Llm, type Verdict } from './types.js';

type InteractionRequest = Interactions.InteractionCreateParams.CreateModelInteractionParamsNonStreaming & {
  automatic_continuation?: boolean;
};
type InputPart = Interactions.TextContent | Interactions.DocumentContent;
type Reply = { status?: string; output_text?: string; errors?: { code?: string }[] };

/** The one SDK call used here; tests pass a fake. */
export type GeminiClient = {
  interactions: { create(request: InteractionRequest, options: GoogleGenAIRequestOptions): Promise<Reply> };
};

type LlmConfig = Pick<
  Config,
  'geminiApiKey' | 'geminiDraftModel' | 'geminiApproverModel' | 'geminiRewriteModel' | 'answerTimeoutMs'
>;

const ENDPOINT = 'https://generativelanguage.googleapis.com';
const MAX_TOKENS = 16000;
/** Reasons the API gives for refusing to handle content. */
const BLOCKED_CODES = new Set(['safety', 'prohibited_content', 'blocklist', 'image_safety', 'recitation']);
const BLOCKED = Symbol('blocked');

const DraftSchema = z.object({
  found: z.boolean(),
  segments: z.array(
    z.object({
      text: z.string(),
      citations: z.array(z.object({ source: z.number(), startBlock: z.number(), endBlock: z.number() })),
    }),
  ),
});
const VerdictSchema = z.object({ approved: z.boolean(), reasons: z.string() });

/** The same shapes for the API. It is only asked to follow them; the schemas above check. */
const object = (properties: Record<string, unknown>) => ({ type: 'object', properties, required: Object.keys(properties) });
const array = (items: unknown) => ({ type: 'array', items });
const [string, boolean, integer] = [{ type: 'string' }, { type: 'boolean' }, { type: 'integer' }];
const DRAFT_JSON = object({
  found: boolean,
  segments: array(object({ text: string, citations: array(object({ source: integer, startBlock: integer, endBlock: integer })) })),
});
const VERDICT_JSON = object({ approved: boolean, reasons: string });

/** A request that is never retained on Google's side. No sampling settings. */
function request(
  model: string,
  system: string,
  input: string | InputPart[],
  thinking: 'low' | 'medium' | 'high',
  schema?: Record<string, unknown>,
): InteractionRequest {
  return {
    model,
    store: false,
    // One request per call: a failed follow-up would hide why it failed. A cut-off reply is not an answer.
    automatic_continuation: false,
    system_instruction: system,
    input,
    generation_config: { max_output_tokens: MAX_TOKENS, thinking_level: thinking },
    ...(schema ? { response_format: { type: 'text', mime_type: 'application/json', schema } } : {}),
  };
}

/** A line break inside a block or a title would let it pose as another block or header. */
const oneLine = (text: string) => text.replace(/[\r\n\v\f\u0085\u2028\u2029]+/g, ' ');
const text = (value: string): InputPart => ({ type: 'text', text: value });

/** One source as escaped text. label is how the model refers to it. */
function sourcePart(tag: string, source: Source, label: string): InputPart {
  const where = location(source);
  const lines = [
    `source: ${label}`,
    `title: ${oneLine(source.name)}`,
    ...(where ? [`location: ${oneLine(where)}`] : []),
    ...source.blocks.map((block, i) => `[${i + 1}] ${oneLine(blockText(block))}`),
  ];
  return text(wrap(tag, lines.join('\n')));
}

export function draftRequest(model: string, question: string, sources: Source[], feedback: string | null): InteractionRequest {
  const [tag, asked] = [delimiter('source'), delimiter('question')];
  const prompt =
    `The documents are above, each between ${tag} tags. The question is between the ${asked} tags.\n` +
    wrap(asked, question) +
    (feedback ? revisionNote(feedback) : '');
  const input = [...sendable(sources).map((i) => sourcePart(tag, sources[i]!, String(i + 1))), text(prompt)];
  return request(model, JSON_DRAFT_SYSTEM, input, 'medium', DRAFT_JSON);
}

export function approveRequest(model: string, input: Parameters<Llm['approve']>[0]): InteractionRequest {
  const tag = delimiter('source');
  const cited = citedSources(input.draft);
  const passages = sendable(input.sources).map((i) =>
    sourcePart(tag, input.sources[i]!, `S${i + 1}${cited.has(i) ? ' (cited)' : ''}`),
  );
  const pages = input.pagePdfs.flatMap((pdf): InputPart[] => {
    const label = `${pdf.pages.length === 1 ? 'page' : 'pages'} ${pdf.pages.join(', ')} of ${oneLine(pdf.name)}`;
    return [
      text(`The attachment that follows is the original of what these tags name.\n${wrap(delimiter('attachment'), label)}`),
      { type: 'document', mime_type: 'application/pdf', data: Buffer.from(pdf.data).toString('base64') },
    ];
  });
  const prompt = `The source passages above are between ${tag} tags.\n\n${reviewPrompt(input)}`;
  return request(model, APPROVE_SYSTEM + TAGGED_APPROVE_NOTE, [...passages, ...pages, text(prompt)], 'high', VERDICT_JSON);
}

function parseJson<T>(schema: z.ZodType<T>, output: string | undefined): T | null {
  try {
    return schema.safeParse(JSON.parse(output ?? '')).data ?? null;
  } catch {
    return null;
  }
}

/** The model may copy the escaped characters it read. */
const unescapeText = (value: string) => value.replaceAll('&lt;', '<').replaceAll('&gt;', '>').replaceAll('&amp;', '&');

/** Turns the drafter's JSON into segments with citations into the given sources. */
export function parseDraft(reply: Reply, sources: Source[]): Draft {
  // Checked before the content: a reply that did not finish can carry partial text.
  if (reply.status !== 'completed') throw new LlmError('failed', 'The answer was cut off before it was finished.');
  const parsed = parseJson(DraftSchema, reply.output_text);
  if (!parsed) throw new LlmError('failed', 'The answer could not be read.');
  if (!parsed.found) return { kind: 'not_found' };
  const sent = new Set(sendable(sources));
  const segments: DraftSegment[] = parsed.segments.map((segment) => ({
    text: unescapeText(segment.text),
    citations: segment.citations.flatMap(({ source, startBlock, endBlock }) => {
      // Numbered from 1 with both ends included; anything else is not a passage we sent.
      const sourceIndex = source - 1;
      if (!sent.has(sourceIndex) || !Number.isInteger(startBlock) || !Number.isInteger(endBlock)) return [];
      const blocks = sources[sourceIndex]!.blocks;
      if (startBlock < 1 || endBlock < startBlock || endBlock > blocks.length) return [];
      // Our own text, never anything the model wrote.
      const quote = blocks.slice(startBlock - 1, endBlock).join('\n');
      return [{ sourceIndex, startBlock: startBlock - 1, endBlock, quote }];
    }),
  }));
  const all = segments.map((s) => s.text).join('');
  if (!all.trim()) throw new LlmError('failed', 'The model returned an empty answer.');
  if (all.includes(NOT_IN_DOCUMENTS)) return { kind: 'not_found' };
  // Segments are meant to carry their own spacing; where two would run together, add it.
  segments.slice(0, -1).forEach((segment, i) => {
    if (!/\s$/.test(segment.text) && !/^[\s.,;:!?)\]]/.test(segments[i + 1]!.text)) segment.text += ' ';
  });
  return { kind: 'answer', segments };
}

/** What can be read from an SDK error; it does not export the classes of this API's errors. */
type Failure = { name?: string; status?: unknown; error?: { code?: unknown; error?: { code?: unknown } } };

/** The error code of a response body, only if it is shaped like a code and so cannot quote anything. */
function errorCode(failure: Failure): string | undefined {
  const code = String(failure.error?.error?.code ?? failure.error?.code ?? '');
  return /^[a-z0-9_]{1,40}$/i.test(code) ? code : undefined;
}

const isBlockedCode = (code: string | undefined) => BLOCKED_CODES.has(code?.toLowerCase() ?? '');
const isConnectionFailure = (failure: Failure) => /^APIConnection(Timeout)?Error$/.test(failure.name ?? '');

/** SDK errors as reasons a user can act on. Messages never include request or response bodies. */
function plainError(error: unknown): unknown {
  const failure = error as Failure;
  const status = failure.status;
  if (typeof status !== 'number') {
    return isConnectionFailure(failure)
      ? new LlmError('unavailable', 'Could not reach the answering service. Please try again.')
      : error;
  }
  // A key that does not exist is reported as a bad request, told apart only by its message.
  const badKey = status === 400 && /api key not valid|API_KEY_INVALID/i.test(JSON.stringify(failure.error ?? ''));
  if (status === 401 || status === 403 || badKey) {
    return new LlmError('invalid_key', 'The Gemini API key was refused. Check GEMINI_API_KEY.');
  }
  if (status === 404) {
    return new LlmError(
      'failed',
      'The model was not found. Check GEMINI_DRAFT_MODEL, GEMINI_APPROVER_MODEL and GEMINI_REWRITE_MODEL.',
    );
  }
  if (status === 429) return new LlmError('rate_limited', 'The free Gemini limit has been reached, try again later.');
  if (status >= 500) {
    return new LlmError('unavailable', 'The answering service is unavailable right now. Please try again later.');
  }
  return new LlmError('failed', 'The answering service returned an error.');
}

/** Status and code only. Never the body or the message: they can quote documents. */
function logFailure(error: unknown): void {
  const failure = error as Failure;
  if (typeof failure.status === 'number') {
    console.error(`gemini request failed: status=${failure.status} code=${errorCode(failure) ?? '-'}`);
  } else if (isConnectionFailure(failure)) {
    console.error(`gemini request failed: ${failure.name}`);
  }
}

function sdkClient(apiKey: string): GeminiClient {
  // With this set the SDK prints whole requests, document text included.
  delete process.env.GOOGLE_GENAI_DEBUG;
  delete process.env.GOOGLE_GENAI_API_VERSION;
  // Key, backend and address are given, so that no other setting on the machine decides them.
  const sdk = new GoogleGenAI({ apiKey, vertexai: false, httpOptions: { baseUrl: ENDPOINT } });
  return { interactions: { create: (params, options) => sdk.interactions.create(params, options) } };
}

export function geminiLlm(config: LlmConfig, injected?: GeminiClient): Llm {
  let created: GeminiClient | undefined;
  /** The key is checked on every call, so the app starts and runs without one. */
  const client = (): GeminiClient => {
    if (!config.geminiApiKey) {
      throw new LlmError(
        'missing_key',
        'No Gemini API key is set, so questions cannot be answered. Set GEMINI_API_KEY and restart the server.',
      );
    }
    return injected ?? (created ??= sdkClient(config.geminiApiKey));
  };

  /** The reply, or BLOCKED when the API refused to handle the content. */
  const send = async (params: InteractionRequest, signal: AbortSignal): Promise<Reply | typeof BLOCKED> => {
    const c = client();
    let reply: Reply;
    try {
      reply = await c.interactions.create(params, {
        signal,
        // One retry for a server fault only: a retry after a rate limit would spend the free quota.
        maxRetries: 1,
        retry_codes: ['500', '502', '503', '504'],
      });
    } catch (error) {
      if (signal.aborted) throw error;
      logFailure(error);
      const failure = error as Failure;
      if (failure.status === 400 && isBlockedCode(errorCode(failure))) return BLOCKED;
      throw plainError(error);
    }
    return reply.status === 'failed' && reply.errors?.some((e) => isBlockedCode(e.code)) ? BLOCKED : reply;
  };

  return {
    async rewrite(history, question, signal) {
      const params = request(config.geminiRewriteModel, REWRITE_SYSTEM, rewriteContent(history, question), 'low');
      const reply = await send(params, signal);
      // The rewrite only helps search: anything unusable falls back to the question as asked.
      if (reply === BLOCKED || reply.status !== 'completed') return question;
      const rewritten = reply.output_text?.trim();
      return rewritten && rewritten.length <= 2000 ? unescapeText(rewritten) : question;
    },

    async draft(question, sources, feedback, signal) {
      if (!sendable(sources).length) return { kind: 'not_found' };
      const reply = await send(draftRequest(config.geminiDraftModel, question, sources, feedback), signal);
      return reply === BLOCKED ? { kind: 'refused' } : parseDraft(reply, sources);
    },

    async approve(input, signal): Promise<Verdict> {
      const reject = (reasons: string): Verdict => ({ approved: false, reasons });
      const reply = await send(approveRequest(config.geminiApproverModel, input), signal);
      if (reply === BLOCKED) return reject('The reviewer declined to review this answer.');
      if (reply.status !== 'completed') return reject('The review was cut off.');
      const verdict = parseJson(VerdictSchema, reply.output_text);
      return verdict ? { approved: verdict.approved, reasons: verdict.reasons } : reject('The review could not be read.');
    },
  };
}
