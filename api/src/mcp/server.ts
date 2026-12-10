import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import type { AuthContext } from '../auth/apiKeys.js';
import { audit } from '../audit/audit.js';
import { NOT_FOUND_MESSAGE } from '../config.js';
import { getDocumentSection, listSources, searchKnowledge } from '../knowledge/service.js';
import { logger } from '../logger.js';

const NO_RESULTS_MESSAGE = 'No relevant information was found in the documents available to you.';

function text(value: unknown) {
  return { content: [{ type: 'text' as const, text: typeof value === 'string' ? value : JSON.stringify(value, null, 2) }] };
}

/**
 * Build an MCP server bound to ONE authenticated caller. The team comes from the
 * API key (passed in as `auth`), so no tool argument can change what is visible.
 */
export function buildMcpServer(auth: AuthContext, channel: 'mcp' = 'mcp'): McpServer {
  const server = new McpServer({ name: 'secure-knowledge-assistant', version: '1.0.0' });

  server.registerTool(
    'search_knowledge',
    {
      title: 'Search company knowledge',
      description:
        'Search the company documents you are allowed to see. Returns the most relevant sections with ' +
        'document id, title, section id and text. Cite the document title and section in any answer. ' +
        'If nothing relevant is returned, say you do not know.',
      inputSchema: {
        query: z.string().min(1).max(1000).describe('The question or keywords to search for'),
        top_k: z.number().int().min(1).max(10).optional().describe('How many sections to return (default 5)'),
      },
    },
    async ({ query, top_k }) => {
      const started = Date.now();
      try {
        const hits = await searchKnowledge(auth.team, query, { topK: top_k });
        await audit({ channel, tool: 'search_knowledge', team: auth.team, keyId: auth.keyId, query,
          outcome: hits.length ? 'found' : 'not_found', resultCount: hits.length, latencyMs: Date.now() - started });
        if (hits.length === 0) return text(NO_RESULTS_MESSAGE);
        return text({
          results: hits.map((h) => ({
            doc_id: h.docId, title: h.title, version: h.version, section_id: h.sectionId,
            section: h.chapterTitle ? `${h.chapterTitle} > ${h.sectionTitle}` : h.sectionTitle,
            score: h.score, text: h.content,
          })),
        });
      } catch (err) {
        logger.error({ err }, 'search_knowledge failed');
        await audit({ channel, tool: 'search_knowledge', team: auth.team, keyId: auth.keyId, query,
          outcome: 'error', latencyMs: Date.now() - started });
        return { ...text('Search failed. Please try again.'), isError: true };
      }
    },
  );

  server.registerTool(
    'get_document_section',
    {
      title: 'Get a document section',
      description: 'Return the full text of one section, by document id and section id (as returned by search_knowledge).',
      inputSchema: {
        doc_id: z.string().min(1).max(200),
        section_id: z.string().min(1).max(200),
      },
    },
    async ({ doc_id, section_id }) => {
      const started = Date.now();
      const hit = await getDocumentSection(auth.team, doc_id, section_id);
      await audit({ channel, tool: 'get_document_section', team: auth.team, keyId: auth.keyId,
        query: `${doc_id}#${section_id}`, outcome: hit ? 'found' : 'not_found', resultCount: hit ? 1 : 0,
        latencyMs: Date.now() - started });
      // Missing and restricted sections get exactly the same reply.
      if (!hit) return text(NOT_FOUND_MESSAGE);
      return text({
        doc_id: hit.docId, title: hit.title, version: hit.version, date: hit.date,
        section_id: hit.sectionId, section: hit.chapterTitle ? `${hit.chapterTitle} > ${hit.sectionTitle}` : hit.sectionTitle,
        text: hit.content,
      });
    },
  );

  server.registerTool(
    'list_sources',
    {
      title: 'List available sources',
      description: 'List the documents (latest versions only) that you are allowed to search.',
      inputSchema: {},
    },
    async () => {
      const started = Date.now();
      const sources = await listSources(auth.team);
      await audit({ channel, tool: 'list_sources', team: auth.team, keyId: auth.keyId, query: null,
        outcome: 'listed', resultCount: sources.length, latencyMs: Date.now() - started });
      return text({
        sources: sources.map((s) => ({ doc_id: s.docId, title: s.title, version: s.version, date: s.date, sections: s.sections })),
      });
    },
  );

  return server;
}
