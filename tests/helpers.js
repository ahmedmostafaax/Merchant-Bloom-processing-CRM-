process.env.DATABASE_URL = process.env.TEST_DATABASE_URL || process.env.DATABASE_URL || 'postgres://mb@localhost:55432/mb_test';
process.env.SESSION_SECRET = process.env.SESSION_SECRET || 'test-secret-0123456789abcdef';
process.env.VAULT_KEY = process.env.VAULT_KEY || 'bWVyY2hhbnQtYmxvb20tdGVzdC1rZXktMzJieXRlcyE=';
process.env.NODE_ENV = 'test';
// The seed has no default password any more, so the harness supplies one explicitly.
process.env.SEED_PASSWORD = process.env.SEED_PASSWORD || 'Bloom-Demo-2026!';
process.env.DOC_ROOT = process.env.DOC_ROOT || './synthetic-documents';

const TABLES = ['payouts', 'holds', 'deposit_applications', 'deposits', 'pay_order_lines', 'pay_order_terms',
  'pay_order_versions', 'corrections', 'residual_lines', 'import_rows', 'import_batches', 'exceptions',
  'lead_stage_history', 'leads', 'documents', 'terminals', 'assignments', 'processing_accounts', 'locations',
  'contacts', 'business_owners', 'businesses', 'legal_owners', 'audit_log', 'login_attempts', 'users', 'partners'];

export async function freshDb() {
  const { pool } = await import('../server/db.js');
  const { migrate } = await import('../scripts/migrate.js');
  await pool.query('drop schema public cascade');
  await pool.query('create schema public');
  await migrate({ silent: true });
}

export async function seedDemo(opts = {}) {
  const { seed } = await import('../scripts/seed.js');
  return seed({ resetFirst: false, ...opts });
}

export async function startApp() {
  const { createApp } = await import('../server/app.js');
  const app = createApp({});
  const server = await new Promise((resolve) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });
  const baseUrl = `http://127.0.0.1:${server.address().port}`;
  return {
    baseUrl,
    close: () => new Promise((resolve) => server.close(resolve)),
  };
}

/** Tiny fetch wrapper with a cookie slot, mirroring what the browser does. */
export function client(baseUrl) {
  let cookie = null;
  async function call(path, { method, body, raw = false, cookieOverride, headers: extraHeaders } = {}) {
    const verb = method || (body === undefined ? 'GET' : 'POST');
    const headers = { ...(extraHeaders || {}) };
    if (body !== undefined) headers['content-type'] = 'application/json';
    const useCookie = cookieOverride === undefined ? cookie : cookieOverride;
    if (useCookie) headers.cookie = useCookie;
    const res = await fetch(`${baseUrl}${path}`, {
      method: verb,
      headers,
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const set = res.headers.get('set-cookie');
    if (set) {
      const pair = set.split(';')[0];
      if (pair.endsWith('=')) cookie = null; else cookie = pair;
    }
    const text = await res.text();
    let json = null;
    if (!raw) { try { json = JSON.parse(text); } catch { json = null; } }
    return { status: res.status, json, text, headers: res.headers };
  }
  return {
    call,
    login: (email, password = 'Bloom-Demo-2026!', totp) => call('/api/auth/login', { method: 'POST', body: { email, password, totp } }),
    get cookie() { return cookie; },
    set cookie(v) { cookie = v; },
  };
}

export async function closePool() {
  const { pool } = await import('../server/db.js');
  await pool.end();
}

export async function dbQuery(text, params) {
  const { pool } = await import('../server/db.js');
  return pool.query(text, params);
}

/** Test fixture helper: attach a seeded document to a processing account. */
export async function attachDocumentToAccount(documentNamePrefix, accountId) {
  const { one } = await import('../server/db.js');
  return one(
    `update documents set processing_account_id = $1 where name like $2 returning id, name`,
    [accountId, `${documentNamePrefix}%`],
  );
}
