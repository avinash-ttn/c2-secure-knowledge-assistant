import crypto from 'node:crypto';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import express, { type Request, type Response } from 'express';
import { z } from 'zod';
import { runAgent } from '../agent/graph.js';
import { llmLabel } from '../agent/llm.js';
import { audit, recentAudit } from '../audit/audit.js';
import { getAuth, requireApiKey } from '../auth/middleware.js';
import { config, NOT_FOUND_MESSAGE } from '../config.js';
import { getDocumentSection, listSources, searchKnowledge } from '../knowledge/service.js';
import { logger } from '../logger.js';
import { buildMcpServer } from '../mcp/server.js';

const AskBody = z.object({ question: z.string().trim().min(1).max(2000) });
const SearchBody = z.object({ query: z.string().trim().min(1).max(1000), top_k: z.number().int().min(1).max(10).optional() });

export function createApp() {
  const app = express();
  app.disable('x-powered-by');
  app.use(express.json({ limit: '64kb' }));

  app.get('/health', (_req, res) => {
    res.json({ status: 'ok', llm: llmLabel(), chunkSet: config.CHUNK_SET, reranker: config.RERANKER_PROVIDER });
  });

  /** Main endpoint for company apps: ask a question, get an answer with citations or "I don't know". */
  app.post('/ask', requireApiKey('api', 'ask'), async (req: Request, res: Response) => {
    const auth = getAuth(res);
    const started = Date.now();
    const body = AskBody.safeParse(req.body);
    if (!body.success) {
      await audit({ channel: 'api', tool: 'ask', team: auth.team, keyId: auth.keyId, query: null,
        outcome: 'invalid_request', statusCode: 400, latencyMs: Date.now() - started });
      res.status(400).json({ error: 'invalid_request', message: 'Body must be {"question": "..."}' });
      return;
    }
    try {
      const result = await runAgent(body.data.question, auth.team);
      await audit({ channel: 'api', tool: 'ask', team: auth.team, keyId: auth.keyId, query: body.data.question,
        outcome: result.status === 'unknown' ? 'unknown' : 'answered', resultCount: result.citations.length,
        statusCode: 200, latencyMs: Date.now() - started });
      res.json({
        status: result.status,
        answer: result.answer,
        citations: result.citations.map((c) => ({
          doc_id: c.docId, title: c.title, version: c.version, section_id: c.sectionId, section: c.section,
        })),
        trace: result.trace,
      });
    } catch (err) {
      const e = err as { status?: number; message?: string };
      // The provider's error (e.g. 401 invalid key, 400 bad request, model not found) is safe to show:
      // it never contains document text. It makes setup problems visible in the UI and logs.
      const reason = `${e.status ? `${e.status} ` : ''}${String(e.message ?? err)}`.replace(/\s+/g, ' ').slice(0, 300);
      logger.error({ err, reason }, 'ask failed');
      await audit({ channel: 'api', tool: 'ask', team: auth.team, keyId: auth.keyId, query: body.data.question,
        outcome: 'error', statusCode: 502, latencyMs: Date.now() - started });
      res.status(502).json({ error: 'upstream_error', message: `The assistant could not answer right now (LLM error: ${reason})` });
    }
  });

  // REST mirrors of the MCP tools (same service layer, same access control).
  app.post('/search', requireApiKey('api', 'search_knowledge'), async (req, res) => {
    const auth = getAuth(res);
    const started = Date.now();
    const body = SearchBody.safeParse(req.body);
    if (!body.success) {
      res.status(400).json({ error: 'invalid_request', message: 'Body must be {"query": "..."}' });
      return;
    }
    const hits = await searchKnowledge(auth.team, body.data.query, { topK: body.data.top_k });
    await audit({ channel: 'api', tool: 'search_knowledge', team: auth.team, keyId: auth.keyId, query: body.data.query,
      outcome: hits.length ? 'found' : 'not_found', resultCount: hits.length, statusCode: 200, latencyMs: Date.now() - started });
    res.json({
      results: hits.map((h) => ({
        doc_id: h.docId, title: h.title, version: h.version, section_id: h.sectionId,
        section: h.chapterTitle ? `${h.chapterTitle} > ${h.sectionTitle}` : h.sectionTitle, score: h.score, text: h.content,
      })),
    });
  });

  app.get('/documents/:docId/sections/:sectionId', requireApiKey('api', 'get_document_section'), async (req, res) => {
    const auth = getAuth(res);
    const started = Date.now();
    const docId = String(req.params.docId);
    const sectionId = String(req.params.sectionId);
    const hit = await getDocumentSection(auth.team, docId, sectionId);
    await audit({ channel: 'api', tool: 'get_document_section', team: auth.team, keyId: auth.keyId,
      query: `${docId}#${sectionId}`, outcome: hit ? 'found' : 'not_found', resultCount: hit ? 1 : 0,
      statusCode: hit ? 200 : 404, latencyMs: Date.now() - started });
    if (!hit) {
      res.status(404).json({ error: 'not_found', message: NOT_FOUND_MESSAGE });
      return;
    }
    res.json({
      doc_id: hit.docId, title: hit.title, version: hit.version, date: hit.date, section_id: hit.sectionId,
      section: hit.chapterTitle ? `${hit.chapterTitle} > ${hit.sectionTitle}` : hit.sectionTitle, text: hit.content,
    });
  });

  app.get('/sources', requireApiKey('api', 'list_sources'), async (_req, res) => {
    const auth = getAuth(res);
    const started = Date.now();
    const sources = await listSources(auth.team);
    await audit({ channel: 'api', tool: 'list_sources', team: auth.team, keyId: auth.keyId, query: null,
      outcome: 'listed', resultCount: sources.length, statusCode: 200, latencyMs: Date.now() - started });
    res.json({
      team: auth.team,
      sources: sources.map((s) => ({ doc_id: s.docId, title: s.title, team: s.team, version: s.version, date: s.date, sections: s.sections })),
    });
  });

  /** MCP over Streamable HTTP (stateless). The API key decides the team for every tool call. */
  const handleMcp = async (req: Request, res: Response) => {
    const server = buildMcpServer(getAuth(res));
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
    res.on('close', () => {
      void transport.close();
      void server.close();
    });
    try {
      await server.connect(transport);
      await transport.handleRequest(req, res, req.body);
    } catch (err) {
      logger.error({ err }, 'mcp request failed');
      if (!res.headersSent) {
        res.status(500).json({ jsonrpc: '2.0', error: { code: -32603, message: 'Internal error' }, id: null });
      }
    }
  };
  app.post('/mcp', requireApiKey('mcp', 'mcp'), handleMcp);
  const mcpMethodNotAllowed = (_req: Request, res: Response) => {
    res.status(405).json({ jsonrpc: '2.0', error: { code: -32000, message: 'Method not allowed.' }, id: null });
  };
  app.get('/mcp', mcpMethodNotAllowed);
  app.delete('/mcp', mcpMethodNotAllowed);

  // Key-in-URL variant for MCP clients that cannot send an API key header (ChatGPT).
  if (config.ALLOW_KEY_IN_URL) {
    app.post('/mcp/k/:key', requireApiKey('mcp', 'mcp'), handleMcp);
    app.get('/mcp/k/:key', mcpMethodNotAllowed);
    app.delete('/mcp/k/:key', mcpMethodNotAllowed);
  }

  /** Audit log viewer for the demo UI. Needs ADMIN_TOKEN; disabled when it is not set. */
  app.get('/audit', async (req, res) => {
    const token = req.header('x-admin-token') ?? '';
    const expected = config.ADMIN_TOKEN ?? '';
    const ok = expected.length > 0 && token.length === expected.length &&
      crypto.timingSafeEqual(Buffer.from(token), Buffer.from(expected));
    if (!ok) {
      res.status(401).json({ error: 'unauthorized', message: 'A valid admin token is required.' });
      return;
    }
    res.json({ entries: await recentAudit(Number(req.query.limit ?? 100)) });
  });

  app.use((_req, res) => {
    res.status(404).json({ error: 'not_found' });
  });

  return app;
}
