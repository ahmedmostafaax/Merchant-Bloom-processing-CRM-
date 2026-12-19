import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { freshDb, seedDemo, startApp, client, closePool, dbQuery } from './helpers.js';

const csv = (name) => fs.readFileSync(`seeds/${name}`, 'utf8');

test('queue honesty: reversals, totals, and the reason on screen', async (t) => {
  await freshDb();
  await seedDemo({ accountsCsv: false });
  const app = await startApp();
  t.after(async () => { try { await app.close(); } catch { /* closed */ } try { await closePool(); } catch { /* closed */ } });

  const owner = client(app.baseUrl);
  await owner.login('owner@merchantbloom.test');
  await owner.call('/api/imports', { body: { kind: 'accounts', filename: '00_accounts.csv', csv: csv('00_accounts.csv') } });

  await t.test('A: two unreferenced reversals are two queue entries, nothing disappears', async () => {
    const file = 'processor,mid,month,line_id,net_usd\nAlpha,001,2026-11,U1,-75.00\nAlpha,001,2026-11,U2,-25.00\n';
    const r = await owner.call('/api/imports', { body: { kind: 'residuals', filename: 'orphans.csv', csv: file } });
    assert.equal(r.status, 201);
    assert.equal(r.json.summary.posted, 0);
    assert.equal(r.json.rows.filter((x) => x.status === 'held').length, 2, 'both rows are held');

    const rows = await dbQuery(`select id, amount_cents, note from exceptions where type = 'UNREFERENCED_ADJUSTMENT' order by amount_cents`);
    assert.equal(rows.rows.length, 2, 'each held reversal has its own entry');
    assert.deepEqual(rows.rows.map((x) => Number(x.amount_cents)), [-7500, -2500]);
    assert.ok(rows.rows.every((x) => /Columns in the file/.test(x.note)));
  });

  await t.test('B: the unresolved figure never goes negative, and every screen agrees', async () => {
    const list = await owner.call('/api/exceptions');
    assert.equal(list.status, 200);
    const totals = list.json.totals;
    assert.ok(Number(totals.unresolved_cents) >= 0, 'money owed is never negative');
    assert.equal(Number(totals.reversal_count), 2);
    assert.equal(Number(totals.reversal_cents), 10000);

    const dash = await owner.call('/api/dashboard');
    assert.equal(Number(dash.json.exceptions.unresolved_cents), Number(totals.unresolved_cents));
    assert.equal(Number(dash.json.exceptions.reversal_cents), Number(totals.reversal_cents));

    const summary = await owner.call('/api/residuals/summary');
    assert.equal(Number(summary.json.unresolved.cents), Number(totals.unresolved_cents));
    assert.equal(Number(summary.json.unresolved.reversal_cents), Number(totals.reversal_cents));

    const actions = await owner.call('/api/audits/owner-actions');
    const item = actions.json.actions.find((a) => a.key === 'exceptions.unresolved');
    assert.ok(Number(item.amount_cents) >= 0, 'the morning list shows no negative money');
    assert.match(item.detail, /reversal/i);
  });

  await t.test('C: a reversal never overwrites the amount of a different exception', async () => {
    // Beta 003 carries a zero split in the seeded accounts file, so a positive line raises ZERO_SPLIT.
    const positive = 'processor,mid,month,line_id,net_usd\nBeta,003,2026-11,Z1,40.00\n';
    await owner.call('/api/imports', { body: { kind: 'residuals', filename: 'zero.csv', csv: positive } });
    const before = await dbQuery(`select id, amount_cents from exceptions where type = 'ZERO_SPLIT' and mid = '003'`);
    assert.equal(before.rows.length, 1);
    const amountBefore = Number(before.rows[0].amount_cents);

    const negative = 'processor,mid,month,line_id,net_usd\nBeta,003,2026-11,Z2,-40.00\n';
    await owner.call('/api/imports', { body: { kind: 'residuals', filename: 'zero-rev.csv', csv: negative } });
    const after = await dbQuery(`select amount_cents from exceptions where type = 'ZERO_SPLIT' and mid = '003'`);
    assert.equal(Number(after.rows[0].amount_cents), amountBefore, 'the zero-split amount is untouched');
  });

  await t.test('D: the reason is on the line, in the API and on the pay order', async () => {
    const file = 'processor,mid,month,line_id,net_usd,reason\nAlpha,001,2026-11,R1,200.00,\nAlpha,001,2026-11,R2,-30.00,chargeback 2026-11-20\n';
    await owner.call('/api/imports', { body: { kind: 'residuals', filename: 'reason.csv', csv: file } });

    const lines = await owner.call('/api/residuals?month=2026-11');
    const adjusted = lines.json.lines.find((l) => l.source_line_id === 'R2');
    assert.ok(adjusted, 'the reversal is listed');
    assert.match(adjusted.reason, /chargeback 2026-11-20/);

    const built = await owner.call('/api/pay-orders', { body: { month: '2026-11' } });
    assert.equal(built.status, 201);
    const version = await owner.call(`/api/pay-orders/${built.json.version.id}`);
    const line = version.json.lines.find((l) => l.source_line_id === 'R2');
    assert.ok(line, 'the reversal has a pay order line');
    assert.match(String(line.reason), /chargeback/);
    assert.equal(line.kind, 'adjustment');
  });

  await t.test('L-3: portal visits are capped per link', async () => {
    const accounts = (await owner.call('/api/accounts')).json.accounts;
    const businessId = accounts[0].business_id;
    const link = await owner.call('/api/portals', { body: { kind: 'merchant', business_id: businessId, expires_in_days: 2 } });
    const token = link.json.link.token;
    for (let i = 0; i < 210; i += 1) {
      await fetch(`${app.baseUrl}/api/portal/${token}`);
    }
    const count = await dbQuery('select count(*)::int as n from portal_events where portal_link_id = $1', [link.json.link.id]);
    assert.ok(count.rows[0].n <= 200, `the log is bounded (saw ${count.rows[0].n})`);
    assert.ok(count.rows[0].n > 100, 'and it still keeps recent history');
  });
});
