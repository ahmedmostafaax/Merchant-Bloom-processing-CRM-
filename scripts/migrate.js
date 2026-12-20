import fs from 'node:fs';
import path from 'node:path';
import { pool } from '../server/db.js';

const defaultDir = path.resolve(process.cwd(), 'migrations');

export async function migrate({ silent = false, dir = defaultDir } = {}) {
  // Two instances booting together both run this. One advisory lock around the whole run means the
  // second waits and then finds nothing to do, instead of applying the same file twice.
  const lock = await pool.connect();
  try {
    await lock.query('select pg_advisory_lock(hashtextextended($1, 0))', ['merchant-bloom:migrate']);
    await lock.query(`create table if not exists schema_migrations (
      filename text primary key,
      applied_at timestamptz not null default now()
    )`);
    const files = fs.readdirSync(dir).filter((f) => f.endsWith('.sql')).sort();
    const applied = new Set((await lock.query('select filename from schema_migrations')).rows.map((r) => r.filename));
    for (const f of files) {
      if (applied.has(f)) continue;
      const sql = fs.readFileSync(path.join(dir, f), 'utf8');
      try {
        await lock.query('BEGIN');
        await lock.query(sql);
        await lock.query('insert into schema_migrations (filename) values ($1)', [f]);
        await lock.query('COMMIT');
        if (!silent) console.log(`applied ${f}`);
      } catch (err) {
        await lock.query('ROLLBACK');
        console.error(`migration ${f} failed:`, err.message);
        throw err;
      }
    }
    if (!silent) console.log('migrations up to date');
  } finally {
    try { await lock.query('select pg_advisory_unlock(hashtextextended($1, 0))', ['merchant-bloom:migrate']); } catch { /* connection gone */ }
    lock.release();
  }
}

if (import.meta.url === `file://${process.argv[1]}`) {
  migrate().then(() => pool.end()).catch((err) => { console.error(err); process.exit(1); });
}
