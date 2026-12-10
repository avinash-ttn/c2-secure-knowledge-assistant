import { config } from '../config.js';
import { pool, toSqlVector } from '../db/pool.js';
import { embedQuery } from '../retrieval/embeddings.js';
import { rerank, rerankerEnabled } from '../retrieval/reranker.js';
import { chunkSearchText } from '../ingest/chunker.js';

/**
 * The ONLY module that reads document content. Every function takes the caller's
 * team (resolved from the API key by the auth layer, never from user input) and
 * every SQL statement filters on it. The MCP tools, the REST endpoints and the
 * LangGraph agent all go through here, so they share one access-control path.
 */

export interface SectionHit {
  chunkId: string;
  docId: string;
  title: string;
  version: string;
  date: string | null;
  sectionId: string;
  sectionTitle: string;
  chapterTitle: string | null;
  content: string;
  score: number;
}

export interface SourceInfo {
  docId: string;
  title: string;
  team: string;
  version: string;
  date: string | null;
  sections: number;
}

/** Documents tagged `all` are visible to every key; otherwise only the key's own team. */
export function allowedTeams(team: string): string[] {
  return team === 'all' ? ['all'] : ['all', team];
}

function chunkSets(set: 'subsection' | 'chapter'): string[] {
  return ['shared', set];
}

interface Row {
  id: string;
  doc_id: string;
  title: string;
  version: string;
  doc_date: string | null;
  section_id: string;
  section_title: string;
  chapter_title: string | null;
  content: string;
  vscore?: number;
}

const COLS = `id, doc_id, title, version, to_char(doc_date, 'YYYY-MM-DD') AS doc_date, section_id, section_title, chapter_title, content`;

function toHit(r: Row, score: number): SectionHit {
  return {
    chunkId: r.id,
    docId: r.doc_id,
    title: r.title,
    version: r.version,
    date: r.doc_date,
    sectionId: r.section_id,
    sectionTitle: r.section_title,
    chapterTitle: r.chapter_title,
    content: r.content,
    score: Math.round(score * 1000) / 1000,
  };
}

export interface SearchOptions {
  topK?: number;
  chunkSet?: 'subsection' | 'chapter';
  /** When false, return the top results even if they are below the relevance threshold (used by eval). */
  applyThreshold?: boolean;
}

/**
 * Hybrid retrieval: vector search + keyword (full-text) search, merged with
 * reciprocal rank fusion, then reranked by a cross-encoder. Results below the
 * relevance threshold are dropped, so an empty list means "nothing relevant".
 */
export async function searchKnowledge(team: string, query: string, opts: SearchOptions = {}): Promise<SectionHit[]> {
  const topK = opts.topK ?? config.TOP_K;
  const sets = chunkSets(opts.chunkSet ?? config.CHUNK_SET);
  const teams = allowedTeams(team);
  const vec = toSqlVector(await embedQuery(query));
  const n = config.CANDIDATES;

  const [vectorRes, keywordRes] = await Promise.all([
    pool.query<Row>(
      `SELECT ${COLS}, 1 - (embedding <=> $1) AS vscore
         FROM chunks
        WHERE team = ANY($2) AND is_latest AND chunk_set = ANY($3)
        ORDER BY embedding <=> $1
        LIMIT $4`,
      [vec, teams, sets, n],
    ),
    pool.query<Row>(
      `WITH q AS (
         SELECT NULLIF(replace(plainto_tsquery('english', $1)::text, '&', '|'), '')::tsquery AS tq
       )
       SELECT ${COLS}, 1 - (embedding <=> $5) AS vscore
         FROM chunks, q
        WHERE q.tq IS NOT NULL AND tsv @@ q.tq
          AND team = ANY($2) AND is_latest AND chunk_set = ANY($3)
        ORDER BY ts_rank_cd(tsv, q.tq) DESC
        LIMIT $4`,
      [query, teams, sets, n, vec],
    ),
  ]);

  // Reciprocal rank fusion of the two lists.
  const fused = new Map<string, { row: Row; rrf: number }>();
  const add = (rows: Row[]) =>
    rows.forEach((row, rank) => {
      const cur = fused.get(row.id) ?? { row, rrf: 0 };
      cur.rrf += 1 / (60 + rank + 1);
      fused.set(row.id, cur);
    });
  add(vectorRes.rows);
  add(keywordRes.rows);
  const candidates = [...fused.values()].sort((a, b) => b.rrf - a.rrf).slice(0, n);

  let ranked: { row: Row; score: number }[];
  let threshold: number;
  if (rerankerEnabled()) {
    const scores = await rerank(query, candidates.map(({ row }) => chunkSearchText(row.title, {
      sectionTitle: row.section_title, chapterTitle: row.chapter_title, content: row.content,
    })));
    ranked = candidates.map(({ row }, i) => ({ row, score: scores[i] }));
    threshold = config.MIN_RERANK_SCORE;
  } else {
    ranked = candidates.map(({ row }) => ({ row, score: Number(row.vscore ?? 0) }));
    threshold = config.MIN_VECTOR_SCORE;
  }
  ranked.sort((a, b) => b.score - a.score);

  const kept = opts.applyThreshold === false ? ranked : ranked.filter((r) => r.score >= threshold);
  return kept.slice(0, topK).map(({ row, score }) => toHit(row, score));
}

/**
 * Fetch one section. A section the caller may not see and a section that does not
 * exist both return null, from the same single query, so the response (and its
 * timing) cannot reveal that a restricted document exists.
 */
export async function getDocumentSection(team: string, docId: string, sectionId: string): Promise<SectionHit | null> {
  const res = await pool.query<Row>(
    `SELECT ${COLS}
       FROM chunks
      WHERE doc_id = $1 AND section_id = $2 AND team = ANY($3) AND is_latest
      ORDER BY CASE chunk_set WHEN 'shared' THEN 0 WHEN 'subsection' THEN 1 ELSE 2 END
      LIMIT 1`,
    [docId, sectionId, allowedTeams(team)],
  );
  return res.rows[0] ? toHit(res.rows[0], 1) : null;
}

/** Latest version of every document the caller's team may see. */
export async function listSources(team: string): Promise<SourceInfo[]> {
  const res = await pool.query<{
    doc_id: string; title: string; team: string; version: string; doc_date: string | null; sections: string;
  }>(
    `SELECT d.doc_id, d.title, d.team, d.version, to_char(d.doc_date, 'YYYY-MM-DD') AS doc_date,
            (SELECT count(*) FROM chunks c
              WHERE c.doc_id = d.doc_id AND c.version = d.version AND c.chunk_set IN ('shared','subsection')) AS sections
       FROM documents d
      WHERE d.team = ANY($1) AND d.is_latest
      ORDER BY d.team, d.title`,
    [allowedTeams(team)],
  );
  return res.rows.map((r) => ({
    docId: r.doc_id,
    title: r.title,
    team: r.team,
    version: r.version,
    date: r.doc_date,
    sections: Number(r.sections),
  }));
}
