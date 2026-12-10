import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { resolveKey } from '../auth/apiKeys.js';
import { waitForDb } from '../db/pool.js';
import { buildMcpServer } from './server.js';

/**
 * stdio entry point for MCP clients that launch a local process (e.g. Claude Desktop):
 *   KB_API_KEY=<key> DATABASE_URL=... npm run mcp:stdio
 * The key is resolved to a team exactly like the HTTP transport does.
 * Nothing is written to stdout except MCP protocol messages.
 */
async function main() {
  await waitForDb();
  const auth = await resolveKey(process.env.KB_API_KEY);
  if (!auth) {
    process.stderr.write('unauthorized: set KB_API_KEY to a valid, non-revoked API key\n');
    process.exit(1);
  }
  const server = buildMcpServer(auth);
  await server.connect(new StdioServerTransport());
}

main().catch((err) => {
  process.stderr.write(`${String(err)}\n`);
  process.exit(1);
});
