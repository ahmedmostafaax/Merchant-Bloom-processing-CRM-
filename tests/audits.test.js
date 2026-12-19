import test from 'node:test';
import assert from 'node:assert/strict';
import { freshDb, seedDemo, startApp, client, closePool } from './helpers.js';

test('C1/C2: statement review and schedule audit', async (t) => {
  await freshDb();
  await seedDemo();
  const app = await startApp();
  const owner = client(app.baseUrl);
  const editor = client(app.baseUrl);
  const isoA = client(app.baseUrl);
  await owner.login('owner@merchantbloom.test');
  await editor.login('editor@merchantbloom.test');
  await isoA.login('iso.a@merchantbloom.test');

  await t.test('C1: 0.20% of 100,000 plus 0.05 x 2,000 is 300; 340 is flagged as 40 above quote', async () => {
    const r = await owner.call('/api/audits/statement-reviews', {
      body: {
        processor: 'Alpha', month: '2026-11', volume_usd: '100000.00', txn_count: 2000,
        quoted_bps: 20, quoted_per_txn_cents: 5, actual_markup_usd: '340.00',
      },
    });
    assert.equal(r.status, 201);
    assert.equal(Number(r.json.review.expected_markup_cents), 30000, 'expected markup is 300.00');
    assert.equal(Number(r.json.review.actual_markup_cents), 34000);
    assert.equal(Number(r.json.review.variance_cents), 4000, '40.00 above the quote');
    assert.equal(r.json.review.status, 'flagged');

    const list = await owner.call('/api/audits/statement-reviews');
    assert.equal(list.json.summary.flagged, 1);
    assert.equal(list.json.summary.potential_savings_cents, 4000);
  });

  await t.test('C1: a statement inside the quote is not flagged', async () => {
    const r = await owner.call('/api/audits/statement-reviews', {
      body: {
        processor: 'Beta', month: '2026-11', volume_usd: '50000.00', txn_count: 1000,
        quoted_bps: 25, quoted_per_txn_cents: 4, actual_markup_usd: '160.00',
      },
    });
    assert.equal(r.status, 201);
    assert.equal(Number(r.json.review.expected_markup_cents), 16500, '125.00 + 40.00');
    assert.equal(Number(r.json.review.variance_cents), -500, '5.00 under the quote');
    assert.equal(r.json.review.status, 'ok');
  });

  await t.test('C2: 0.05 against 0.03 on 10,000 events is 200; 80% flags 160; 100 recovered leaves 60 open', async () => {
    const created = await owner.call('/api/audits/schedule-audits', {
      body: {
        processor: 'Alpha', month: '2026-11', item: 'per-transaction fee',
        agreed_rate_cents: 3, charged_rate_cents: 5, base_units: 10000, affected_pct: 80,
      },
    });
    assert.equal(created.status, 201);
    const audit = created.json.audit;
    assert.equal(Number(audit.difference_cents), 20000, 'the cost difference is 200.00');
    assert.equal(Number(audit.flagged_cents), 16000, '80% of the affected base flags 160.00');
    assert.equal(Number(audit.open_cents), 16000);

    const first = await owner.call(`/api/audits/schedule-audits/${audit.id}/recoveries`, {
      body: { amount_cents: 10000, realised: true, note: 'Credit applied on the December statement' },
    });
    assert.equal(first.status, 201);
    assert.equal(Number(first.json.audit.recovered_cents), 10000);
    assert.equal(Number(first.json.audit.open_cents), 6000, '60.00 still open');
    assert.equal(first.json.audit.status, 'partially_recovered');

    const tooMuch = await owner.call(`/api/audits/schedule-audits/${audit.id}/recoveries`, { body: { amount_cents: 9000 } });
    assert.equal(tooMuch.status, 400, 'cannot recover more than is open');

    const summary = await owner.call('/api/audits/schedule-audits');
    assert.equal(summary.json.summary.flagged_cents, 16000);
    assert.equal(summary.json.summary.recovered_cents, 10000);
    assert.equal(summary.json.summary.open_cents, 6000);
    assert.equal(summary.json.summary.realised_income_cents, 10000, 'only realised recoveries count as income');

    const disputed = await owner.call(`/api/audits/schedule-audits/${audit.id}/recoveries`, {
      body: { amount_cents: 6000, realised: false, note: 'Disputed with the processor' },
    });
    assert.equal(disputed.status, 201);
    const after = await owner.call('/api/audits/schedule-audits');
    assert.equal(after.json.summary.open_cents, 0);
    assert.equal(after.json.summary.realised_income_cents, 10000, 'a disputed recovery is not realised income');
  });

  await t.test('C2: the arithmetic refuses a non-numeric base', async () => {
    const bad = await owner.call('/api/audits/schedule-audits', {
      body: { processor: 'Alpha', month: '2026-11', item: 'x', agreed_rate_cents: 3, charged_rate_cents: 5, base_units: 'many' },
    });
    assert.equal(bad.status, 400);
  });

  await t.test('C1/C2 are staff-only', async () => {
    const denied = await isoA.call('/api/audits/statement-reviews');
    assert.equal(denied.status, 403);
    const denied2 = await isoA.call('/api/audits/schedule-audits');
    assert.equal(denied2.status, 403);
    const editorOk = await editor.call('/api/audits/statement-reviews');
    assert.equal(editorOk.status, 200);
  });

  await app.close();
  await closePool();
});
