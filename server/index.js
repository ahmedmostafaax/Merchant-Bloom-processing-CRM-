import next from 'next';
import { assertEnvironment, assertStrongSecret } from './config.js';
import { createApp } from './app.js';
import { pool } from './db.js';
import { migrate } from '../scripts/migrate.js';

// NODE_ENV is not guessed here: a deployment that forgot it must stop, not come up with the
// production protections off.
const mode = assertEnvironment();
assertStrongSecret();

const port = Number(process.env.PORT || 3000);
const dev = mode !== 'production';

// Schema first: a fresh database self-migrates on boot, an existing one is a no-op.
await migrate({ silent: true });
if (process.env.SEED_DEMO === 'true') {
  const { seed } = await import('../scripts/seed.js');
  const result = await seed({ resetFirst: false });
  if (!result.skipped) console.log('demo data seeded');
}

const nextApp = next({ dev, dir: 'web' });
const handle = nextApp.getRequestHandler();

await nextApp.prepare();
const app = createApp({ nextHandler: (req, res) => handle(req, res) });

const server = app.listen(port, () => {
  console.log(`Merchant Bloom CRM listening on ${port} (${mode})`);
});

async function shutdown(signal) {
  console.log(`${signal} received, shutting down`);
  server.close(() => {
    pool.end().catch(() => {}).finally(() => process.exit(0));
  });
  setTimeout(() => process.exit(0), 8000);
}
process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));
