import { createHash } from 'node:crypto';
import type { Embedder } from '../src/ingest/embedder.js';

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
