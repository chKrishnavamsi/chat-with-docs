// What the answer pipeline needs from a language model. Only llm/ talks to Anthropic.
import type { Source } from '../retrieval/search.js';

/** A citation in a draft: blocks [startBlock, endBlock) of sources[sourceIndex]. */
export type DraftCitation = { sourceIndex: number; startBlock: number; endBlock: number; quote: string };

export type DraftSegment = { text: string; citations: DraftCitation[] };

export type Draft =
  | { kind: 'answer'; segments: DraftSegment[] }
  /** The sources do not answer the question. */
  | { kind: 'not_found' }
  /** The model declined to answer. */
  | { kind: 'refused' };

export type Verdict = { approved: boolean; reasons: string };

/** Original PDF pages for the approver, to check what the extracted text may have misread. */
export type PagePdf = { name: string; pages: number[]; data: Uint8Array };

export type HistoryPair = { question: string; answer: string };

export interface Llm {
  /** Turns a follow-up into a question that can be searched on its own. */
  rewrite(history: HistoryPair[], question: string, signal: AbortSignal): Promise<string>;
  draft(question: string, sources: Source[], feedback: string | null, signal: AbortSignal): Promise<Draft>;
  /** question is the standalone one the draft answers; originalQuestion is what the user typed. */
  approve(
    input: { question: string; originalQuestion: string; draft: Draft; sources: Source[]; pagePdfs: PagePdf[] },
    signal: AbortSignal,
  ): Promise<Verdict>;
}

export type LlmErrorCode = 'missing_key' | 'invalid_key' | 'rate_limited' | 'unavailable' | 'failed';

/** A model call that failed. The message is meant for the user and holds no request data. */
export class LlmError extends Error {
  override name = 'LlmError';
  constructor(
    readonly code: LlmErrorCode,
    message: string,
  ) {
    super(message);
  }
}
