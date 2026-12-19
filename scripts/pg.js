import EmbeddedPostgres from 'embedded-postgres';

// Local development helper only. Production uses a managed Postgres (Neon) through DATABASE_URL.
const action = process.argv[2] || 'start';

const pg = new EmbeddedPostgres({
  databaseDir: process.env.PG_DATA_DIR || '/tmp/mb-pgdata',
  user: 'mb',
  password: 'mb',
  port: Number(process.env.PGPORT || 55432),
  persistent: true,
});

if (action === 'start') {
  await pg.initialise();
  await pg.start();
  await pg.createDatabase('mb_dev').catch(() => {});
  await pg.createDatabase('mb_test').catch(() => {});
  console.log('local postgres on 55432 (databases: mb_dev, mb_test)');
} else if (action === 'stop') {
  await pg.stop();
  console.log('local postgres stopped');
} else {
  console.log('usage: node scripts/pg.js [start|stop]');
}
