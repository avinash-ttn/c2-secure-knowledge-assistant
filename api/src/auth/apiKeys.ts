import crypto from 'node:crypto';
import { config } from '../config.js';
import { pool } from '../db/pool.js';
import { logger } from '../logger.js';

export interface AuthContext {
  keyId: number;
  keyName: string;
  team: string;
}

/** Keys are stored only as SHA-256 hashes. */
export function hashKey(key: string): string {
  return crypto.createHash('sha256').update(key, 'utf8').digest('hex');
}

export function generateKey(team: string): string {
  return `ska_${team}_${crypto.randomBytes(24).toString('base64url')}`;
}

/** Resolve a raw key to its team. Returns null for missing, unknown or revoked keys. */
export async function resolveKey(rawKey: string | undefined | null): Promise<AuthContext | null> {
  if (!rawKey || rawKey.length < 8 || rawKey.length > 200) return null;
  const res = await pool.query<{ id: number; name: string; team: string; revoked: boolean }>(
    'SELECT id, name, team, revoked FROM api_keys WHERE key_hash = $1',
    [hashKey(rawKey)],
  );
  const row = res.rows[0];
  if (!row || row.revoked) return null;
  return { keyId: row.id, keyName: row.name, team: row.team };
}

export async function upsertKey(name: string, team: string, rawKey: string, revoked = false): Promise<void> {
  await pool.query(
    `INSERT INTO api_keys (name, team, key_hash, key_prefix, revoked)
     VALUES ($1, $2, $3, $4, $5)
     ON CONFLICT (key_hash) DO UPDATE SET name = EXCLUDED.name, team = EXCLUDED.team, revoked = EXCLUDED.revoked`,
    [name, team, hashKey(rawKey), rawKey.slice(0, 8), revoked],
  );
}

/** Seed the demo keys from the environment (hr_key, finance_key, general_key and one revoked key). */
export async function seedKeysFromEnv(): Promise<void> {
  const seeds: [string, string, string | undefined, boolean][] = [
    ['hr_key', 'hr', config.HR_API_KEY, false],
    ['finance_key', 'finance', config.FINANCE_API_KEY, false],
    ['general_key', 'general', config.GENERAL_API_KEY, false],
    ['revoked_key', 'finance', config.REVOKED_API_KEY, true],
  ];
  for (const [name, team, key, revoked] of seeds) {
    if (key) await upsertKey(name, team, key, revoked);
  }
  logger.info({ seeded: seeds.filter((s) => s[2]).map((s) => s[0]) }, 'api keys seeded');
}
