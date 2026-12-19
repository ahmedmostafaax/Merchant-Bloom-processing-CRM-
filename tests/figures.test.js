import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { freshDb, seedDemo, startApp, client, closePool } from './helpers.js';

const csv = (name) => fs.readFileSync(`seeds/${name}`, 'utf8');

test('the four unresolved figures agree, and no figure is negative', async (t) => {
  await freshDb();
  await seedDemo({ accountsCsv: false });
  const app = await startApp();
  t.after(async () => { try { await app.close(); } catch { /* closed */ } try { await closePool(); } catch { /* closed */ } });

  const owner = client(app.baseUrl);
  await owner.login('owner@merchantbloom.test');
  await owner.call('/api/imports', { body: { kind: 'accounts', filename: '00_accounts.csv', csv: csv('00_accounts.csv') } });

  const figures = async () => {
    const exceptions = (await owner.call('/api/exceptions')).json.totals;
    const dashboard = (await owner.call('/api/dashboard')).json.exceptions;
    const summary = (await owner.call('/api/residuals/summary')).json.unresolved;
    const actions = (await owner.call('/api/audits/owner-actions')).json.actions.find((a) => a.key === 'exceptions.unresolved');
    const reports = (await owner.call('/api/reports/dashboard')).json.balances;
    return {
      exceptions: { cents: Number(exceptions.unresolved_cents), n: Number(exceptions.open_count) },
      dashboard: { cents: Number(dashboard.unresolved_cents), n: Number(dashboard.open_count) },
      summary: { cents: Number(summary.cents), n: Number(summary.open_count) },
      ownerList: { cents: Number(actions.amount_cents), n: Number(actions.count) },
      reports: { cents: Number(reports.held_cents), n: Number(reports.held_count) },
    };
  };

  const before = await figures();

  await t.test('B1: an exception on the house account does not move any of the four figures', async () => {
    // Beta/004 is house-approved with no partner: its line is posted, and the queue shows HOUSE_ACCOUNT.
    const file = 'processor,mid,month,line_id,net_usd\nBeta,004,2026-11,H1,300.00\n';
    const imported = await owner.call('/api/imports', { body: { kind: 'residuals', filename: 'house.csv', csv: file } });
    assert.equal(imported.status, 201);
    assert.equal(imported.json.summary.posted, 1, 'the house line posts');

    const exceptions = (await owner.call('/api/exceptions')).json.totals;
    assert.equal(Number(exceptions.house_count), 1, 'it is visible in the queue as a house account');
    assert.equal(Number(exceptions.house_cents), 30000);

    const f = await figures();
    assert.equal(f.summary.cents, before.summary.cents, 'the residual summary does not count house money as unresolved');
    assert.equal(f.summary.n, before.summary.n, 'nor its record');
    for (const screen of ['exceptions', 'dashboard', 'ownerList', 'reports']) {
      assert.equal(f[screen].cents, f.summary.cents, `${screen} agrees on the money`);
      assert.equal(f[screen].n, f.summary.n, `${screen} agrees on the count`);
    }
  });

  await t.test('B2: an unreferenced reversal never makes a held figure negative', async () => {
    const file = 'processor,mid,month,line_id,net_usd\nAlpha,001,2026-11,N1,-75.00\n';
    await owner.call('/api/imports', { body: { kind: 'residuals', filename: 'neg.csv', csv: file } });

    const f = await figures();
    for (const [screen, value] of Object.entries(f)) {
      assert.ok(value.cents >= 0, `${screen} shows held money as ${value.cents}, never negative`);
    }
    const reports = (await owner.call('/api/reports/dashboard')).json.balances;
    assert.equal(Number(reports.held_cents), before.reports.cents, 'a reversal alone holds nothing');
    assert.equal(Number(reports.held_reversal_count), 1, 'and it is counted separately');
    assert.equal(Number(reports.held_reversal_cents), 7500);
  });
});
