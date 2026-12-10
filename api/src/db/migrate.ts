import { config } from '../config.js';
import { pool } from './pool.js';

/**
 * Idempotent schema setup. Runs on every start.
 *
 * Access control lives in this schema: every chunk carries its `team`, and every
 * read query in knowledge/service.ts filters on `team = ANY(allowedTeams)` and
 * `is_latest`, so restricted or superseded rows never leave the database.
 */
export async function migrate(): Promise<void> {
  const dim = config.EMBEDDING_DIM;
  await pool.query(`
    CREATE EXTENSION IF NOT EXISTS vector;

    CREATE TABLE IF NOT EXISTS meta (
      key   text PRIMARY KEY,
      value text NOT NULL
    );

    CREATE TABLE IF NOT EXISTS documents (
      doc_id      text NOT NULL,
      version     text NOT NULL,
      title       text NOT NULL,
      team        text NOT NULL,
      doc_date    date,
      status      text,
      is_latest   boolean NOT NULL DEFAULT false,
      source_file text NOT NULL,
      PRIMARY KEY (doc_id, version)
    );

    CREATE TABLE IF NOT EXISTS chunks (
      id             text NOT NULL,
      chunk_set      text NOT NULL,           -- 'shared' | 'subsection' | 'chapter'
      doc_id         text NOT NULL,
      version        text NOT NULL,
      title          text NOT NULL,
      team           text NOT NULL,
      doc_date       date,
      is_latest      boolean NOT NULL,
      section_id     text NOT NULL,
      section_title  text NOT NULL,
      chapter_title  text,
      position       int  NOT NULL,
      content        text NOT NULL,
      embedding      vector(${dim}) NOT NULL,
      tsv            tsvector GENERATED ALWAYS AS (
                       to_tsvector('english', coalesce(chapter_title, '') || ' ' || section_title || ' ' || content)
                     ) STORED,
      PRIMARY KEY (id, chunk_set),
      FOREIGN KEY (doc_id, version) REFERENCES documents (doc_id, version) ON DELETE CASCADE
    );

    CREATE INDEX IF NOT EXISTS chunks_access_idx ON chunks (team, is_latest, chunk_set);
    CREATE INDEX IF NOT EXISTS chunks_section_idx ON chunks (doc_id, section_id);
    CREATE INDEX IF NOT EXISTS chunks_tsv_idx ON chunks USING gin (tsv);
    CREATE INDEX IF NOT EXISTS chunks_embedding_idx ON chunks USING hnsw (embedding vector_cosine_ops);

    CREATE TABLE IF NOT EXISTS api_keys (
      id          serial PRIMARY KEY,
      name        text NOT NULL,
      team        text NOT NULL,
      key_hash    text NOT NULL UNIQUE,     -- sha256 of the key; the raw key is never stored
      key_prefix  text NOT NULL,            -- first characters, for humans only
      revoked     boolean NOT NULL DEFAULT false,
      created_at  timestamptz NOT NULL DEFAULT now()
    );

    CREATE TABLE IF NOT EXISTS audit_log (
      id           bigserial PRIMARY KEY,
      ts           timestamptz NOT NULL DEFAULT now(),
      channel      text NOT NULL,           -- 'api' | 'mcp'
      team         text,                    -- null when the key was missing/invalid
      key_id       int,
      tool         text NOT NULL,
      query        text,
      outcome      text NOT NULL,
      result_count int,
      status_code  int,
      latency_ms   int
    );
    CREATE INDEX IF NOT EXISTS audit_log_ts_idx ON audit_log (ts DESC);
  `);
}
