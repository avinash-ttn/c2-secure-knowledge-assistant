import { pool } from '../db/pool.js';
import { logger } from '../logger.js';

export type Outcome = 'answered' | 'unknown' | 'found' | 'not_found' | 'listed' | 'unauthorized' | 'invalid_request' | 'error';

export interface AuditEntry {
  channel: 'api' | 'mcp';
  tool: string;
  team: string | null;
  keyId: number | null;
  query: string | null;
  outcome: Outcome;
  resultCount?: number;
  statusCode?: number;
  latencyMs?: number;
}

/**
 * One row per call. Records who (team + key id, never the raw key), what
 * (tool + the caller's own query) and the outcome. It never records answer text
 * or document content, so restricted text cannot leak through the log.
 */
export async function audit(entry: AuditEntry): Promise<void> {
  const query = entry.query ? entry.query.slice(0, 500) : null;
  logger.info(
    { audit: true, channel: entry.channel, tool: entry.tool, team: entry.team, keyId: entry.keyId,
      outcome: entry.outcome, resultCount: entry.resultCount, statusCode: entry.statusCode, latencyMs: entry.latencyMs },
    'call',
  );
  try {
    await pool.query(
      `INSERT INTO audit_log (channel, team, key_id, tool, query, outcome, result_count, status_code, latency_ms)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)`,
      [entry.channel, entry.team, entry.keyId, entry.tool, query, entry.outcome,
        entry.resultCount ?? null, entry.statusCode ?? null, entry.latencyMs ?? null],
    );
  } catch (err) {
    logger.error({ err }, 'failed to write audit log');
  }
}

export async function recentAudit(limit = 100) {
  const res = await pool.query(
    `SELECT id, ts, channel, team, key_id, tool, query, outcome, result_count, status_code, latency_ms
       FROM audit_log ORDER BY id DESC LIMIT $1`,
    [Math.min(Math.max(limit, 1), 500)],
  );
  return res.rows;
}
