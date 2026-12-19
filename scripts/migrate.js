import fs from 'node:fs';
import path from 'node:path';
import { pool } from '../server/db.js';

const dir = path.resolve(process.cwd(), 'migrations');

export async function migrate({ silent = false } = {}) {
  await pool.query(`create table if not exists schema_migrations (
    filename text primary key,
    applied_at timestamptz not null default now()
  )`);
  const files = fs.readdirSync(dir).filter((f) => f.endsWith('.sql')).sort();
  const applied = new Set((await pool.query('select filename from schema_migrations')).rows.map((r) => r.filename));
  for (const f of files) {
    if (applied.has(f)) continue;
    const sql = fs.readFileSync(path.join(dir, f), 'utf8');
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      await client.query(sql);
      await client.query('insert into schema_migrations (filename) values ($1)', [f]);
      await client.query('COMMIT');
      if (!silent) console.log(`applied ${f}`);
    } catch (err) {
      await client.query('ROLLBACK');
      console.error(`migration ${f} failed:`, err.message);
      throw err;
    } finally {
      client.release();
    }
  }
  if (!silent) console.log('migrations up to date');
}

if (import.meta.url === `file://${process.argv[1]}`) {
  migrate().then(() => pool.end()).catch((err) => { console.error(err); process.exit(1); });
}
