// Embeddings are computed on this machine, so no document text goes to an embedding company.
import { setImmediate as yieldToEventLoop } from 'node:timers/promises';

export interface Embedder {
  embed(texts: string[]): Promise<number[][]>;
  embedQuery(text: string): Promise<number[]>;
}

export type Extractor = (texts: string[]) => Promise<number[][]>;

export const QUERY_PREFIX = 'Represent this sentence for searching relevant passages: ';
const MODEL = 'Xenova/bge-small-en-v1.5';
// The ONNX runtime runs each batch on the main thread, so a batch is a pause for every request.
const BATCH = 4;

/** Loads the quantised model, downloading it into cacheDir the first time. */
async function loadModel(cacheDir: string): Promise<Extractor> {
  const { env, pipeline } = await import('@huggingface/transformers');
  env.cacheDir = cacheDir;
  const model = await pipeline('feature-extraction', MODEL, { dtype: 'q8' });
  return async (texts) => {
    // BGE models take the first token's vector, not the mean.
    const output = await model(texts, { pooling: 'cls', normalize: true });
    return output.tolist() as number[][];
  };
}

/** Nothing is loaded until the first call. */
export function localEmbedder(cacheDir: string, load: (cacheDir: string) => Promise<Extractor> = loadModel): Embedder {
  let loading: Promise<Extractor> | undefined;
  const model = () =>
    (loading ??= load(cacheDir).catch((error: unknown) => {
      loading = undefined;
      throw error;
    }));

  const embed = async (texts: string[]): Promise<number[][]> => {
    const run = await model();
    const vectors: number[][] = [];
    for (let i = 0; i < texts.length; i += BATCH) {
      vectors.push(...(await run(texts.slice(i, i + BATCH))));
      await yieldToEventLoop();
    }
    return vectors;
  };
  return { embed, embedQuery: async (text) => (await embed([QUERY_PREFIX + text]))[0]! };
}
