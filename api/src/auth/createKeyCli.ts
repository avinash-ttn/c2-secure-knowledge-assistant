import { migrate } from '../db/migrate.js';
import { pool, waitForDb } from '../db/pool.js';
import { generateKey, upsertKey } from './apiKeys.js';

// Usage: npm run create-key -- <name> <team>
//        npm run create-key -- --revoke <name>
async function main() {
  const args = process.argv.slice(2);
  await waitForDb();
  await migrate();
  if (args[0] === '--revoke' && args[1]) {
    const res = await pool.query('UPDATE api_keys SET revoked = true WHERE name = $1', [args[1]]);
    console.log(`Revoked ${res.rowCount} key(s) named "${args[1]}".`);
  } else if (args.length === 2) {
    const [name, team] = args;
    const key = generateKey(team);
    await upsertKey(name, team.toLowerCase(), key);
    console.log(`Created key "${name}" for team "${team}". Copy it now, it is not stored:\n${key}`);
  } else {
    console.log('Usage: npm run create-key -- <name> <team>   |   npm run create-key -- --revoke <name>');
  }
  await pool.end();
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
