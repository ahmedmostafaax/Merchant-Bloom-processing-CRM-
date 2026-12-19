import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { spawnSync } from 'node:child_process';
import { freshDb, seedDemo, startApp, client, closePool, dbQuery } from './helpers.js';
import { totpCode } from '../server/auth.js';
import { assertStrongSecret } from '../server/config.js';
import { csvCell } from '../server/lib/csv.js';

const csv = (name) => fs.readFileSync(`seeds/${name}`, 'utf8');
const now = () => Math.floor(Date.now() / 30000);

test('security hardening: the reviewer findings', async (t) => {
  await freshDb();
  await seedDemo({ accountsCsv: false });
  const app = await startApp();
  t.after(async () => { try { await app.close(); } catch { /* already closed */ } try { await closePool(); } catch { /* already closed */ } });

  const owner = client(app.baseUrl);
  const editor = client(app.baseUrl);
  const isoA = client(app.baseUrl);
  const isoB = client(app.baseUrl);
  const anon = client(app.baseUrl);
  await owner.login('owner@merchantbloom.test');
  await editor.login('editor@merchantbloom.test');
  await isoA.login('iso.a@merchantbloom.test');
  await isoB.login('iso.b@merchantbloom.test');

  await t.test('C-1: production refuses an example or weak session secret', () => {
    assert.throws(() => assertStrongSecret({ NODE_ENV: 'production', SESSION_SECRET: 'change-me-to-a-long-random-string' }), /example value/);
    assert.throws(() => assertStrongSecret({ NODE_ENV: 'production', SESSION_SECRET: 'short' }), /at least 32 bytes/);
    assert.throws(() => assertStrongSecret({ NODE_ENV: 'production', SESSION_SECRET: 'a'.repeat(48) }), /random enough/);
    assert.doesNotThrow(() => assertStrongSecret({ NODE_ENV: 'production', SESSION_SECRET: 'Zq8v3pK1mN7xR2tY6wB9cL4hJ0sD5fG8aE1uI3oP' }));
    assert.doesNotThrow(() => assertStrongSecret({ NODE_ENV: 'test', SESSION_SECRET: 'test-secret' }));

    const example = fs.readFileSync('.env.example', 'utf8');
    const line = example.split('\n').find((l) => l.startsWith('SESSION_SECRET='));
    assert.equal(line.trim(), 'SESSION_SECRET=', 'the example ships no usable secret');

    const boot = spawnSync(process.execPath, ['server/index.js'], {
      cwd: process.cwd(),
      env: { ...process.env, NODE_ENV: 'production', SESSION_SECRET: 'change-me-to-a-long-random-string' },
      encoding: 'utf8',
      timeout: 30000,
    });
    assert.notEqual(boot.status, 0, 'the process exits instead of booting');
    assert.match(`${boot.stderr}${boot.stdout}`, /SESSION_SECRET/, 'and says why');
  });

  await t.test('H-1: MFA cannot be switched off by calling start, and no code is returned', async () => {
    const start = await editor.call('/api/auth/mfa/start', { method: 'POST' });
    assert.equal(start.status, 200);
    assert.ok(start.json.secret);
    assert.equal(start.json.current_code_for_test_only, undefined, 'no code is handed back');
    assert.ok(!JSON.stringify(start.json).match(/"\d{6}"/), 'nothing in the response looks like a code');

    const code = totpCode(start.json.secret, now());
    assert.equal((await editor.call('/api/auth/mfa/enable', { body: { code } })).status, 200);

    const again = await editor.call('/api/auth/mfa/start', { method: 'POST' });
    assert.equal(again.status, 409, 'start cannot disable an enabled account');
    const stillOn = await dbQuery('select mfa_enabled from users where email = $1', ['editor@merchantbloom.test']);
    assert.equal(stillOn.rows[0].mfa_enabled, true, 'MFA is still on');

    const noPassword = await editor.call('/api/auth/mfa/disable', { body: { code: totpCode(start.json.secret, now()) } });
    assert.equal(noPassword.status, 400);
    const wrongPassword = await editor.call('/api/auth/mfa/disable', { body: { password: 'not-it', code: totpCode(start.json.secret, now()) } });
    assert.equal(wrongPassword.status, 401);
    const wrongCode = await editor.call('/api/auth/mfa/disable', { body: { password: 'Bloom-Demo-2026!', code: '000000' } });
    assert.equal(wrongCode.status, 401);

    const off = await editor.call('/api/auth/mfa/disable', { body: { password: 'Bloom-Demo-2026!', code: totpCode(start.json.secret, now()) } });
    assert.equal(off.status, 200);
    assert.equal(off.json.mfa_enabled, false);
    const audit = await dbQuery(`select action from audit_log where action = 'user.mfa_disabled' order by at desc limit 1`);
    assert.ok(audit.rows[0], 'the change is in the audit log');
  });

  await t.test('H-1b: a replayed authenticator code inside its window is refused', async () => {
    const start = await editor.call('/api/auth/mfa/start', { method: 'POST' });
    const secret = start.json.secret;
    const code = totpCode(secret, now());
    await editor.call('/api/auth/mfa/enable', { body: { code } });

    const first = client(app.baseUrl);
    const ok = await first.login('editor@merchantbloom.test', 'Bloom-Demo-2026!', code);
    assert.equal(ok.status, 200);

    const second = client(app.baseUrl);
    const replay = await second.login('editor@merchantbloom.test', 'Bloom-Demo-2026!', code);
    assert.equal(replay.status, 401);
    assert.match(replay.json.error, /already been used/i);

    const disable = await first.call('/api/auth/mfa/disable', { body: { password: 'Bloom-Demo-2026!', code: totpCode(secret, now()) } });
    assert.equal(disable.status, 200, 'cleaned up so later subtests sign in normally');
  });

  await t.test('H-3: a correct password is never locked out, and one network cannot guess forever', async () => {
    for (let i = 0; i < 11; i += 1) {
      const r = await anon.login('owner@merchantbloom.test', `wrong-${i}`);
      assert.ok([401, 429].includes(r.status));
    }
    const ownerAgain = client(app.baseUrl);
    const allowed = await ownerAgain.login('owner@merchantbloom.test', 'Bloom-Demo-2026!');
    assert.equal(allowed.status, 200, 'the owner can still sign in with the right password');
    // The attempt history stays for the owner to read, but the counter restarts at the last success:
    // one more wrong password is a plain 401 again, not a lockout.
    const afterOne = await anon.login('owner@merchantbloom.test', 'still-wrong');
    assert.equal(afterOne.status, 401, 'the miss counter was reset by the successful sign-in');

    let sawLimit = false;
    for (let i = 0; i < 40; i += 1) {
      const r = await anon.login(`guess-${i}@example.test`, `wrong-${i}`);
      if (r.status === 429) { sawLimit = true; break; }
    }
    assert.ok(sawLimit, 'guesses from one address are cut off');
    const stillWorks = client(app.baseUrl);
    assert.equal((await stillWorks.login('owner@merchantbloom.test', 'Bloom-Demo-2026!')).status, 200, 'the owner is not collateral damage');
  });

  await t.test('H-2: a partner cannot read another partner exception by id', async () => {
    const row = await dbQuery(
      `insert into exceptions (type, status, processor, mid, month, amount_cents, partner_id)
       values ('UNKNOWN_ACCOUNT','open','Beta','777','2026-11',4200,(select id from partners where code = 'B')) returning id`,
    );
    const id = row.rows[0].id;
    assert.equal((await isoA.call(`/api/exceptions/${id}`)).status, 404, 'ISO A gets nothing');
    assert.equal((await isoB.call(`/api/exceptions/${id}`)).status, 200, 'ISO B owns it');
    assert.equal((await owner.call(`/api/exceptions/${id}`)).status, 200);
  });

  await t.test('medium: bad input is a 400, never a 500 and never a Postgres message', async () => {
    const badUuid = await owner.call('/api/accounts/not-a-uuid');
    assert.equal(badUuid.status, 400);
    assert.ok(!/invalid input syntax/i.test(JSON.stringify(badUuid.json)), 'no database text leaks');

    const noColumns = await owner.call('/api/imports', { body: { kind: 'residuals', filename: 'x.csv', csv: 'a,b\n1,2' } });
    assert.equal(noColumns.status, 400);

    const broken = await owner.call('/api/imports', { body: { kind: 'residuals', filename: 'x.csv', csv: 'processor,mid,month,line_id,net_usd\n"Alpha,001,2026-11,A1,100' } });
    assert.equal(broken.status, 400);

    // A negative residual is a reversal now, not a bad request: see tests/adjustments.test.js.
    // A negative bank deposit is still refused outright.
    const negativeDeposit = await owner.call('/api/deposits/import', { body: { filename: 'n.csv', csv: 'processor,month,reference,amount_usd\nAlpha,2026-11,N1,-10' } });
    assert.equal(negativeDeposit.status, 400);
    assert.match(negativeDeposit.json.error, /negative/i);

    const badMonth = await owner.call('/api/imports', { body: { kind: 'residuals', filename: 'm.csv', csv: 'processor,mid,month,line_id,net_usd\nAlpha,001,2026-13,A1,100' } });
    assert.equal(badMonth.status, 400);

    const bankMonth = await owner.call('/api/deposits/import', { body: { filename: 'b.csv', csv: 'processor,month,reference,amount_usd\nAlpha,November,D9,10' } });
    assert.equal(bankMonth.status, 400);
  });

  await t.test('medium: the security headers are on every response', async () => {
    const res = await fetch(`${app.baseUrl}/healthz`);
    assert.equal(res.headers.get('x-content-type-options'), 'nosniff');
    assert.equal(res.headers.get('x-frame-options'), 'DENY');
    assert.equal(res.headers.get('referrer-policy'), 'no-referrer');
    assert.match(res.headers.get('content-security-policy') || '', /frame-ancestors 'none'/);
  });

  await t.test('H-5: a spreadsheet formula in a merchant name is exported as text', async () => {
    assert.equal(csvCell('=1+1'), "'=1+1");
    assert.equal(csvCell('+44 555'), "'+44 555");
    assert.equal(csvCell('@cmd'), "'@cmd");
    assert.equal(csvCell('-10.00'), '-10.00', 'a real number stays numeric');
    assert.equal(csvCell('Riverside'), 'Riverside');

    const csvText = 'processor,mid,location,partner,split_pct,house_approved\nAlpha,900,=1+1,A,40,no\n';
    const imported = await owner.call('/api/imports', { body: { kind: 'accounts', filename: 'formula.csv', csv: csvText } });
    assert.equal(imported.status, 201);
    const exported = await owner.call('/api/accounts/export.csv', { raw: true });
    assert.equal(exported.status, 200);
    assert.ok(exported.text.includes("'=1+1"), 'the cell is prefixed so a spreadsheet shows text');
  });

  await t.test('H-4: a paid-out month cannot be rebuilt, republished or reassigned into', async () => {
    await owner.call('/api/imports', { body: { kind: 'accounts', filename: '00_accounts.csv', csv: csv('00_accounts.csv') } });
    await owner.call('/api/imports', { body: { kind: 'residuals', filename: '01_original.csv', csv: csv('01_original.csv') } });
    await owner.call('/api/imports', { body: { kind: 'residuals', filename: '03_revision.csv', csv: csv('03_revision.csv') } });
    const pending = (await owner.call('/api/corrections')).json.corrections.find((c) => c.status === 'pending');
    assert.ok(pending, 'the revision is held for approval');
    await owner.call('/api/corrections/' + pending.id + '/approve', { method: 'POST' });
    const v1 = await owner.call('/api/pay-orders', { body: { month: '2026-11' } });
    assert.equal(v1.status, 201);
    await owner.call(`/api/pay-orders/${v1.json.version.id}/publish`, { method: 'POST' });
    const v2 = await owner.call('/api/pay-orders', { body: { month: '2026-11' } });
    assert.equal(v2.status, 201, 'a second draft exists before the month closes');

    await owner.call('/api/deposits/import', { body: { filename: '05_bank.csv', csv: csv('05_bank.csv') } });
    const deposits = (await owner.call('/api/deposits')).json.deposits;
    for (const d of deposits) await owner.call(`/api/deposits/${d.id}/apply`, { method: 'POST' });
    const partners = (await owner.call('/api/partners')).json.partners;
    const pA = partners.find((p) => p.code === 'A');
    const release = await owner.call('/api/payouts', { body: { partner_id: pA.id, month: '2026-11' } });
    assert.equal(release.status, 200, 'the month is now closed');

    const rebuild = await owner.call('/api/pay-orders', { body: { month: '2026-11' } });
    assert.equal(rebuild.status, 409);
    const republish = await owner.call(`/api/pay-orders/${v2.json.version.id}/publish`, { method: 'POST' });
    assert.equal(republish.status, 409);

    const accounts = (await owner.call('/api/accounts')).json.accounts;
    const alpha = accounts.find((a) => a.processor === 'Alpha' && a.mid === '001');
    const reassign = await owner.call(`/api/accounts/${alpha.id}/assignments`, {
      body: { partner_id: pA.id, split_pct: 45, effective_from: '2026-11-15' },
    });
    assert.equal(reassign.status, 409, 'an assignment cannot be moved into a paid month');

    const nextMonth = await owner.call(`/api/accounts/${alpha.id}/assignments`, {
      body: { partner_id: pA.id, split_pct: 45, effective_from: '2027-01-01' },
    });
    assert.equal(nextMonth.status, 201, 'a future change is still allowed');
  });

  await t.test('H-6: the signature webhook fails closed without a secret', async () => {
    const created = await owner.call('/api/agreements', { body: { business_id: null } }).catch(() => null);
    const business = (await dbQuery('select id from businesses limit 1')).rows[0].id;
    const agreement = created?.json?.agreement || (await owner.call('/api/agreements', { body: { business_id: business, provider: 'manual' } })).json.agreement;
    await owner.call(`/api/agreements/${agreement.id}/send`, { body: { provider: 'manual' } });
    const envelope = (await dbQuery('select envelope_id from agreements where id = $1', [agreement.id])).rows[0].envelope_id;

    const saved = process.env.SIGNATURE_WEBHOOK_SECRET;
    delete process.env.SIGNATURE_WEBHOOK_SECRET;
    const noSecret = await anon.call('/api/agreements/webhook/manual', {
      body: { event_id: 'evt-1', envelope_id: envelope, kind: 'signed' },
    });
    assert.equal(noSecret.status, 503);
    let row = (await dbQuery('select status from agreements where id = $1', [agreement.id])).rows[0];
    assert.equal(row.status, 'sent', 'nothing was marked signed');

    process.env.SIGNATURE_WEBHOOK_SECRET = 'hook-secret-123';
    const wrong = await anon.call('/api/agreements/webhook/manual', {
      body: { event_id: 'evt-2', envelope_id: envelope, kind: 'signed' },
      raw: false,
    });
    assert.equal(wrong.status, 401);
    row = (await dbQuery('select status from agreements where id = $1', [agreement.id])).rows[0];
    assert.equal(row.status, 'sent');

    const good = await fetch(`${app.baseUrl}/api/agreements/webhook/manual`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-signature-secret': 'hook-secret-123' },
      body: JSON.stringify({ event_id: 'evt-3', envelope_id: envelope, kind: 'signed' }),
    });
    assert.equal(good.status, 200);
    row = (await dbQuery('select status from agreements where id = $1', [agreement.id])).rows[0];
    assert.equal(row.status, 'signed', 'only an authenticated call signs it');
    if (saved === undefined) delete process.env.SIGNATURE_WEBHOOK_SECRET;
    else process.env.SIGNATURE_WEBHOOK_SECRET = saved;
  });

  await t.test('medium: partners cannot read the directory, processor sources or firm-wide counters', async () => {
    assert.equal((await isoA.call('/api/partners')).status, 403);
    assert.equal((await isoA.call('/api/processors')).status, 403);
    const dash = await isoA.call('/api/dashboard');
    assert.equal(dash.status, 200);
    assert.equal(dash.json.imports.restricted, true);
    assert.equal(dash.json.holds.restricted, true);
    assert.equal(dash.json.corrections.restricted, true);
    const summary = await isoA.call('/api/residuals/summary');
    const ownerSummary = await owner.call('/api/residuals/summary');
    assert.ok(summary.json.unresolved.open_count <= ownerSummary.json.unresolved.open_count,
      'a partner never sees more unresolved records than the firm');
    assert.ok(Number(summary.json.unresolved.cents) === 0 || Number(summary.json.unresolved.cents) <= Number(ownerSummary.json.unresolved.cents));
    assert.equal((await owner.call('/api/partners')).status, 200);
  });

  await t.test('medium: the public lead form is rate limited', async () => {
    const partners = (await owner.call('/api/partners')).json.partners;
    const pA = partners.find((p) => p.code === 'A');
    const link = await owner.call('/api/portals', { body: { kind: 'partner_lead', partner_id: pA.id, expires_in_days: 5 } });
    const token = link.json.link.token;
    const statuses = [];
    for (let i = 0; i < 7; i += 1) {
      const r = await anon.call(`/api/portal/${token}/leads`, { body: { business_name: `Flood ${i}` } });
      statuses.push(r.status);
    }
    assert.equal(statuses[0], 201);
    assert.ok(statuses.includes(429), 'the sixth and later submissions are refused');
    const created = await dbQuery(`select count(*)::int as n from leads where business_name like 'Flood %'`);
    assert.equal(created.rows[0].n, 5, 'only five leads were created');
  });

  await t.test('medium: an overpaid month raises a hold instead of keeping the money quietly', async () => {
    await owner.call('/api/deposits/import', { body: { filename: 'over.csv', csv: 'processor,month,reference,amount_usd\nAlpha,2026-10,OVER1,500\n' } });
    const deposits = (await owner.call('/api/deposits')).json.deposits;
    const over = deposits.find((d) => d.reference === 'OVER1');
    const applied = await owner.call(`/api/deposits/${over.id}/apply`, { method: 'POST' });
    assert.equal(applied.status, 200);
    assert.equal(applied.json.hold_action, 'overpayment_hold_raised');
    const hold = await dbQuery(`select kind, amount_cents, status from holds where kind = 'OVERPAYMENT'`);
    assert.equal(hold.rows[0].status, 'open');
    assert.equal(Number(hold.rows[0].amount_cents), 50000);
  });

  await t.test('medium: signing out revokes the session on the server', async () => {
    const victim = client(app.baseUrl);
    assert.equal((await victim.login('iso.b@merchantbloom.test')).status, 200);
    const cookie = victim.cookie;
    assert.equal((await victim.call('/api/auth/me')).status, 200);
    const out = await victim.call('/api/auth/logout', { method: 'POST' });
    assert.equal(out.status, 200);
    const replay = await fetch(`${app.baseUrl}/api/auth/me`, { headers: { cookie } });
    assert.equal(replay.status, 401, 'the old cookie no longer works');
  });
});
