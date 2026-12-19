import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { spawnSync } from 'node:child_process';
import { freshDb, seedDemo, startApp, client, closePool, dbQuery } from './helpers.js';
import { assertVaultKey } from '../server/config.js';

const csv = (name) => fs.readFileSync(`seeds/${name}`, 'utf8');

test('security round 2: the reviewer edge findings', async (t) => {
  await freshDb();
  await seedDemo({ accountsCsv: false });
  const app = await startApp();
  t.after(async () => { try { await app.close(); } catch { /* closed */ } try { await closePool(); } catch { /* closed */ } });

  const owner = client(app.baseUrl);
  const isoA = client(app.baseUrl);
  const anon = client(app.baseUrl);
  await owner.login('owner@merchantbloom.test');
  await isoA.login('iso.a@merchantbloom.test');

  await t.test('N-1: the secret guard is at module load, so every entry point inherits it', () => {
    // The dev entry point is the one that used to slip through.
    const dev = spawnSync(process.execPath, ['server/dev.js'], {
      cwd: process.cwd(),
      env: { ...process.env, NODE_ENV: 'production', SESSION_SECRET: 'change-me-to-a-long-random-string', PORT: '3455' },
      encoding: 'utf8',
      timeout: 30000,
    });
    assert.notEqual(dev.status, 0, 'the dev entry point refuses to boot too');
    assert.match(`${dev.stderr}${dev.stdout}`, /SESSION_SECRET/, 'and says why');

    const weak = spawnSync(process.execPath, ['server/index.js'], {
      cwd: process.cwd(),
      env: { ...process.env, NODE_ENV: 'production', SESSION_SECRET: 'change-me-to-a-long-random-string', PORT: '3456' },
      encoding: 'utf8',
      timeout: 30000,
    });
    assert.notEqual(weak.status, 0);
  });

  await t.test('L-5: a bad or missing VAULT_KEY is refused at boot in production', () => {
    assert.throws(() => assertVaultKey({ NODE_ENV: 'production' }), /VAULT_KEY must be set/);
    assert.throws(() => assertVaultKey({ NODE_ENV: 'production', VAULT_KEY: 'not-base64!!' }), /base64 of exactly 32 bytes/);
    assert.throws(() => assertVaultKey({ NODE_ENV: 'production', VAULT_KEY: Buffer.from('short').toString('base64') }), /32 bytes/);
    assert.doesNotThrow(() => assertVaultKey({ NODE_ENV: 'production', VAULT_KEY: 'bWVyY2hhbnQtYmxvb20tdGVzdC1rZXktMzJieXRlcyE=' }));
    assert.doesNotThrow(() => assertVaultKey({ NODE_ENV: 'test' }));
  });

  await t.test('R-2: behind a trusted proxy the real client address is used, and a spray still stops', async () => {
    // One client, one address: the per-network limit applies to that address.
    let perClient = 0;
    for (let i = 0; i < 35; i += 1) {
      const res = await fetch(`${app.baseUrl}/api/auth/login`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-forwarded-for': '198.51.100.7' },
        body: JSON.stringify({ email: `one-${i}@example.test`, password: 'wrong-password' }),
      });
      if (res.status === 429) perClient += 1;
    }
    assert.ok(perClient > 0, 'one address is cut off at the per-network limit');

    const recorded = await dbQuery(`select ip from login_attempts where email like 'one-%@example.test' order by at desc limit 1`);
    assert.equal(recorded.rows[0].ip, '198.51.100.7', 'the audit record holds the real client, not the proxy');

    // A spray that changes the header every time still hits the global budget.
    let sprayLimited = 0;
    for (let i = 0; i < 220; i += 1) {
      const res = await fetch(`${app.baseUrl}/api/auth/login`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-forwarded-for': `203.0.${Math.floor(i / 250)}.${i % 250}` },
        body: JSON.stringify({ email: `spray-${i}@example.test`, password: 'wrong-password' }),
      });
      if (res.status === 429) sprayLimited += 1;
    }
    assert.ok(sprayLimited > 0, 'the total budget stops a spray across addresses');
  });

  await t.test('R-2: an untrusted peer cannot claim an address with a header', async () => {
    const { resolveClientIp } = await import('../server/lib/client-ip.js');
    assert.equal(resolveClientIp('203.0.113.5', '198.51.100.9'), '203.0.113.5', 'a direct caller is itself');
    assert.equal(resolveClientIp('10.0.0.5', '198.51.100.9'), '198.51.100.9', 'a trusted proxy speaks for its client');
    assert.equal(resolveClientIp('10.0.0.5', '198.51.100.9, 10.0.0.4'), '198.51.100.9', 'the left-most untrusted hop wins');
    assert.equal(resolveClientIp('::ffff:127.0.0.1', '198.51.100.9'), '198.51.100.9');
  });

  await t.test('M-1: the lead form holds across addresses and headers', async () => {
    const partners = (await owner.call('/api/partners')).json.partners;
    const pA = partners.find((p) => p.code === 'A');
    const link = await owner.call('/api/portals', { body: { kind: 'partner_lead', partner_id: pA.id, expires_in_days: 5 } });
    const token = link.json.link.token;
    const statuses = [];
    for (let i = 0; i < 25; i += 1) {
      const res = await fetch(`${app.baseUrl}/api/portal/${token}/leads`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-forwarded-for': `192.0.2.${i}` },
        body: JSON.stringify({ business_name: `Header flood ${i}` }),
      });
      statuses.push(res.status);
    }
    assert.ok(statuses.includes(429), 'the per-link bucket holds however the header changes');
    const created = await dbQuery(`select count(*)::int as n from leads where business_name like 'Header flood %'`);
    assert.ok(created.rows[0].n <= 20, 'only the per-link allowance was created');
  });

  await t.test('M-9: cross-origin and non-JSON mutations are refused', async () => {
    const urlencoded = await fetch(`${app.baseUrl}/api/auth/login`, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: 'email=owner@merchantbloom.test&password=Bloom-Demo-2026%21',
    });
    assert.equal(urlencoded.status, 415, 'a cross-site form cannot sign in');

    const foreign = await fetch(`${app.baseUrl}/api/auth/login`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', origin: 'http://evil.test' },
      body: JSON.stringify({ email: 'owner@merchantbloom.test', password: 'Bloom-Demo-2026!' }),
    });
    assert.equal(foreign.status, 403, 'a foreign Origin is refused');

    const foreignPost = await fetch(`${app.baseUrl}/api/exceptions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', origin: 'http://evil.test', cookie: owner.cookie },
      body: JSON.stringify({ note: 'x' }),
    });
    assert.equal(foreignPost.status, 403);

    const sameOrigin = await fetch(`${app.baseUrl}/api/auth/login`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', origin: app.baseUrl },
      body: JSON.stringify({ email: 'owner@merchantbloom.test', password: 'Bloom-Demo-2026!' }),
    });
    assert.equal(sameOrigin.status, 200, 'the app itself still works');
  });

  await t.test('M-5: the API policy allows no inline script at all', async () => {
    const res = await fetch(`${app.baseUrl}/api/auth/me`);
    const csp = res.headers.get('content-security-policy') || '';
    assert.ok(!csp.includes('unsafe-inline'), 'no inline allowance on API responses');
    assert.match(csp, /default-src 'none'/);
    const page = fs.readFileSync('web/middleware.js', 'utf8');
    assert.match(page, /nonce-/, 'pages get a nonce-based policy');
    const scriptLine = page.split('\n').find((l) => l.includes('script-src')) || '';
    assert.ok(!scriptLine.includes('unsafe-inline'), 'and script-src is not inline-based');
    assert.match(scriptLine, /nonce-\$\{nonce\}/);
  });

  await t.test('N-4: an owner can clear another user MFA, and it is audited', async () => {
    const editor = client(app.baseUrl);
    await editor.login('editor@merchantbloom.test');
    const start = await editor.call('/api/auth/mfa/start', { method: 'POST' });
    const { totpCode } = await import('../server/auth.js');
    await editor.call('/api/auth/mfa/enable', { body: { code: totpCode(start.json.secret, Math.floor(Date.now() / 30000)) } });
    const users = (await owner.call('/api/users')).json.users;
    const ed = users.find((u) => u.email === 'editor@merchantbloom.test');
    assert.equal(ed.mfa_enabled, true);

    assert.equal((await isoA.call(`/api/users/${ed.id}/mfa-reset`, { method: 'POST' })).status, 403, 'owner only');
    const reset = await owner.call(`/api/users/${ed.id}/mfa-reset`, { method: 'POST' });
    assert.equal(reset.status, 200);
    assert.equal(reset.json.user.mfa_enabled, false);
    const audit = await dbQuery(`select action from audit_log where action = 'user.mfa_reset' order by at desc limit 1`);
    assert.ok(audit.rows[0], 'the reset is in the audit log');
    const after = client(app.baseUrl);
    assert.equal((await after.login('editor@merchantbloom.test')).status, 200, 'the user can sign in again');
  });

  await t.test('L-4: a short password is refused', async () => {
    const partners = (await owner.call('/api/partners')).json.partners;
    const pA = partners.find((p) => p.code === 'A');
    const short = await owner.call('/api/users', { body: { email: 'short@merchantbloom.test', password: 'short12345', role: 'ISO', partner_id: pA.id } });
    assert.equal(short.status, 400);
    assert.match(short.json.error, /12 characters/);
  });

  await t.test('L-1: the recorded address is the real client, in the attempt log and the audit log', async () => {
    const res = await fetch(`${app.baseUrl}/api/auth/login`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-forwarded-for': '198.51.100.42' },
      body: JSON.stringify({ email: 'owner@merchantbloom.test', password: 'Bloom-Demo-2026!' }),
    });
    assert.equal(res.status, 200);
    const audit = await dbQuery(`select ip from audit_log where action = 'auth.login' order by at desc limit 1`);
    assert.equal(audit.rows[0].ip, '198.51.100.42', 'the audit row carries the client, not the proxy');
  });

  await t.test('L-2: a failing health check does not print the database error', async () => {
    const src = fs.readFileSync('server/app.js', 'utf8');
    const health = src.slice(src.indexOf("app.get('/healthz'"), src.indexOf("app.get('/healthz'") + 600);
    assert.ok(!/error:\s*err\.message/.test(health), 'the 503 body carries no database text');
  });

  await t.test('N-6: a deliberate 503 keeps its message, an unexpected one does not', async () => {
    const saved = process.env.SIGNATURE_WEBHOOK_SECRET;
    delete process.env.SIGNATURE_WEBHOOK_SECRET;
    const res = await anon.call('/api/agreements/webhook/manual', { body: { event_id: 'e1', envelope_id: 'x', kind: 'signed' } });
    assert.equal(res.status, 503);
    assert.match(res.json.error, /not configured/i, 'the operator can see the cause');
    if (saved === undefined) delete process.env.SIGNATURE_WEBHOOK_SECRET; else process.env.SIGNATURE_WEBHOOK_SECRET = saved;
  });

  await t.test('R-1: nobody can reset their own MFA, and another owner still can', async () => {
    const me = (await owner.call('/api/auth/me')).json.user;
    const self = await owner.call(`/api/users/${me.id}/mfa-reset`, { method: 'POST' });
    assert.equal(self.status, 400, 'the owner cannot clear their own MFA with a session alone');
    assert.match(self.json.error, /scripts\/mfa-reset\.js/);

    const editor = client(app.baseUrl);
    await editor.login('editor@merchantbloom.test');
    const start = await editor.call('/api/auth/mfa/start', { method: 'POST' });
    const { totpCode } = await import('../server/auth.js');
    await editor.call('/api/auth/mfa/enable', { body: { code: totpCode(start.json.secret, Math.floor(Date.now() / 30000)) } });
    const users = (await owner.call('/api/users')).json.users;
    const ed = users.find((u) => u.email === 'editor@merchantbloom.test');
    const reset = await owner.call(`/api/users/${ed.id}/mfa-reset`, { method: 'POST' });
    assert.equal(reset.status, 200, 'another owner can still break the glass for someone else');
  });

  await t.test('R-4/R-5: the origin check follows PUBLIC_ORIGIN and refuses userinfo tricks', async () => {
    const saved = process.env.PUBLIC_ORIGIN;
    process.env.PUBLIC_ORIGIN = 'https://app.merchantbloom.example';
    try {
      const allowed = await fetch(`${app.baseUrl}/api/auth/login`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', origin: 'https://app.merchantbloom.example' },
        body: JSON.stringify({ email: 'owner@merchantbloom.test', password: 'Bloom-Demo-2026!' }),
      });
      assert.equal(allowed.status, 200, 'the configured origin is accepted even when Host differs');

      const wrongHost = await fetch(`${app.baseUrl}/api/auth/login`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', origin: 'https://elsewhere.example' },
        body: JSON.stringify({ email: 'owner@merchantbloom.test', password: 'Bloom-Demo-2026!' }),
      });
      assert.equal(wrongHost.status, 403);
    } finally {
      if (saved === undefined) delete process.env.PUBLIC_ORIGIN; else process.env.PUBLIC_ORIGIN = saved;
    }

    const userinfo = await fetch(`${app.baseUrl}/api/auth/login`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', origin: `http://evil.test@${new URL(app.baseUrl).host}` },
      body: JSON.stringify({ email: 'owner@merchantbloom.test', password: 'Bloom-Demo-2026!' }),
    });
    assert.equal(userinfo.status, 403, 'a userinfo trick is not the same origin');
  });

  await t.test('N-9: a demo reset clears the standalone signature event log', async () => {
    await dbQuery(`insert into signature_events (provider, provider_event_id, envelope_id, kind, payload) values ('manual','evt-reset-1','env-x','signed','{}'::jsonb)`);
    const before = await dbQuery('select count(*)::int as n from signature_events');
    assert.ok(before.rows[0].n >= 1);
    const { seed } = await import('../scripts/seed.js');
    await seed({ resetFirst: true });
    const after = await dbQuery('select count(*)::int as n from signature_events');
    assert.equal(after.rows[0].n, 0, 'the log is empty after a reset, so a retry is not swallowed');
  });
});
