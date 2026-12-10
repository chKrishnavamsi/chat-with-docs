import { describe, expect, test, vi } from 'vitest';
import { localEmbedder, QUERY_PREFIX, type Extractor } from '../src/ingest/embedder.js';

const extractor = () => {
  const calls: string[][] = [];
  const run: Extractor = async (texts) => {
    calls.push(texts);
    return texts.map((t) => [t.length]);
  };
  return { calls, run };
};

describe('localEmbedder', () => {
  test('loads nothing until it is used', () => {
    const load = vi.fn();
    localEmbedder('unused', load);
    expect(load).not.toHaveBeenCalled();
  });

  test('embeds in small batches, in order, loading the model once', async () => {
    const { calls, run } = extractor();
    const load = vi.fn(async () => run);
    const embedder = localEmbedder('cache', load);
    const texts = Array.from({ length: 11 }, (_, i) => 'x'.repeat(i + 1));
    const [first] = await Promise.all([embedder.embed(texts), embedder.embed(['y'])]);
    expect(first).toEqual(texts.map((t) => [t.length]));
    expect(Math.max(...calls.map((c) => c.length))).toBeLessThanOrEqual(4);
    expect(load).toHaveBeenCalledExactlyOnceWith('cache');
  });

  test('prefixes queries and not passages', async () => {
    const { calls, run } = extractor();
    const embedder = localEmbedder('cache', async () => run);
    await embedder.embedQuery('leave policy');
    await embedder.embed(['leave policy']);
    expect(QUERY_PREFIX).toBe('Represent this sentence for searching relevant passages: ');
    expect(calls).toEqual([[`${QUERY_PREFIX}leave policy`], ['leave policy']]);
  });

  test('tries again after a failed load', async () => {
    const { run } = extractor();
    const load = vi.fn().mockRejectedValueOnce(new Error('offline')).mockResolvedValue(run);
    const embedder = localEmbedder('cache', load);
    await expect(embedder.embed(['a'])).rejects.toThrow('offline');
    await expect(embedder.embed(['a'])).resolves.toEqual([[1]]);
  });
});
