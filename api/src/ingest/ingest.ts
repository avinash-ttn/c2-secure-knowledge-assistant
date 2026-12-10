import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { config } from '../config.js';
import { pool, toSqlVector } from '../db/pool.js';
import { logger } from '../logger.js';
import { embedDocuments } from '../retrieval/embeddings.js';
import { chunkSearchText, latestVersions, parseDocument, type ParsedDoc } from './chunker.js';

const PIPELINE_VERSION = '2';

export interface IngestSummary {
  skipped: boolean;
  documents: number;
  chunks: number;
  latest: string[];
  neutralized: number;
}

async function readDocs(dir: string): Promise<{ file: string; raw: string }[]> {
  const files = (await fs.readdir(dir)).filter((f) => f.endsWith('.md')).sort();
  return Promise.all(files.map(async (file) => ({ file, raw: await fs.readFile(path.join(dir, file), 'utf8') })));
}

/**
 * Parse -> chunk -> embed -> store. Skips the work when nothing changed since the
 * last run (same files, same embedding model, same pipeline version).
 */
export async function ingest(opts: { force?: boolean } = {}): Promise<IngestSummary> {
  const files = await readDocs(config.DOCS_DIR);
  if (files.length === 0) throw new Error(`No .md documents found in ${config.DOCS_DIR}`);

  const fingerprint = crypto
    .createHash('sha256')
    .update(PIPELINE_VERSION)
    .update(config.EMBEDDING_PROVIDER + config.EMBEDDING_MODEL)
    .update(JSON.stringify(files))
    .digest('hex');

  const prev = await pool.query<{ value: string }>(`SELECT value FROM meta WHERE key = 'ingest_fingerprint'`);
  if (!opts.force && prev.rows[0]?.value === fingerprint) {
    const count = await pool.query<{ n: string }>('SELECT count(*) AS n FROM chunks');
    logger.info({ chunks: Number(count.rows[0].n) }, 'documents unchanged, skipping ingest');
    return { skipped: true, documents: files.length, chunks: Number(count.rows[0].n), latest: [], neutralized: 0 };
  }

  const parsed: ParsedDoc[] = files.map(({ file, raw }) => parseDocument(raw, file));
  const latest = latestVersions(parsed.map((p) => p.meta));

  for (const p of parsed) {
    if (p.neutralized.length > 0) {
      // Only the document id and a count are logged, never the text itself.
      logger.warn({ docId: p.meta.docId, lines: p.neutralized.length }, 'neutralized suspected prompt injection');
    }
  }

  const all = parsed.flatMap((p) => p.chunks.map((c) => ({ c, meta: p.meta })));
  logger.info({ documents: parsed.length, chunks: all.length }, 'embedding chunks');
  const vectors = await embedDocuments(all.map(({ c, meta }) => chunkSearchText(meta.title, c)));

  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query('DELETE FROM chunks');
    await client.query('DELETE FROM documents');
    for (const { meta } of parsed) {
      await client.query(
        `INSERT INTO documents (doc_id, version, title, team, doc_date, status, is_latest, source_file)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8)`,
        [meta.docId, meta.version, meta.title, meta.team, meta.date, meta.status,
          latest.has(`${meta.docId}@${meta.version}`), meta.sourceFile],
      );
    }
    for (let i = 0; i < all.length; i++) {
      const { c, meta } = all[i];
      await client.query(
        `INSERT INTO chunks (id, chunk_set, doc_id, version, title, team, doc_date, is_latest,
                             section_id, section_title, chapter_title, position, content, embedding)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14)`,
        [c.id, c.chunkSet, c.docId, c.version, meta.title, meta.team, meta.date,
          latest.has(`${meta.docId}@${meta.version}`), c.sectionId, c.sectionTitle, c.chapterTitle,
          c.position, c.content, toSqlVector(vectors[i])],
      );
    }
    await client.query(
      `INSERT INTO meta (key, value) VALUES ('ingest_fingerprint', $1)
       ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value`,
      [fingerprint],
    );
    await client.query('COMMIT');
  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  } finally {
    client.release();
  }

  const summary: IngestSummary = {
    skipped: false,
    documents: parsed.length,
    chunks: all.length,
    latest: [...latest].sort(),
    neutralized: parsed.reduce((n, p) => n + p.neutralized.length, 0),
  };
  logger.info(summary, 'ingest complete');
  return summary;
}
