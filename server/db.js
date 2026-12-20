import pg from 'pg';
import { sslConfig } from './lib/pg-tls.js';

const { Pool } = pg;

// Dates are calendar dates, not instants: keep them as 'YYYY-MM-DD' strings so a timezone
// can never shift a term boundary by a day.
pg.types.setTypeParser(1082, (v) => v);
// bigint counts arrive as strings from pg; money is handled in Number only where safe.

// A single pool per process. DATABASE_URL must be set (Render/Neon inject it).
// TLS is decided in one place (lib/pg-tls.js): verified in production, plain TCP locally, and the
// connection string's own sslmode is not consulted because this ssl option always wins.
export const pool = new Pool({
  connectionString: process.env.DATABASE_URL,
  max: Number(process.env.PGPOOL_MAX || 5),
  ssl: sslConfig(),
});

export function query(text, params) {
  return pool.query(text, params);
}

export async function one(text, params) {
  const r = await pool.query(text, params);
  return r.rows[0] || null;
}

export async function many(text, params) {
  const r = await pool.query(text, params);
  return r.rows;
}

/** Run fn(client) inside a transaction; rolls back on throw. */
export async function withTx(fn) {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const out = await fn(client);
    await client.query('COMMIT');
    return out;
  } catch (err) {
    try { await client.query('ROLLBACK'); } catch { /* ignore */ }
    throw err;
  } finally {
    client.release();
  }
}

/**
 * Run fn() while holding a Postgres advisory lock. Two instances that reach the same moment - both
 * booting, both seeding, both publishing - take turns instead of interleaving. Session-scoped, so it
 * is released in the finally even when fn throws.
 */
export async function withAdvisoryLock(name, fn) {
  const client = await pool.connect();
  try {
    await client.query('select pg_advisory_lock(hashtextextended($1, 0))', [name]);
    return await fn();
  } finally {
    try { await client.query('select pg_advisory_unlock(hashtextextended($1, 0))', [name]); } catch { /* connection already gone */ }
    client.release();
  }
}

export async function closePool() {
  await pool.end();
}
