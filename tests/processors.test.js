import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { freshDb, seedDemo, startApp, client, closePool, dbQuery } from './helpers.js';
import { resetHttpClient, setHttpClient } from '../server/domain/processors/api-transport.js';
import { fetchFeed } from '../server/domain/processors/feeds.js';
import { payarc } from '../server/domain/processors/adapters/payarc.js';
import { wowNetevia } from '../server/domain/processors/adapters/wow-netevia.js';
import { luqra } from '../server/domain/processors/adapters/luqra.js';

const csv = (name) => fs.readFileSync(`seeds/${name}`, 'utf8');
const TOKEN = 'sk_live_TEST_secret_value_1234567890';

function response(status, body, headers = {}) {
  return {
    status,
    headers: { get: (name) => headers[String(name).toLowerCase()] ?? null },
    text: async () => (typeof body === 'string' ? body : JSON.stringify(body ?? {})),
  };
}

function mockClient(handler) {
  const calls = [];
  const fn = async (url, opts) => { calls.push({ url: String(url), opts }); return handler(String(url), opts, calls.length); };
  fn.calls = calls;
  return fn;
}

const rowFor = (overrides = {}) => ({ ...overrides });

test('processor integration: documented endpoints, honest gaps', async (t) => {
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
  await owner.call('/api/imports', { body: { kind: 'accounts', filename: '00_accounts.csv', csv: csv('00_accounts.csv') } });

  const setConfig = async (key, body) => {
    const r = await owner.call(`/api/processors/providers/${key}`, { method: 'PUT', body });
    assert.equal(r.status, 200, r.text);
    return r.json.provider;
  };
  const setCredential = async (key, fields) => {
    const r = await owner.call(`/api/processors/providers/${key}/credential`, { method: 'PUT', body: { fields } });
    assert.equal(r.status, 200, r.text);
    assert.equal(r.text.includes(Object.values(fields)[0]), false, 'the credential never comes back');
    return r.json.provider;
  };

  await t.test('the matrix states what each provider actually documents', async () => {
    const r = await owner.call('/api/processors/providers');
    const by = Object.fromEntries(r.json.providers.map((p) => [p.key, p]));

    const payarcCaps = Object.fromEntries(by.payarc.capabilities.map((c) => [c.data_type, c]));
    for (const dt of ['boarding', 'application_status', 'settled_volume', 'deposits', 'chargebacks', 'residual']) {
      assert.equal(payarcCaps[dt].api, 'yes', `PayArc documents ${dt}`);
      assert.equal(payarcCaps[dt].api_documented, true);
    }
    assert.equal(payarcCaps.residual.syncs, true, 'residual is the feed that posts');
    assert.equal(payarcCaps.deposits.syncs, false, 'deposits are fetched, not posted');

    const neteviaCaps = Object.fromEntries(by.wow_netevia.capabilities.map((c) => [c.data_type, c]));
    assert.equal(neteviaCaps.boarding.api, 'yes');
    assert.equal(neteviaCaps.application_status.api, 'yes');
    assert.equal(neteviaCaps.settled_volume.api, 'no');
    assert.equal(neteviaCaps.settled_volume.file, 'yes');
    assert.equal(neteviaCaps.chargebacks.api, 'no');
    assert.equal(neteviaCaps.residual.api, 'no');
    assert.equal(neteviaCaps.residual.file, 'no', 'Netevia publishes no residual report at all');
    assert.ok(by.wow_netevia.sftp.required_config.length >= 4, 'the SFTP transport lists what it needs');

    const luqraCaps = Object.fromEntries(by.luqra.capabilities.map((c) => [c.data_type, c]));
    assert.equal(luqraCaps.settled_volume.api, 'yes', 'statements give monthly volume');
    for (const dt of ['boarding', 'application_status', 'deposits', 'chargebacks', 'residual']) {
      assert.equal(luqraCaps[dt].api, 'no', `Luqra does not document ${dt}`);
    }

    assert.equal(by.wow_netevia.environments.production, undefined, 'Netevia has no documented production host');
    assert.ok(by.payarc.feeds.length >= 6, 'the PayArc feed catalogue is data on the row');
  });

  await t.test('PayArc: boarding sends the documented method, path and bearer header', async () => {
    await setConfig('payarc', { environment: 'sandbox' });
    await setCredential('payarc', { token: TOKEN });
    const mock = mockClient(() => response(200, { ok: true }));
    setHttpClient(mock);

    const result = await fetchFeed({
      adapter: payarc, row: rowFor({ environment: 'sandbox' }), dataType: 'boarding',
      credential: { token: TOKEN }, params: {},
    });
    assert.equal(result.items.length, 1);
    const call = mock.calls[0];
    assert.equal(call.url, 'https://testapi.payarc.net/v1/agent-hub/apply/add-lead');
    assert.equal(call.opts.method, 'POST');
    assert.equal(call.opts.headers.authorization, `Bearer ${TOKEN}`);
    assert.equal(call.opts.headers.accept, 'application/json');
  });

  await t.test('PayArc: status sends MerchantCode and parses the documented fields', async () => {
    const mock = mockClient(() => response(200, {
      MerchantCode: 'M-100', Status: 'Approved', StatusDescription: 'Approved by UW',
      LeadCode: 'L1', LeadStatus: 'Closed', AccountCode: 'A1', AccountMID: '0012345', AccountStatus: 'Active',
    }));
    setHttpClient(mock);
    const result = await fetchFeed({
      adapter: payarc, row: rowFor({ environment: 'sandbox' }), dataType: 'application_status',
      credential: { token: TOKEN }, params: { MerchantCode: 'M-100' },
    });
    const call = mock.calls[0];
    assert.equal(call.url, 'https://testapi.payarc.net/v1/agent-hub/apply/lead-status');
    assert.equal(call.opts.method, 'POST');
    assert.deepEqual(JSON.parse(call.opts.body), { MerchantCode: 'M-100' });
    assert.equal(result.items[0].Status, 'Approved');
    assert.equal(result.items[0].AccountMID, '0012345');
  });

  await t.test('PayArc: deposits send the documented dates and flatten data.rows_data[date].row_data', async () => {
    const mock = mockClient((url) => (new URL(url).searchParams.get('page') === '1'
      ? response(200, {
        data: {
          rows_data: {
            '2026-11-05': { row_data: [
              { processing_date: '2026-11-05', amount: 120000, transType: 'DEPOSIT', batch_flag: 1, transaction_count: 4 },
              { processing_date: '2026-11-05', amount: -500, transType: 'FEES', batch_flag: 1, transaction_count: 1 },
            ] },
          },
          row_totals: { amount: 119500 },
        },
      })
      : response(200, { data: { rows_data: {} } })));
    setHttpClient(mock);

    const result = await fetchFeed({
      adapter: payarc, row: rowFor({ environment: 'sandbox' }), dataType: 'deposits',
      credential: { token: TOKEN }, params: { from_date: '2026-11-01', to_date: '2026-11-30' },
    });
    const url = new URL(mock.calls[0].url);
    assert.equal(url.pathname, '/v1/deposit/summary');
    assert.equal(url.searchParams.get('from_date'), '2026-11-01');
    assert.equal(url.searchParams.get('to_date'), '2026-11-30');
    assert.equal(url.searchParams.get('limit'), '25');
    assert.equal(url.searchParams.get('page'), '1');
    assert.equal(result.items.length, 2);
    assert.equal(result.items[0].amount, 120000);
    assert.equal(result.items[1].transType, 'FEES');
  });

  await t.test('PayArc: chargebacks and residuals use their documented paths and field names', async () => {
    const mock = mockClient((url) => (url.includes('/v1/cases')
      ? response(200, { data: [{ case_number: 'C-1', case_amount: 4500, status: 'Open', reason_desc: 'Fraud', report_date: '2026-11-10' }] })
      : response(200, { row_data: [{ mid: '001', dba_name: 'Demo Shop', txn: 10, inc: 500.0, exp: 100.0, boarded_date: '2025-01-01' }] })));
    setHttpClient(mock);

    const chargebacks = await fetchFeed({
      adapter: payarc, row: rowFor({ environment: 'sandbox' }), dataType: 'chargebacks',
      credential: { token: TOKEN }, params: { 'report_date[gte]': '2026-11-01', 'report_date[lte]': '2026-11-30' },
    });
    const cbUrl = new URL(mock.calls[0].url);
    assert.equal(cbUrl.pathname, '/v1/cases');
    assert.equal(cbUrl.searchParams.get('report_date[gte]'), '2026-11-01');
    assert.equal(chargebacks.items[0].case_number, 'C-1');
    assert.equal(chargebacks.items[0].case_amount, 4500);

    const residuals = await fetchFeed({
      adapter: payarc, row: rowFor({ environment: 'sandbox' }), dataType: 'residual',
      credential: { token: TOKEN }, params: { from_date: '2026-11-01', to_date: '2026-11-30' },
    });
    const resUrl = new URL(mock.calls[1].url);
    assert.equal(resUrl.pathname, '/v1/residual_table_summaries');
    assert.equal(resUrl.searchParams.get('from_date'), '2026-11-01');
    assert.equal(residuals.items[0].mid, '001');
    assert.equal(residuals.items[0].dba_name, 'Demo Shop');
  });

  await t.test('Netevia: boarding and status use Basic auth on the staging host', async () => {
    const mock = mockClient((url) => (url.includes('/status')
      ? response(200, { data: { status: 'Approved', statusDate: '2026-11-02', mid: 'MID-9' }, status: 'ok', requestId: 'r1' })
      : response(200, { success: true, validationErrors: [] })));
    setHttpClient(mock);
    const credential = { username: 'svc-user', password: 'svc-pass' };

    await fetchFeed({ adapter: wowNetevia, row: rowFor({}), dataType: 'boarding', credential, params: {} });
    const boarding = mock.calls[0];
    assert.equal(boarding.url, 'https://hq.staging.netevia.dev/api/v2/merchant/submit');
    assert.equal(boarding.opts.method, 'POST');
    assert.equal(boarding.opts.headers.authorization, `Basic ${Buffer.from('svc-user:svc-pass').toString('base64')}`);

    const status = await fetchFeed({ adapter: wowNetevia, row: rowFor({}), dataType: 'application_status', credential, params: { id: 'M-9' } });
    const statusUrl = new URL(mock.calls[1].url);
    assert.equal(statusUrl.pathname, '/api/v1/merchant/status');
    assert.equal(statusUrl.searchParams.get('id'), 'M-9');
    assert.equal(status.items[0]['data.status'], 'Approved');
    assert.equal(status.items[0]['data.mid'], 'MID-9');
  });

  await t.test('Netevia: production has no documented base URL, so it says so and sends nothing', async () => {
    const mock = mockClient(() => { throw new Error('the test must not reach the network'); });
    setHttpClient(mock);
    const credential = { username: 'u', password: 'p' };
    await assert.rejects(
      () => fetchFeed({ adapter: wowNetevia, row: rowFor({ environment: 'production' }), dataType: 'boarding', credential, params: {} }),
      (err) => {
        assert.equal(err.name, 'NotConfiguredError');
        assert.ok(err.missing.some((m) => m.includes('production')), err.missing.join(', '));
        return true;
      },
    );
    assert.equal(mock.calls.length, 0, 'nothing was requested');
  });

  await t.test('Netevia: financial feeds are files, not API endpoints', async () => {
    for (const dataType of ['settled_volume', 'deposits', 'chargebacks', 'residual']) {
      const r = await owner.call('/api/processors/providers/wow_netevia/fetch', { method: 'POST', body: { data_type: dataType } });
      assert.equal(r.status, 400, `${dataType} is refused as an API feed`);
    }
  });

  await t.test('Luqra: statements use cursor pagination and the documented totals', async () => {
    const mock = mockClient((url) => {
      const cursor = new URL(url).searchParams.get('cursor');
      return cursor
        ? response(200, { data: [{ totalPaymentCount: 2, totalProcessingVolumeMinorUnits: 500 }], meta: { pagination: { nextCursor: null } } })
        : response(200, { data: [{ totalPaymentCount: 3, totalProcessingVolumeMinorUnits: 900, totalDiscountFeesMinorUnits: 40 }], meta: { pagination: { nextCursor: 'cur-2' } } });
    });
    setHttpClient(mock);
    const result = await fetchFeed({
      adapter: luqra, row: rowFor({ environment: 'sandbox' }), dataType: 'settled_volume',
      credential: { token: 'luqra-now.org.test_abc' }, params: {},
    });
    const first = new URL(mock.calls[0].url);
    assert.equal(first.origin + first.pathname, 'https://staging.api.now.luqra.com/v1/statements/');
    assert.equal(first.searchParams.get('limit'), '20');
    assert.equal(mock.calls[0].opts.headers.authorization, 'Bearer luqra-now.org.test_abc');
    assert.equal(new URL(mock.calls[1].url).searchParams.get('cursor'), 'cur-2');
    assert.equal(result.items.length, 2);
    assert.equal(result.items[0].totalProcessingVolumeMinorUnits, 900);
    assert.equal(result.items[1].totalPaymentCount, 2);
  });

  await t.test('Luqra: only statements are documented, so the rest are refused', async () => {
    for (const dataType of ['boarding', 'application_status', 'deposits', 'chargebacks', 'residual']) {
      const r = await owner.call('/api/processors/providers/luqra/fetch', { method: 'POST', body: { data_type: dataType } });
      assert.equal(r.status, 400, `${dataType} is refused`);
    }
  });

  await t.test('a missing credential produces the precise list, not a guessed value', async () => {
    const mock = mockClient(() => { throw new Error('the test must not reach the network'); });
    setHttpClient(mock);
    await setConfig('luqra', { environment: 'sandbox' });
    const sync = await owner.call('/api/processors/providers/luqra/sync', { method: 'POST', body: { transport: 'api', data_type: 'settled_volume' } });
    assert.equal(sync.status, 201);
    assert.equal(sync.json.run.status, 'not_configured');
    assert.ok(sync.json.run.detail.missing.includes('credential'));
    assert.equal(mock.calls.length, 0);
  });

  await t.test('a residual sync posts through the pipeline, and a replay adds nothing', async () => {
    await setConfig('payarc', {
      environment: 'sandbox',
      processor_name: 'Alpha',
      field_map: { line_id: 'mid', mid: 'mid', month: 'literal:2026-11', amount: 'inc', reason: 'dba_name' },
    });
    const mock = mockClient((url) => (new URL(url).searchParams.get('page') === '1'
      ? response(200, { row_data: [
        { mid: '001', dba_name: 'Demo Shop', inc: 500.0, exp: 100.0 },
      ] })
      : response(200, { row_data: [] })));
    setHttpClient(mock);

    const first = await owner.call('/api/processors/providers/payarc/sync', {
      method: 'POST', body: { transport: 'api', data_type: 'residual', from_date: '2026-11-01', to_date: '2026-11-30' },
    });
    assert.equal(first.json.run.status, 'ok', first.text);
    assert.equal(first.json.run.rows_accepted, 1);
    const before = await dbQuery('select count(*)::int as n from residual_lines');

    const replay = await owner.call('/api/processors/providers/payarc/sync', {
      method: 'POST', body: { transport: 'api', data_type: 'residual', from_date: '2026-11-01', to_date: '2026-11-30' },
    });
    assert.equal(replay.json.run.status, 'ok');
    const after = await dbQuery('select count(*)::int as n from residual_lines');
    assert.equal(after.rows[0].n, before.rows[0].n, 'the replay added nothing');
  });

  await t.test('a failed auth is reported precisely and never leaks the token', async () => {
    const mock = mockClient(() => response(401, { message: 'bad token' }));
    setHttpClient(mock);
    const test1 = await owner.call('/api/processors/providers/payarc/test', { method: 'POST', body: { data_type: 'boarding' } });
    assert.equal(test1.json.result.status, 'auth_failed');
    assert.match(test1.json.result.detail, /401/);
    assert.equal(test1.text.includes(TOKEN), false);

    const sync = await owner.call('/api/processors/providers/payarc/sync', { method: 'POST', body: { transport: 'api', data_type: 'residual' } });
    assert.equal(sync.status, 502);
    assert.equal(sync.json.run.status, 'failed');
    assert.equal(sync.text.includes(TOKEN), false);
  });

  await t.test('a secret never reaches a table, an audit row, an error or a log', async () => {
    const configs = await dbQuery('select * from provider_configs');
    const runs = await dbQuery('select * from sync_runs');
    const audits = await dbQuery('select * from audit_log');
    for (const blob of [JSON.stringify(configs.rows), JSON.stringify(runs.rows), JSON.stringify(audits.rows)]) {
      assert.equal(blob.includes(TOKEN), false, 'no stored row carries the credential');
    }
    assert.equal(configs.rows.some((r) => r.credential_ciphertext), true);

    const logs = [];
    const originals = { error: console.error, warn: console.warn, log: console.log };
    console.error = (...a) => logs.push(a.join(' '));
    console.warn = (...a) => logs.push(a.join(' '));
    console.log = (...a) => logs.push(a.join(' '));
    try {
      await owner.call('/api/processors/providers/payarc/sync', { method: 'POST', body: { transport: 'api', data_type: 'residual' } });
      await owner.call('/api/processors/providers/payarc/test', { method: 'POST', body: { data_type: 'boarding' } });
    } finally {
      console.error = originals.error;
      console.warn = originals.warn;
      console.log = originals.log;
    }
    assert.equal(logs.join('\n').includes(TOKEN), false, 'nothing was logged');
  });

  await t.test('the file transport still works, and a replayed file adds nothing', async () => {
    const file = 'processor,mid,month,line_id,net_usd,reason\nAlpha,001,2026-11,F1,120.00,\nAlpha,001,2026-11,F2,-20.00,chargeback\n';
    const first = await owner.call('/api/processors/providers/luqra/sync', { method: 'POST', body: { transport: 'file', filename: 'luqra.csv', csv: file } });
    assert.equal(first.json.run.status, 'ok');
    const before = await dbQuery('select count(*)::int as n from residual_lines');
    const replay = await owner.call('/api/processors/providers/luqra/sync', { method: 'POST', body: { transport: 'file', filename: 'luqra.csv', csv: file } });
    assert.equal(replay.json.run.rows_accepted, 2, 'reported as duplicates');
    const after = await dbQuery('select count(*)::int as n from residual_lines');
    assert.equal(after.rows[0].n, before.rows[0].n);
  });

  await t.test('the screen row carries the documented feeds and the missing list', async () => {
    const r = await owner.call('/api/processors/providers');
    const payarcRow = r.json.providers.find((p) => p.key === 'payarc');
    assert.ok(payarcRow.feeds.some((f) => f.path === 'deposit/summary'));
    assert.ok(payarcRow.feeds.every((f) => f.source));
    const neteviaRow = r.json.providers.find((p) => p.key === 'wow_netevia');
    assert.ok(neteviaRow.api_missing.some((m) => m.includes('username')), 'the missing credential is on the row');
    assert.ok(neteviaRow.transports.api.pending.some((m) => m.includes('production base URL')), 'the missing production host is listed');
  });
});
