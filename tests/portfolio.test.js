import test from 'node:test';
import assert from 'node:assert/strict';
import { freshDb, seedDemo, startApp, client, closePool, dbQuery } from './helpers.js';

test('C5: portfolio acquisition workspace stays out of the live book', async (t) => {
  await freshDb();
  await seedDemo();
  const app = await startApp();
  t.after(async () => { try { await app.close(); } catch { /* already closed */ } try { await closePool(); } catch { /* already closed */ } });
  const owner = client(app.baseUrl);
  const editor = client(app.baseUrl);
  const isoA = client(app.baseUrl);
  await owner.login('owner@merchantbloom.test');
  await editor.login('editor@merchantbloom.test');
  await isoA.login('iso.a@merchantbloom.test');

  let dealId;
  await t.test('C5: the deal is valued from anonymised monthly residual', async () => {
    const created = await owner.call('/api/portfolio/deals', {
      body: { name: 'Northwind portfolio', acquisition_cost_usd: '5000.00', terminal_liabilities_usd: '1200.00', transfer_rights: 'Assignment of merchant agreements on close' },
    });
    assert.equal(created.status, 201);
    dealId = created.json.deal.id;

    for (const ref of ['M-001', 'M-002', 'M-003']) {
      const r = await editor.call(`/api/portfolio/deals/${dealId}/accounts`, {
        body: { anonymised_ref: ref, group_name: 'Northwind', processor: 'Alpha', terminal_units: 2, churned: ref === 'M-003', monthly: { '2026-09': 10000, '2026-10': 12000, '2026-11': 14000 } },
      });
      assert.equal(r.status, 201);
    }

    const detail = await owner.call(`/api/portfolio/deals/${dealId}`);
    assert.equal(detail.status, 200);
    const m = detail.json.metrics;
    assert.equal(m.months.length, 3);
    assert.equal(m.months[2].residual_cents, 42000, 'three accounts at 140.00');
    assert.equal(m.trailing_avg_cents, 36000);
    assert.equal(m.annualised_cents, 432000);
    assert.equal(m.churn_pct, 33.33);
    assert.equal(m.terminal_units, 6);
    assert.equal(m.payback_months, 13.9, '5000.00 against 360.00 a month');
    assert.equal(m.multiple, 1.16);
  });

  await t.test('C5: merging needs an approval and verified accounts', async () => {
    const tooEarly = await owner.call(`/api/portfolio/deals/${dealId}/merge`, { method: 'POST' });
    assert.equal(tooEarly.status, 409);
    assert.match(tooEarly.json.error, /Approve/);

    assert.equal((await editor.call(`/api/portfolio/deals/${dealId}/decide`, { body: { decision: 'approve' } })).status, 403);
    const approved = await owner.call(`/api/portfolio/deals/${dealId}/decide`, { body: { decision: 'approve' } });
    assert.equal(approved.status, 200);
    assert.equal(approved.json.deal.status, 'approved');

    const unverified = await owner.call(`/api/portfolio/deals/${dealId}/merge`, { method: 'POST' });
    assert.equal(unverified.status, 409);
    assert.match(unverified.json.error, /unverified/);

    const accounts = (await owner.call(`/api/portfolio/deals/${dealId}`)).json.accounts;
    for (const a of accounts) {
      const v = await owner.call(`/api/portfolio/deals/${dealId}/accounts/${a.id}/verify`, { method: 'POST' });
      assert.equal(v.status, 200);
      assert.equal(v.json.account.verified, true);
    }
    const merged = await owner.call(`/api/portfolio/deals/${dealId}/merge`, { method: 'POST' });
    assert.equal(merged.status, 200);
    assert.equal(merged.json.deal.status, 'merged');
    assert.equal(merged.json.book_changed, false);
  });

  await t.test('C5: nothing from the deal leaks into the live book', async () => {
    const counts = await dbQuery(`select
      (select count(*)::int from processing_accounts) as accounts,
      (select count(*)::int from businesses) as businesses`);
    assert.equal(counts.rows[0].accounts, 5, 'the five imported accounts are still the whole book');
    const dash = await owner.call('/api/reports/dashboard');
    assert.ok(!JSON.stringify(dash.json).includes('M-001'));
    const accountsList = await owner.call('/api/accounts');
    assert.ok(!JSON.stringify(accountsList.json).includes('Northwind'));
    const deals = await owner.call('/api/portfolio/deals');
    assert.equal(deals.json.deals[0].metrics.accounts, 3);
    assert.match(deals.json.note, /Separate workspace/);
  });

  await t.test('C5 is staff-only', async () => {
    assert.equal((await isoA.call('/api/portfolio/deals')).status, 403);
    assert.equal((await isoA.call(`/api/portfolio/deals/${dealId}`)).status, 403);
  });

  await app.close();
  await closePool();
});
