import { seedKeysFromEnv } from './auth/apiKeys.js';
import { config } from './config.js';
import { migrate } from './db/migrate.js';
import { pool, waitForDb } from './db/pool.js';
import { createApp } from './http/app.js';
import { ingest } from './ingest/ingest.js';
import { logger } from './logger.js';
import { warmUpEmbeddings } from './retrieval/embeddings.js';
import { warmUpReranker } from './retrieval/reranker.js';
import { llmLabel } from './agent/llm.js';

async function main() {
  await waitForDb();
  await migrate();
  await seedKeysFromEnv();
  if (config.INGEST_ON_START) await ingest();
  await warmUpEmbeddings();
  await warmUpReranker();

  const server = createApp().listen(config.PORT, () => {
    logger.info({ port: config.PORT, llm: llmLabel(), chunkSet: config.CHUNK_SET }, 'secure knowledge assistant listening');
  });

  const shutdown = () => {
    logger.info('shutting down');
    server.close(() => void pool.end().then(() => process.exit(0)));
  };
  process.on('SIGTERM', shutdown);
  process.on('SIGINT', shutdown);
}

main().catch((err) => {
  logger.fatal({ err }, 'failed to start');
  process.exit(1);
});
