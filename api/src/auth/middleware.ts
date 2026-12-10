import type { NextFunction, Request, Response } from 'express';
import { audit } from '../audit/audit.js';
import { resolveKey, type AuthContext } from './apiKeys.js';

/** Read the key from `x-api-key` or `Authorization: Bearer <key>`. */
export function extractKey(req: Request): string | null {
  const header = req.header('x-api-key');
  if (header) return header.trim();
  const auth = req.header('authorization');
  if (auth && /^bearer\s+/i.test(auth)) return auth.replace(/^bearer\s+/i, '').trim();
  // Only set by the /mcp/k/:key route, which exists only when ALLOW_KEY_IN_URL=true.
  const fromPath = req.params?.key;
  if (typeof fromPath === 'string' && fromPath) return fromPath.trim();
  return null;
}

export function getAuth(res: Response): AuthContext {
  const auth = res.locals.auth as AuthContext | undefined;
  if (!auth) throw new Error('requireApiKey middleware did not run');
  return auth;
}

/**
 * Missing, unknown and revoked keys all get the same 401 body. The resolved team
 * is stored in res.locals and is the only source of the caller's permissions.
 */
export function requireApiKey(channel: 'api' | 'mcp', tool: string) {
  return async (req: Request, res: Response, next: NextFunction) => {
    const started = Date.now();
    const auth = await resolveKey(extractKey(req));
    if (!auth) {
      await audit({
        channel, tool, team: null, keyId: null, query: null, outcome: 'unauthorized',
        statusCode: 401, latencyMs: Date.now() - started,
      });
      res.status(401).json({ error: 'unauthorized', message: 'A valid API key is required.' });
      return;
    }
    res.locals.auth = auth;
    next();
  };
}
