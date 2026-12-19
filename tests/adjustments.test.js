import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { freshDb, seedDemo, startApp, client, closePool, dbQuery } from './helpers.js';

const csv = (name) => fs.readFileSync(`seeds/${name}`, 'utf8');

test('N-8 reversals and N-7 overpayments', async (t) => {
  await freshDb();
  await seedDemo({ accountsCsv: false });
  const app = await startApp();
  t.after(async () => { try { await app.close(); } catch { /* closed */ } try { await closePool(); } catch { /* closed */ } });

  const owner = client(app.baseUrl);
  await owner.login('owner@merchantbloom.test');
  await owner.call('/api/imports', { body: { kind: 'accounts', filename: '00_accounts.csv', csv: csv('00_accounts.csv') } });

  await t.test('N-8: a negative line that says why is accepted as a reversal', async () => {
    const file = [
      'processor,mid,month,line_id,net_usd,reason',
      'Alpha,001,2026-11,A1,200.00,',
      'Alpha,001,2026-11,A2,-50.00,chargeback 2026-11-14',
    ].join('\n');
    const r = await owner.call('/api/imports', { body: { kind: 'residuals', filename: 'reversal.csv', csv: file } });
    assert.equal(r.status, 201, 'the file is not rejected wholesale');
    assert.equal(r.json.summary.posted, 2);

    const line = await dbQuery(`select kind, net_cents, reason from residual_lines where source_line_id = 'A2'`);
    assert.equal(line.rows[0].kind, 'adjustment');
    assert.equal(Number(line.rows[0].net_cents), -5000);
    assert.match(line.rows[0].reason, /chargeback/);

    const total = await dbQuery(`select coalesce(sum(net_cents),0)::bigint as n from residual_lines where month = '2026-11'`);
    assert.equal(Number(total.rows[0].n), 15000, 'the month is 200.00 minus the 50.00 reversal');
  });

  await t.test('N-8: any obvious reference column works, not one hard-coded name', async () => {
    const file = [
      'provider,account,period,reference,net_cents,code',
      'Alpha,001,202611,C1,10000,',
      'Alpha,001,202611,C2,-2500,CB',
    ].join('\n');
    const r = await owner.call('/api/imports', { body: { kind: 'residuals', filename: 'layout-b.csv', csv: file } });
    assert.equal(r.status, 201);
    const line = await dbQuery(`select kind, reason from residual_lines where source_line_id = 'C2'`);
    assert.equal(line.rows[0].kind, 'adjustment');
    assert.equal(line.rows[0].reason, 'CB', 'the reason is the value the processor wrote, without a column-name prefix');
  });

  await t.test('N-8: a standalone negative with nothing to attach it to waits in the queue', async () => {
    const before = await dbQuery(`select coalesce(sum(net_cents),0)::bigint as n from residual_lines where month = '2026-11'`);
    const file = 'processor,mid,month,line_id,net_usd\nAlpha,001,2026-11,D1,-75.00\n';
    const r = await owner.call('/api/imports', { body: { kind: 'residuals', filename: 'orphan.csv', csv: file } });
    assert.equal(r.status, 201);
    assert.equal(r.json.summary.posted, 0);
    assert.equal(r.json.rows[0].status, 'held');

    const ex = await dbQuery(`select type, amount_cents, note from exceptions where type = 'UNREFERENCED_ADJUSTMENT'`);
    assert.equal(ex.rows.length, 1);
    assert.equal(Number(ex.rows[0].amount_cents), -7500);
    assert.match(ex.rows[0].note, /Columns in the file: processor, mid, month, line_id, net_usd/, 'the shape that arrived is visible');

    const after = await dbQuery(`select coalesce(sum(net_cents),0)::bigint as n from residual_lines where month = '2026-11'`);
    assert.equal(after.rows[0].n, before.rows[0].n, 'nothing was posted');
  });

  await t.test('N-8: a negative against a line we hold is a revision, not a reversal', async () => {
    const file = 'processor,mid,month,line_id,net_usd,reason\nAlpha,001,2026-11,A1,-200.00,reversal of A1\n';
    const r = await owner.call('/api/imports', { body: { kind: 'residuals', filename: 'revise.csv', csv: file } });
    assert.equal(r.status, 201);
    assert.equal(r.json.summary.corrections, 1, 'it goes through approval like any revision');
    const corr = await dbQuery(`select status, new_cents from corrections where status = 'pending'`);
    assert.equal(Number(corr.rows[0].new_cents), -20000);
  });

  await t.test('N-7: an overpayment raises a hold and does not block another partner', async () => {
    await owner.call('/api/imports', { body: { kind: 'residuals', filename: '04_beta.csv', csv: csv('04_beta.csv') } });
    const built = await owner.call('/api/pay-orders', { body: { month: '2026-11' } });
    assert.equal(built.status, 201);
    await owner.call(`/api/pay-orders/${built.json.version.id}/publish`, { method: 'POST' });

    await owner.call('/api/deposits/import', {
      body: { filename: 'over.csv', csv: 'processor,month,reference,amount_usd\nAlpha,2026-11,OVER1,400.00\n' },
    });
    const deposits = (await owner.call('/api/deposits')).json.deposits;
    const over = deposits.find((d) => d.reference === 'OVER1');
    const applied = await owner.call(`/api/deposits/${over.id}/apply`, { method: 'POST' });
    assert.equal(applied.status, 200);
    assert.equal(applied.json.hold_action, 'overpayment_hold_raised');

    const holds = await owner.call('/api/deposits/holds');
    const overHold = holds.json.holds.find((h) => h.kind === 'OVERPAYMENT' && h.status === 'open');
    assert.ok(overHold, 'the money is on the deposits screen');
    assert.ok(Number(overHold.amount_cents) > 0);

    const partners = (await owner.call('/api/partners')).json.partners;
    const pB = partners.find((p) => p.code === 'B');
    const release = await owner.call('/api/payouts', { body: { partner_id: pB.id, month: '2026-11' } });
    assert.equal(release.status, 200, 'partner B is paid while the overpayment is still open');

    const actions = await owner.call('/api/audits/owner-actions');
    const item = actions.json.actions.find((a) => a.key === 'deposits.overpaid');
    assert.ok(item, 'the owner list shows it');
    assert.match(item.detail, /not blocked/i);
  });
});
