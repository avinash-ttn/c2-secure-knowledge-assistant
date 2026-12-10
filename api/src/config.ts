import path from 'node:path';
import { z } from 'zod';

/**
 * All runtime configuration comes from environment variables (see .env.example).
 * Parsed once at startup so a bad value fails fast with a clear message.
 */
const EnvSchema = z.object({
  NODE_ENV: z.string().default('development'),
  PORT: z.coerce.number().int().positive().default(8080),
  LOG_LEVEL: z.string().default('info'),

  DATABASE_URL: z.string().default('postgres://kb:kb@localhost:5432/kb'),

  // Documents
  DOCS_DIR: z.string().default(path.resolve(process.cwd(), '../data/docs')),
  INGEST_ON_START: z
    .enum(['true', 'false'])
    .default('true')
    .transform((v) => v === 'true'),

  // Retrieval
  EMBEDDING_PROVIDER: z.enum(['local', 'hash']).default('local'),
  EMBEDDING_MODEL: z.string().default('Xenova/bge-small-en-v1.5'),
  EMBEDDING_DIM: z.coerce.number().int().positive().default(384),
  RERANKER_PROVIDER: z.enum(['local', 'none']).default('local'),
  RERANKER_MODEL: z.string().default('Xenova/bge-reranker-base'),
  RERANKER_DTYPE: z.string().default('q8'),
  MODEL_CACHE_DIR: z.string().default(path.resolve(process.cwd(), '.models')),
  CHUNK_SET: z.enum(['subsection', 'chapter']).default('subsection'),
  CANDIDATES: z.coerce.number().int().positive().default(20),
  TOP_K: z.coerce.number().int().positive().default(5),
  /** Minimum reranker score (0..1) for a section to count as relevant. */
  MIN_RERANK_SCORE: z.coerce.number().default(0.1),
  /** Minimum cosine similarity used when the reranker is disabled. */
  MIN_VECTOR_SCORE: z.coerce.number().default(0.55),

  // LLM
  LLM_PROVIDER: z.enum(['anthropic', 'openai', 'ollama', 'none']).default('none'),
  ANTHROPIC_API_KEY: z.string().optional(),
  ANTHROPIC_MODEL: z.string().default('claude-haiku-5-5'),
  OPENAI_API_KEY: z.string().optional(),
  OPENAI_MODEL: z.string().default('gpt-5-mini'),
  OLLAMA_BASE_URL: z.string().default('http://localhost:11434'),
  OLLAMA_MODEL: z.string().default('llama3.1:8b'),

  // Demo API keys seeded on startup (change them for anything real)
  HR_API_KEY: z.string().optional(),
  FINANCE_API_KEY: z.string().optional(),
  GENERAL_API_KEY: z.string().optional(),
  REVOKED_API_KEY: z.string().optional(),

  /** Token for GET /audit (shown in the demo UI). Leave empty to disable the endpoint. */
  ADMIN_TOKEN: z.string().optional(),

  /**
   * Also serve MCP at /mcp/k/<api-key> for clients that cannot send headers
   * (e.g. ChatGPT custom MCP servers, which only support OAuth or no auth).
   * Off by default: a key inside a URL can end up in proxy logs and browser history.
   */
  ALLOW_KEY_IN_URL: z
    .enum(['true', 'false'])
    .default('false')
    .transform((v) => v === 'true'),
});

const parsed = EnvSchema.safeParse(process.env);
if (!parsed.success) {
  // eslint-disable-next-line no-console
  console.error('Invalid configuration:', parsed.error.issues);
  process.exit(1);
}

export const config = parsed.data;
export type Config = typeof config;

/** The reply used for every "missing" AND every "restricted" case, so the two can never be told apart. */
export const IDK_MESSAGE = "I don't know. I couldn't find this in the documents available to you.";

/** The reply used by get_document_section for missing and restricted sections alike. */
export const NOT_FOUND_MESSAGE = 'No matching document or section was found.';
