import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { freshDb, seedDemo, startApp, client, closePool, dbQuery } from './helpers.js';
import { resetHttpClient, setHttpClient } from '../server/domain/processors/api-transport.js';

const accounts = () => fs.readFileSync('seeds/00_accounts.csv', 'utf8');

function response(status, body) {
  return { status, headers: { get: () => null }, text: async () => (typeof body === 'string' ? body : JSON.stringify(body ?? {})) };
}

function mockClient(handler) {
  const calls = [];
  const fn = async (url, opts) => { calls.push({ url: String(url), opts }); return handler(String(url), opts); };
  fn.calls = calls;
  return fn;
}

test('the documented non-residual feeds post into their own records', async (t) => {
  await freshDb();
  await seedDemo({ accountsCsv: false });
  const app = await startApp();
  t.after(async () => {
    resetHttpClient();
    try { await app.close(); } catch { /* closed */ }
    try { await closePool(); } catch { /* closed */ }
  });

  const owner = client(app.baseUrl);
  await owner.login('owner@merchantbloom.test');
  await owner.call('/api/imports', { body: { kind: 'accounts', filename: '00_accounts.csv', csv: accounts() } });

  await owner.call('/api/processors/providers/payarc', { method: 'PUT', body: { environment: 'sandbox', processor_name: 'Alpha' } });
  await owner.call('/api/processors/providers/payarc/credential', { method: 'PUT', body: { fields: { token: 'payarc-token' } } });

  await t.test('settled volume posts one row per batch and a replay adds nothing', async () => {
    const mock = mockClient((url) => (url.includes('/v1/agent/batch/reports')
      ? response(200, { data: [
        { Merchant_Account_Number: '001', Batch_Reference_Number: 'BR-1', Settlement_Date: '2026-11-03', ad_total_sale: '1000.00', ad_total_refunds: '50.00', ad_net_amt: '950.00', Transactions: '12' },
        { Merchant_Account_Number: '001', Batch_Reference_Number: 'BR-2', Settlement_Date: '2026-11-04', ad_total_sale: '400.00', ad_total_refunds: '0.00', ad_net_amt: '400.00', Transactions: '5' },
      ] })
      : response(200, {})));
    setHttpClient(mock);

    const run = await owner.call('/api/processors/providers/payarc/sync', {
      method: 'POST', body: { transport: 'api', data_type: 'settled_volume', from_date: '2026-11-01', to_date: '2026-11-30' },
    });
    assert.equal(run.json.run.status, 'ok', run.text);
    assert.equal(run.json.run.rows_accepted, 2);
    assert.equal(run.json.run.detail.target, 'settled_volume');

    const rows = await dbQuery("select batch_reference, net_cents, transaction_count, month from settled_volume where processor = 'Alpha' order by batch_reference");
    assert.deepEqual(rows.rows.map((r) => r.batch_reference), ['BR-1', 'BR-2']);
    assert.equal(Number(rows.rows[0].net_cents), 95000, 'dollars converted to cents');
    assert.equal(rows.rows[0].month, '2026-11');

    const replay = await owner.call('/api/processors/providers/payarc/sync', {
      method: 'POST', body: { transport: 'api', data_type: 'settled_volume', from_date: '2026-11-01', to_date: '2026-11-30' },
    });
    assert.equal(replay.json.run.rows_accepted, 0, 'the replay posted nothing new');
    const after = await dbQuery("select count(*)::int as n from settled_volume where processor = 'Alpha'");
    assert.equal(after.rows[0].n, 2);
  });

  await t.test('deposits land unapplied, never applied by a feed', async () => {
    const mock = mockClient(() => response(200, {
      data: {
        rows_data: {
          '2026-11-03': { row_data: [
            { processing_date: '2026-11-03', amount: 95000, batch_reference_number: 'BR-1', transType: 'DEPOSIT' },
          ] },
        },
      },
    }));
    setHttpClient(mock);
    const run = await owner.call('/api/processors/providers/payarc/sync', {
      method: 'POST', body: { transport: 'api', data_type: 'deposits', from_date: '2026-11-01', to_date: '2026-11-30' },
    });
    assert.equal(run.json.run.status, 'ok', run.text);
    const deposits = await dbQuery("select reference, amount_cents, status from deposits where processor = 'Alpha' and reference = 'BR-1'");
    assert.equal(deposits.rows.length, 1);
    assert.equal(Number(deposits.rows[0].amount_cents), 95000);
    assert.equal(deposits.rows[0].status, 'unapplied', 'the owner still applies it, which is the control');
  });

  await t.test('chargebacks land as disputes with the deadline logic', async () => {
    const mock = mockClient(() => response(200, {
      data: [
        { case_number: 'CB-1', case_amount: 4500, reason_desc: 'Fraud', report_date: '2026-11-10' },
        { case_number: 'CB-2', case_amount: 1200, reason_desc: 'Not received', report_date: '2026-11-11' },
      ],
    }));
    setHttpClient(mock);
    const run = await owner.call('/api/processors/providers/payarc/sync', {
      method: 'POST', body: { transport: 'api', data_type: 'chargebacks', 'report_date[gte]': '2026-11-01' },
    });
    assert.equal(run.json.run.status, 'ok', run.text);
    const disputes = await dbQuery("select case_number, amount_cents, evidence_due_at, submitted_at from disputes where case_number like 'CB-%' order by case_number");
    assert.deepEqual(disputes.rows.map((d) => d.case_number), ['CB-1', 'CB-2']);
    assert.equal(Number(disputes.rows[0].amount_cents), 4500);
    assert.equal(disputes.rows[0].submitted_at, null, 'nothing is submitted automatically');
    const due = new Date(disputes.rows[0].evidence_due_at);
    const received = new Date('2026-11-10T00:00:00Z');
    assert.equal(Math.round((due - received) / 86400000), 7, 'the same seven-day window the manual route uses');
  });

  await t.test('a locked month refuses a volume feed and writes nothing', async () => {
    const partner = (await dbQuery('select id from partners limit 1')).rows[0].id;
    await dbQuery("insert into payouts (partner_id, month, amount_cents, idempotency_key) values ($1,'2026-11',1000,'lock:feed')", [partner]);
    const before = (await dbQuery('select count(*)::int as n from settled_volume')).rows[0].n;
    const mock = mockClient(() => response(200, { data: [{ Merchant_Account_Number: '001', Batch_Reference_Number: 'BR-9', Settlement_Date: '2026-11-20', ad_net_amt: '10.00' }] }));
    setHttpClient(mock);
    const run = await owner.call('/api/processors/providers/payarc/sync', {
      method: 'POST', body: { transport: 'api', data_type: 'settled_volume', from_date: '2026-11-01', to_date: '2026-11-30' },
    });
    assert.equal(run.json.run.status, 'failed');
    assert.match(run.json.run.reject_reason, /locked/);
    const after = (await dbQuery('select count(*)::int as n from settled_volume')).rows[0].n;
    assert.equal(after, before);
  });
});
