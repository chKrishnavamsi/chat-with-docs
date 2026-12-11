// What the providers without document blocks or citations share: sources go in as escaped text between
// random tags, replies are JSON that names blocks, and every quote is cut from our own text.
import { z } from 'zod';
import type { Source } from '../retrieval/search.js';
import { NOT_IN_DOCUMENTS } from './prompts.js';
import { blockText, delimiter, location, revisionNote, wrap } from './shared.js';
import { LlmError, type Draft, type DraftSegment, type Verdict } from './types.js';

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

/**
 * The same shapes for an API, which is only asked to follow them; the schemas above check.
 * extra is added to every object.
 */
export function jsonSchemas(extra: Record<string, unknown> = {}) {
  const object = (properties: Record<string, unknown>) => ({
    type: 'object',
    properties,
    required: Object.keys(properties),
    ...extra,
  });
  const array = (items: unknown) => ({ type: 'array', items });
  const [string, boolean, integer] = [{ type: 'string' }, { type: 'boolean' }, { type: 'integer' }];
  return {
    draft: object({
      found: boolean,
      segments: array(object({ text: string, citations: array(object({ source: integer, startBlock: integer, endBlock: integer })) })),
    }),
    verdict: object({ approved: boolean, reasons: string }),
  };
}

/** A line break inside a block or a title would let it pose as another block or header. */
export const oneLine = (text: string) => text.replace(/[\r\n\v\f\u0085\u2028\u2029]+/g, ' ');

/** One source as escaped text. label is how the model refers to it. */
export function sourceText(tag: string, source: Source, label: string): string {
  const where = location(source);
  const lines = [
    `source: ${label}`,
    `title: ${oneLine(source.name)}`,
    ...(where ? [`location: ${oneLine(where)}`] : []),
    ...source.blocks.map((block, i) => `[${i + 1}] ${oneLine(blockText(block))}`),
  ];
  return wrap(tag, lines.join('\n'));
}

/** What the drafter is asked, after the sources. */
export function draftPrompt(tag: string, question: string, feedback: string | null): string {
  const asked = delimiter('question');
  return (
    `The documents are above, each between ${tag} tags. The question is between the ${asked} tags.\n` +
    wrap(asked, question) +
    (feedback ? revisionNote(feedback) : '')
  );
}

function parseJson<T>(schema: z.ZodType<T>, output: string | undefined): T | null {
  try {
    return schema.safeParse(JSON.parse(output ?? '')).data ?? null;
  } catch {
    return null;
  }
}

/** The verdict in a finished reply; anything unreadable is a rejection. */
export function readVerdict(output: string | undefined): Verdict {
  const verdict = parseJson(VerdictSchema, output);
  return verdict
    ? { approved: verdict.approved, reasons: verdict.reasons }
    : { approved: false, reasons: 'The review could not be read.' };
}

/** The model may copy the escaped characters it read. */
export const unescapeText = (value: string) => value.replaceAll('&lt;', '<').replaceAll('&gt;', '>').replaceAll('&amp;', '&');

/**
 * Turns the drafter's JSON, from a finished reply, into segments with citations into the given
 * sources. sent holds the indexes of the sources the drafter was shown.
 */
export function readDraft(output: string | undefined, sources: Source[], sent: Set<number>): Draft {
  const parsed = parseJson(DraftSchema, output);
  if (!parsed) throw new LlmError('failed', 'The answer could not be read.');
  if (!parsed.found) return { kind: 'not_found' };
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
