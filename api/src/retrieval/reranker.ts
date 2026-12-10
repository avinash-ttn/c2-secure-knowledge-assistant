import { config } from '../config.js';
import { logger } from '../logger.js';

/**
 * Cross-encoder reranker (bge-reranker-base, run locally with transformers.js).
 * It reads the question and each candidate section together, which is much more
 * precise than vector similarity for "which section has this exact number?".
 * Scores are passed through a sigmoid so they fall in 0..1.
 */
interface Loaded {
  tokenizer: (a: string[], o: Record<string, unknown>) => unknown;
  model: (inputs: unknown) => Promise<{ logits: { data: ArrayLike<number>; dims: number[] } }>;
}

let loading: Promise<Loaded> | null = null;

async function load(): Promise<Loaded> {
  if (!loading) {
    loading = (async () => {
      const { AutoTokenizer, AutoModelForSequenceClassification, env } = await import('@huggingface/transformers');
      env.cacheDir = config.MODEL_CACHE_DIR;
      logger.info({ model: config.RERANKER_MODEL }, 'loading reranker model');
      const tokenizer = await AutoTokenizer.from_pretrained(config.RERANKER_MODEL);
      const model = await AutoModelForSequenceClassification.from_pretrained(config.RERANKER_MODEL, {
        dtype: config.RERANKER_DTYPE as 'q8',
      });
      return { tokenizer, model } as unknown as Loaded;
    })();
  }
  return loading;
}

export function rerankerEnabled(): boolean {
  return config.RERANKER_PROVIDER === 'local';
}

/** Returns one relevance score (0..1) per passage, in the same order. */
export async function rerank(query: string, passages: string[]): Promise<number[]> {
  if (passages.length === 0) return [];
  const { tokenizer, model } = await load();
  const inputs = tokenizer(new Array(passages.length).fill(query), {
    text_pair: passages,
    padding: true,
    truncation: true,
    max_length: 512,
  });
  const { logits } = await model(inputs);
  const cols = logits.dims[1] ?? 1;
  const scores: number[] = [];
  for (let i = 0; i < passages.length; i++) {
    const x = Number(logits.data[i * cols]);
    scores.push(1 / (1 + Math.exp(-x)));
  }
  return scores;
}

export async function warmUpReranker(): Promise<void> {
  if (rerankerEnabled()) await rerank('warm up', ['warm up']);
}
