import { migrate } from '../db/migrate.js';
import { pool, waitForDb } from '../db/pool.js';
import { ingest } from './ingest.js';

// Usage: npm run ingest            (skips if nothing changed)
//        npm run ingest -- --force (always re-index)
async function main() {
  await waitForDb();
  await migrate();
  const summary = await ingest({ force: process.argv.includes('--force') });
  console.log(JSON.stringify(summary, null, 2));
  await pool.end();
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
