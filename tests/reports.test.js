import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { freshDb, seedDemo, startApp, client, closePool } from './helpers.js';

const csv = (name) => fs.readFileSync(`seeds/${name}`, 'utf8');

test('B4/B5: dashboard, CPA export, operations status', async (t) => {
  await freshDb();
  await seedDemo({ accountsCsv: false });
  const app = await startApp();
  const owner = client(app.baseUrl);
  const editor = client(app.baseUrl);
  const isoA = client(app.baseUrl);
  await owner.login('owner@merchantbloom.test');
  await editor.login('editor@merchantbloom.test');
  await isoA.login('iso.a@merchantbloom.test');

  await owner.call('/api/imports', { body: { kind: 'accounts', filename: '00_accounts.csv', csv: csv('00_accounts.csv') } });
  await owner.call('/api/imports', { body: { kind: 'residuals', filename: '01_original.csv', csv: csv('01_original.csv') } });
  await owner.call('/api/imports', { body: { kind: 'residuals', filename: '03_revision.csv', csv: csv('03_revision.csv') } });
  const pending = (await owner.call('/api/corrections')).json.corrections.find((c) => c.status === 'pending');
  await owner.call(`/api/corrections/${pending.id}/approve`, { method: 'POST' });
  await owner.call('/api/imports', { body: { kind: 'residuals', filename: '04_beta.csv', csv: csv('04_beta.csv') } });
  const partners = (await owner.call('/api/partners')).json.partners;
  const pA = partners.find((p) => p.code === 'A');
  const built = await owner.call('/api/pay-orders', { body: { month: '2026-11' } });
  await owner.call(`/api/pay-orders/${built.json.version.id}/publish`, { method: 'POST' });
  await owner.call('/api/deposits/import', { body: { filename: '05_bank.csv', csv: csv('05_bank.csv') } });
  const deposits = (await owner.call('/api/deposits')).json.deposits;
  for (const d of deposits) await owner.call(`/api/deposits/${d.id}/apply`, { method: 'POST' });
  const release = await owner.call('/api/payouts', { body: { partner_id: pA.id, month: '2026-11' } });
  assert.equal(release.status, 200);

  await t.test('the dashboard separates the five money states', async () => {
    const d = await owner.call('/api/reports/dashboard');
    assert.equal(d.status, 200);
    assert.ok(d.json.refreshed_at);
    const alpha = d.json.funds.find((f) => f.processor === 'Alpha' && f.month === '2026-11');
    assert.equal(Number(alpha.due_cents), 24000);
    assert.equal(Number(alpha.received_cents), 24000, 'funds due equals funds received after both deposits');
    const beta = d.json.funds.find((f) => f.processor === 'Beta' && f.month === '2026-11');
    assert.equal(Number(beta.due_cents), 23000);
    assert.equal(Number(beta.received_cents), 0, 'Beta has not deposited yet');

    assert.equal(d.json.balances.earned_cents, 15600, 'partner share of the published order');
    assert.equal(d.json.balances.paid_cents, 9600, 'ISO A paid');
    assert.equal(d.json.balances.held_cents, 10000, 'the unresolved 100 stays held');
    assert.equal(d.json.balances.approved_cents, 15600);
    assert.deepEqual(d.json.balances.states, ['earned', 'held', 'approved', 'paid', 'reversed']);
    assert.ok(Array.isArray(d.json.missing_statements));
    assert.equal(d.json.cases.open_cases, 0);
    assert.ok(d.json.disputes);
  });

  await t.test('drill-down goes group -> location -> source row', async () => {
    const byProcessor = await owner.call('/api/reports/volume?month=2026-11&group_by=processor');
    assert.equal(byProcessor.status, 200);
    const alphaRow = byProcessor.json.rows.find((r) => r.processor === 'Alpha');
    assert.equal(Number(alphaRow.total_cents), 24000);

    const byLocation = await owner.call('/api/reports/volume?month=2026-11&group_by=location');
    assert.ok(byLocation.json.rows.length >= 2);
    assert.ok(byLocation.json.rows.some((r) => r.location === 'East'));

    const source = await owner.call('/api/reports/volume/source?month=2026-11&processor=Alpha');
    assert.equal(source.json.rows.length, 4, 'three originals plus the linked adjustment');

    const denied = await isoA.call('/api/reports/dashboard');
    assert.equal(denied.status, 403, 'partners do not get the owner dashboard');
  });

  await t.test('CPA export keeps tax identifiers out by default', async () => {
    const plain = await owner.call('/api/reports/cpa-export?year=2026', { raw: true });
    assert.equal(plain.status, 200);
    const header = plain.text.split('\n')[0];
    assert.equal(header, 'payee,month,approved_usd,paid_usd,paid_on');
    assert.ok(!plain.text.includes('tax'), 'no tax column in the ordinary export');
    assert.match(plain.text, /Atlas ISO Partners,2026-11,96\.00,96\.00/);

    const withTax = await owner.call('/api/reports/cpa-export?year=2026&include_tax_ids=1', { raw: true });
    assert.match(withTax.text.split('\n')[0], /tax_id_last4$/);

    const editorDenied = await editor.call('/api/reports/cpa-export?year=2026&include_tax_ids=1');
    assert.equal(editorDenied.status, 403, 'only the owner can pull tax identifiers');
  });

  await t.test('operations status reports health, counts and warnings', async () => {
    const s = await owner.call('/api/ops/status');
    assert.equal(s.status, 200);
    assert.equal(s.json.db_ok, true);
    assert.equal(s.json.counts.accounts, 5);
    assert.equal(s.json.counts.open_exceptions, 3, 'Beta 002, 003 and 005 stay unresolved');
    assert.ok(s.json.warnings.some((w) => /exception/i.test(w)));
    assert.deepEqual(s.json.recovery_targets, { rto_hours: 4, rpo_hours: 24, source: 'docs/RUNBOOK.md' });

    const denied = await editor.call('/api/ops/status');
    assert.equal(denied.status, 403);
  });

  await t.test('a backup check is recorded and subscriptions are documented', async () => {
    const check = await owner.call('/api/ops/checks', { body: { kind: 'backup', ok: true, detail: 'nightly dump verified' } });
    assert.equal(check.status, 201);
    const s = await owner.call('/api/ops/status');
    assert.ok(s.json.last_backup_at, 'the backup marker is visible on the status page');

    const put = await owner.call('/api/ops/subscriptions', {
      method: 'PUT',
      body: { subscriptions: [{ name: 'Render', purpose: 'hosting', cost: 'free tier', renewal: 'monthly' }] },
    });
    assert.equal(put.status, 200);
    const list = await owner.call('/api/ops/subscriptions');
    assert.equal(list.json.subscriptions.length, 1);
    assert.equal(list.json.subscriptions[0].name, 'Render');
  });

  await app.close();
  await closePool();
});
