import fs from 'node:fs/promises';
import path from 'node:path';
import { agentGraph } from './graph.js';

// Writes the compiled LangGraph as Mermaid to docs/agent-graph.mmd (npm run graph).
async function main() {
  const mermaid = (await agentGraph.getGraphAsync()).drawMermaid();
  const out = path.resolve(process.cwd(), '../docs/agent-graph.mmd');
  await fs.writeFile(out, mermaid);
  console.log(mermaid);
  console.log(`\nWritten to ${out}`);
  process.exit(0);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
