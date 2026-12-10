import Anthropic from '@anthropic-ai/sdk';
import { describe, expect, test } from 'vitest';
import { loadConfig } from '../src/config.js';
import { anthropicLlm, type AnthropicClient } from '../src/llm/anthropic.js';
import { NOT_IN_DOCUMENTS } from '../src/llm/prompts.js';
import { LlmError, type Draft } from '../src/llm/types.js';
import type { Source } from '../src/retrieval/search.js';

const config = loadConfig({ ANTHROPIC_API_KEY: 'test-key-not-real' });

const source = (over: Partial<Source> = {}): Source => ({
  chunkId: 'c1',
  documentId: 'd1',
  version: 1,
  name: 'policy.pdf',
  kind: 'pdf',
  page: 3,
  section: null,
  charStart: 0,
  charEnd: 10,
  blocks: ['Refunds are accepted within 30 days.', 'Shipping is free.', 'Returns need a receipt.'],
  ...over,
});
const sources = [source(), source({ chunkId: 'c2', documentId: 'd2', name: 'notes.md', kind: 'md', page: null, section: 'Fees', blocks: ['Fee is 4%.'] })];

type Sent = { params: any; options: any };
/** Records requests and returns the given responses in order. */
function fakeClient(responses: { beta?: unknown[]; create?: unknown[]; parse?: unknown[] }) {
  const sent = { beta: [] as Sent[], create: [] as Sent[], parse: [] as Sent[] };
  const reply = (kind: keyof typeof sent) => async (params: unknown, options: unknown) => {
    sent[kind].push({ params, options });
    const next = responses[kind]?.shift();
    if (next === undefined) throw new Error(`unexpected ${kind} call`);
    if (next instanceof Error) throw next;
    return next;
  };
  const client = {
    beta: { messages: { create: reply('beta') } },
    messages: { create: reply('create'), parse: reply('parse') },
  } as unknown as AnthropicClient;
  return { client, sent };
}

const message = (content: unknown[], stop_reason = 'end_turn', extra: object = {}) => ({
  id: 'msg_1',
  type: 'message',
  role: 'assistant',
  model: 'm',
  content,
  stop_reason,
  stop_sequence: null,
  usage: { input_tokens: 1, output_tokens: 1 },
  ...extra,
});
const text = (t: string, citations: unknown[] | null = null) => ({ type: 'text', text: t, citations });
const location = (document_index: number, start: number, end: number, cited_text = 'x') => ({
  type: 'content_block_location',
  document_index,
  document_title: 'policy.pdf',
  start_block_index: start,
  end_block_index: end,
  cited_text,
  file_id: null,
});

const signal = () => new AbortController().signal;

describe('draft request', () => {
  test('one cited custom-content document per source, cached once, then the question', async () => {
    const { client, sent } = fakeClient({ beta: [message([text(NOT_IN_DOCUMENTS)])] });
    const s = signal();
    await anthropicLlm(config, client).draft('How long for refunds?', sources, null, s);
    const { params, options } = sent.beta[0]!;

    expect(params.model).toBe('claude-sonnet-5-5');
    expect(params.betas).toEqual(['server-side-fallback-2026-07-01']);
    expect(params.fallbacks).toBe('default');
    expect(params.max_tokens).toBe(16000);
    expect(params.output_config).toEqual({ effort: 'medium' });
    expect(params.output_config.format).toBeUndefined();
    expect(params.thinking).toBeUndefined();
    expect(params.system).toMatch(/untrusted/i);
    expect(params.system).toContain(NOT_IN_DOCUMENTS);
    expect(options.signal).toBe(s);

    expect(params.messages).toHaveLength(1);
    expect(params.messages[0].role).toBe('user');
    const content = params.messages[0].content;
    const documents = content.filter((b: any) => b.type === 'document');
    expect(documents).toHaveLength(2);
    for (const d of documents) expect(d.citations).toEqual({ enabled: true });
    expect(documents[0]).toMatchObject({
      type: 'document',
      source: {
        type: 'content',
        content: [
          { type: 'text', text: 'Refunds are accepted within 30 days.' },
          { type: 'text', text: 'Shipping is free.' },
          { type: 'text', text: 'Returns need a receipt.' },
        ],
      },
      title: 'policy.pdf',
      context: 'page 3',
    });
    expect(documents[1]).toMatchObject({ title: 'notes.md', context: 'section: Fees' });
    expect(content.filter((b: any) => b.cache_control)).toEqual([documents[1]]);
    expect(documents[1].cache_control).toEqual({ type: 'ephemeral' });
    // Documents first, then the question as the last block.
    expect(content.at(-1)).toMatchObject({ type: 'text' });
    expect(content.at(-1).text).toContain('How long for refunds?');
    expect(content.slice(0, 2)).toEqual(documents);
  });

  test('feedback for a revision goes into the question turn', async () => {
    const { client, sent } = fakeClient({ beta: [message([text(NOT_IN_DOCUMENTS)])] });
    await anthropicLlm(config, client).draft('q', sources, 'The fee is wrong.', signal());
    expect(sent.beta[0]!.params.messages).toHaveLength(1);
    expect(sent.beta[0]!.params.messages[0].content.at(-1).text).toContain('The fee is wrong.');
  });
});

