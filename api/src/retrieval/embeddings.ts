import { config } from '../config.js';
import { logger } from '../logger.js';

/**
 * Embeddings run locally with transformers.js (ONNX), so no external API is needed
 * and document text never leaves the server.
 *
 * EMBEDDING_PROVIDER=hash is an offline test mode (bag-of-words hashing). It needs no
 * model download and is only meant for CI / sandboxes without internet access.
 */
const BGE_QUERY_PREFIX = 'Represent this sentence for searching relevant passages: ';

type Extractor = (
  texts: string[],
  opts: { pooling: 'cls' | 'mean'; normalize: boolean },
) => Promise<{ tolist(): number[][] }>;

let extractorPromise: Promise<Extractor> | null = null;

async function getExtractor(): Promise<Extractor> {
  if (!extractorPromise) {
    extractorPromise = (async () => {
      const { pipeline, env } = await import('@huggingface/transformers');
      env.cacheDir = config.MODEL_CACHE_DIR;
      logger.info({ model: config.EMBEDDING_MODEL }, 'loading embedding model');
      const pipe = await pipeline('feature-extraction', config.EMBEDDING_MODEL, { dtype: 'fp32' });
      return pipe as unknown as Extractor;
    })();
  }
  return extractorPromise;
}

const STOPWORDS = new Set(
  'a an the and or of to in on for is are be by with what how when where which who do does i my me can it this that as at from must much many long soon'.split(' '),
);

export function tokenize(text: string): string[] {
  return text
    .toLowerCase()
    .replace(/(\d),(\d{3})/g, '$1$2')
    .split(/[^a-z0-9.%]+/)
    .map((t) => t.replace(/^\.+|\.+$/g, ''))
    .filter((t) => t && !STOPWORDS.has(t));
}

function hashEmbed(text: string): number[] {
  const v = new Array<number>(config.EMBEDDING_DIM).fill(0);
  for (const tok of tokenize(text)) {
    let h = 2166136261;
    for (let i = 0; i < tok.length; i++) h = Math.imul(h ^ tok.charCodeAt(i), 16777619);
    v[Math.abs(h) % v.length] += 1;
  }
  const norm = Math.sqrt(v.reduce((s, x) => s + x * x, 0)) || 1;
  return v.map((x) => x / norm);
}

async function embed(texts: string[]): Promise<number[][]> {
  if (config.EMBEDDING_PROVIDER === 'hash') return texts.map(hashEmbed);
  const extractor = await getExtractor();
  const out: number[][] = [];
  const batchSize = 16;
  for (let i = 0; i < texts.length; i += batchSize) {
    const batch = texts.slice(i, i + batchSize);
    const res = await extractor(batch, { pooling: 'cls', normalize: true });
    out.push(...res.tolist());
  }
  return out;
}

export function embedDocuments(texts: string[]): Promise<number[][]> {
  return embed(texts);
}

export async function embedQuery(query: string): Promise<number[]> {
  const text = config.EMBEDDING_PROVIDER === 'local' ? BGE_QUERY_PREFIX + query : query;
  const [v] = await embed([text]);
  return v;
}

/** Load the model at startup so the first request is not slow. */
export async function warmUpEmbeddings(): Promise<void> {
  await embedQuery('warm up');
}
