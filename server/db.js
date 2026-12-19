import pg from 'pg';

const { Pool } = pg;

// Dates are calendar dates, not instants: keep them as 'YYYY-MM-DD' strings so a timezone
// can never shift a term boundary by a day.
pg.types.setTypeParser(1082, (v) => v);
// bigint counts arrive as strings from pg; money is handled in Number only where safe.

// A single pool per process. DATABASE_URL must be set (Render/Neon inject it).
export const pool = new Pool({
  connectionString: process.env.DATABASE_URL,
  max: Number(process.env.PGPOOL_MAX || 5),
  ssl: process.env.PGSSL === 'off' ? false : (process.env.NODE_ENV === 'production' ? { rejectUnauthorized: false } : false),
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

export async function closePool() {
  await pool.end();
}