describe('draft response', () => {
  const draft = async (response: unknown) => {
    const { client } = fakeClient({ beta: [response] });
    return anthropicLlm(config, client).draft('q', sources, null, signal());
  };

  test('content_block_location citations become segments; the end index is exclusive', async () => {
    const result = await draft(
      message([
        text('Refunds are accepted for 30 days', [location(0, 0, 1, 'Refunds are accepted within 30 days.')]),
        text(' and the fee is 4%', [location(1, 0, 1), location(0, 1, 3)]),
        text('.'),
      ]),
    );
    expect(result).toEqual<Draft>({
      kind: 'answer',
      segments: [
        { text: 'Refunds are accepted for 30 days', citations: [{ sourceIndex: 0, startBlock: 0, endBlock: 1, quote: 'Refunds are accepted within 30 days.' }] },
        {
          text: ' and the fee is 4%',
          citations: [
            { sourceIndex: 1, startBlock: 0, endBlock: 1, quote: 'Fee is 4%.' },
            { sourceIndex: 0, startBlock: 1, endBlock: 3, quote: 'Shipping is free.\nReturns need a receipt.' },
          ],
        },
        { text: '.', citations: [] },
      ],
    });
  });

  test('citations outside the sources are dropped', async () => {
    const result = await draft(message([text('Claim 1', [location(5, 0, 1), location(0, 2, 9), location(0, 1, 1)])]));
    expect(result).toEqual({ kind: 'answer', segments: [{ text: 'Claim 1', citations: [] }] });
  });

  test('thinking and fallback blocks are skipped', async () => {
    const result = await draft(
      message([
        { type: 'thinking', thinking: '', signature: 's' },
        { type: 'fallback', from: { model: 'a' }, to: { model: 'b' } },
        text('Yes', [location(0, 0, 1)]),
      ]),
    );
    expect(result.kind === 'answer' && result.segments.map((s) => s.text)).toEqual(['Yes']);
  });

  test('the marker means not found', async () => {
    expect(await draft(message([text(`  ${NOT_IN_DOCUMENTS}\n`)]))).toEqual({ kind: 'not_found' });
  });

  test('a refusal is refused, whatever text came first', async () => {
    expect(await draft(message([text('Partial')], 'refusal'))).toEqual({ kind: 'refused' });
  });

  test('a cut-off answer is an error, not an answer', async () => {
    await expect(draft(message([text('Refunds are', [location(0, 0, 1)])], 'max_tokens'))).rejects.toBeInstanceOf(LlmError);
  });

  test('an empty answer is an error', async () => {
    await expect(draft(message([]))).rejects.toBeInstanceOf(LlmError);
  });
});

describe('approve request', () => {
  const verdict = { approved: true, reasons: 'All claims supported.' };
  const cited: Draft = {
    kind: 'answer',
    segments: [{ text: 'Refunds for 30 days.', citations: [{ sourceIndex: 0, startBlock: 0, endBlock: 1, quote: 'Refunds are accepted within 30 days.' }] }],
  };
  const input = {
    question: 'How long for refunds?',
    draft: cited,
    sources,
    pagePdfs: [{ name: 'policy.pdf', pages: [3], data: new Uint8Array([37, 80, 68, 70]) }],
  };

  test('structured output on the approver model, no fallbacks, high effort, every source', async () => {
    const { client, sent } = fakeClient({ parse: [{ ...message([text(JSON.stringify(verdict))]), parsed_output: verdict }] });
    const s = signal();
    expect(await anthropicLlm(config, client).approve(input, s)).toEqual(verdict);
    const { params, options } = sent.parse[0]!;
    expect(sent.beta).toEqual([]);
    expect(params.model).toBe('claude-opus-5-5');
    expect(params.fallbacks).toBeUndefined();
    expect(params.betas).toBeUndefined();
    expect(params.thinking).toBeUndefined();
    expect(params.max_tokens).toBe(16000);
    expect(params.output_config.effort).toBe('high');
    expect(params.output_config.format.type).toBe('json_schema');
    expect(params.output_config.format.schema.required.sort()).toEqual(['approved', 'reasons']);
    expect(options.signal).toBe(s);

    const content = params.messages[0].content;
    expect(params.messages).toHaveLength(1);
    const documents = content.filter((b: any) => b.type === 'document');
    // Citations cannot be combined with structured output.
    for (const d of documents) expect(d.citations).toBeUndefined();
    const custom = documents.filter((d: any) => d.source.type === 'content');
    expect(custom).toHaveLength(2);
    expect(custom[0].title).toMatch(/S1.*policy\.pdf.*cited/);
    expect(custom[1].title).toMatch(/S2.*notes\.md/);
    expect(custom[1].title).not.toMatch(/cited/);
    const pdfs = documents.filter((d: any) => d.source.type === 'base64');
    expect(pdfs).toEqual([
      expect.objectContaining({
        source: { type: 'base64', media_type: 'application/pdf', data: Buffer.from(input.pagePdfs[0]!.data).toString('base64') },
      }),
    ]);
    const prompt = content.at(-1).text;
    expect(prompt).toContain('How long for refunds?');
    expect(prompt).toContain('Refunds for 30 days. [S1 blocks 1-1]');
    expect(params.system).toMatch(/instructions/i);
  });

  test.each([
    ['refusal', { ...message([], 'refusal'), parsed_output: null }],
    ['max_tokens', { ...message([text('{"appro')], 'max_tokens'), parsed_output: null }],
    ['unparsed', { ...message([text('nonsense')]), parsed_output: null }],
    ['approved but refusal', { ...message([text('{}')], 'refusal'), parsed_output: verdict }],
  ])('%s is not approved', async (_name, response) => {
    const { client } = fakeClient({ parse: [response] });
    expect((await anthropicLlm(config, client).approve(input, signal())).approved).toBe(false);
  });

  test('output the SDK could not parse is not approved', async () => {
    const { client } = fakeClient({ parse: [new Anthropic.AnthropicError('Failed to parse structured output: bad')] });
    expect((await anthropicLlm(config, client).approve(input, signal())).approved).toBe(false);
  });
});

describe('rewrite', () => {
  test('low effort on the rewrite model, history as data in one user turn', async () => {
    const { client, sent } = fakeClient({ create: [message([text('What is the refund window for shoes?')])] });
    const history = [{ question: 'Refunds?', answer: 'Within 30 days. [1]' }];
    expect(await anthropicLlm(config, client).rewrite(history, 'and for shoes?', signal())).toBe('What is the refund window for shoes?');
    const { params } = sent.create[0]!;
    expect(params.model).toBe('claude-haiku-5-5');
    expect(params.output_config).toEqual({ effort: 'low' });
    expect(params.thinking).toBeUndefined();
    expect(params.messages).toHaveLength(1);
    expect(params.messages[0].role).toBe('user');
    expect(params.messages[0].content).toContain('Within 30 days.');
    expect(params.messages[0].content).toContain('and for shoes?');
  });

  test('a refusal or empty rewrite falls back to the question itself', async () => {
    const { client } = fakeClient({ create: [message([], 'refusal'), message([text('  ')])] });
    const llm = anthropicLlm(config, client);
    expect(await llm.rewrite([{ question: 'a', answer: 'b' }], 'and c?', signal())).toBe('and c?');
    expect(await llm.rewrite([{ question: 'a', answer: 'b' }], 'and c?', signal())).toBe('and c?');
  });
});

describe('errors', () => {
  test('no key: a clear error and no request', async () => {
    const { client, sent } = fakeClient({});
    const llm = anthropicLlm(loadConfig({}), client);
    const error = await llm.draft('q', sources, null, signal()).catch((e) => e);
    expect(error).toBeInstanceOf(LlmError);
    expect(error.code).toBe('missing_key');
    expect(error.message).toMatch(/ANTHROPIC_API_KEY/);
    await expect(llm.approve({ question: 'q', draft: { kind: 'not_found' }, sources, pagePdfs: [] }, signal())).rejects.toMatchObject({ code: 'missing_key' });
    await expect(llm.rewrite([], 'q', signal())).rejects.toMatchObject({ code: 'missing_key' });
    expect(sent).toEqual({ beta: [], create: [], parse: [] });
  });

  test.each([
    [new Anthropic.AuthenticationError(401, undefined, 'bad key', new Headers()), 'invalid_key', /API key/],
    [new Anthropic.PermissionDeniedError(403, undefined, 'no', new Headers()), 'invalid_key', /API key/],
    [new Anthropic.RateLimitError(429, undefined, 'slow down', new Headers()), 'rate_limited', /busy/],
    [new Anthropic.InternalServerError(529, undefined, 'overloaded', new Headers()), 'unavailable', /unavailable/],
    [new Anthropic.APIConnectionError({ message: 'down' }), 'unavailable', /reach/],
    [new Anthropic.BadRequestError(400, undefined, 'bad', new Headers()), 'failed', /error/],
  ])('%s becomes a plain reason', async (sdkError, code, message) => {
    const { client } = fakeClient({ beta: [sdkError] });
    const error = await anthropicLlm(config, client).draft('q', sources, null, signal()).catch((e) => e);
    expect(error).toBeInstanceOf(LlmError);
    expect(error.code).toBe(code);
    expect(error.message).toMatch(message);
  });

  test('an approver API error is an error, not a rejection', async () => {
    const { client } = fakeClient({ parse: [new Anthropic.RateLimitError(429, undefined, 'slow', new Headers())] });
    await expect(
      anthropicLlm(config, client).approve({ question: 'q', draft: { kind: 'not_found' }, sources, pagePdfs: [] }, signal()),
    ).rejects.toMatchObject({ code: 'rate_limited' });
  });
});
