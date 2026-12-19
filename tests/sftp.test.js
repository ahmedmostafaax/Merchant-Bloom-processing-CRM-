import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { freshDb, seedDemo, startApp, client, closePool, dbQuery } from './helpers.js';
import { resetSftpClient, setSftpClient } from '../server/domain/processors/sftp.js';

const accounts = () => fs.readFileSync('seeds/00_accounts.csv', 'utf8');

const TXN_XML = `<?xml version="1.0"?>
<Export><Batches>
  <Batch><InternalId>001</InternalId><BatchId>B-100</BatchId><BatchDate>2026-11-05</BatchDate><NetDepositAmount>120000</NetDepositAmount><SalesAmount>130000</SalesAmount><RefundAmount>10000</RefundAmount><TransactionsCount>12</TransactionsCount></Batch>
  <Batch><InternalId>001</InternalId><BatchId>B-101</BatchId><BatchDate>2026-11-06</BatchDate><NetDepositAmount>50000</NetDepositAmount><SalesAmount>52000</SalesAmount><RefundAmount>2000</RefundAmount><TransactionsCount>5</TransactionsCount></Batch>
</Batches></Export>`;

const ACH_XML = `<?xml version="1.0"?>
<Export><Deposits>
  <Deposit><ReferenceNumber>DEP-900</ReferenceNumber><Amount>120000</Amount><AchPeriod>2026-11-05</AchPeriod><DepositType>Batch</DepositType></Deposit>
</Deposits></Export>`;

const CB_XML = `<?xml version="1.0"?>
<Export><Cases>
  <Case><CaseNumber>C-500</CaseNumber><CaseAmount>4500</CaseAmount><ReasonCode>FRAUD</ReasonCode><DateTransaction>2026-11-04</DateTransaction></Case>
</Cases></Export>`;

const RESERVE_JSON = JSON.stringify({ rows: [{ grossSales: 1000, reserveWithheld: 50 }] });

/** A fake SFTP client: no socket, no network, just the files a server would have that day. */
function fakeClient(files) {
  let connections = 0;
  class FakeSftp {
    constructor() { this.connected = false; }
    async connect() { this.connected = true; connections += 1; }
    async get(path) {
      if (!(path in files)) throw new Error(`No such file: ${path}`);
      return Buffer.from(files[path], 'utf8');
    }
    async list() { return Object.keys(files).map((name) => ({ name })); }
    async end() { this.connected = false; }
  }
  FakeSftp.connectionCount = () => connections;
  return FakeSftp;
}

const FILES = {
  '/in/download/20261105/Transactions': TXN_XML,
  '/in/download/20261105/ACH': ACH_XML,
  '/in/download/20261105/Chargeback': CB_XML,
  '/in/download/20261105/ReserveFunding': RESERVE_JSON,
};

test('SFTP transport for Netevia daily files', async (t) => {
  await freshDb();
  await seedDemo({ accountsCsv: false });
  const app = await startApp();
  t.after(async () => {
    resetSftpClient();
    try { await app.close(); } catch { /* closed */ }
    try { await closePool(); } catch { /* closed */ }
  });

  const owner = client(app.baseUrl);
  await owner.login('owner@merchantbloom.test');
  await owner.call('/api/imports', { body: { kind: 'accounts', filename: '00_accounts.csv', csv: accounts() } });

  await t.test('without credentials it says exactly what is missing and connects to nothing', async () => {
    const Fake = fakeClient(FILES);
    setSftpClient(Fake);
    const run = await owner.call('/api/processors/providers/wow_netevia/sftp/fetch', { method: 'POST', body: { date: '2026-11-05' } });
    assert.equal(run.status, 201);
    assert.equal(run.json.run.status, 'not_configured');
    const missing = run.json.run.detail.missing.join(', ');
    assert.match(missing, /SFTP host/);
    assert.match(missing, /username/);
    assert.match(missing, /password or private key/);
    assert.equal(Fake.connectionCount(), 0, 'no connection was attempted');
  });

  await t.test('configured, it fetches the dated files and posts each into its own record', async () => {
    const Fake = fakeClient(FILES);
    setSftpClient(Fake);
    await owner.call('/api/processors/providers/wow_netevia/sftp', {
      method: 'PUT', body: { sftp: { host: 'sftp.example.test', port: 22, username: 'mb-svc', directory: '/in' } },
    });
    await owner.call('/api/processors/providers/wow_netevia/credential', { method: 'PUT', body: { fields: { password: 'sftp-password-value' } } });
    await owner.call('/api/processors/providers/wow_netevia', { method: 'PUT', body: { processor_name: 'Beta' } });

    const run = await owner.call('/api/processors/providers/wow_netevia/sftp/fetch', { method: 'POST', body: { date: '2026-11-05' } });
    assert.equal(run.status, 201, run.text);
    assert.equal(run.json.run.status, 'ok', run.text);
    assert.ok(run.json.run.rows_accepted >= 3, 'volume, deposit and chargeback rows posted');

    const volume = await dbQuery("select mid, batch_reference, net_cents, transaction_count from settled_volume where processor = 'Beta' order by batch_reference");
    assert.deepEqual(volume.rows.map((r) => r.batch_reference), ['B-100', 'B-101']);
    assert.equal(Number(volume.rows[0].net_cents), 120000);

    const deposits = await dbQuery("select reference, amount_cents, status from deposits where reference = 'DEP-900'");
    assert.equal(deposits.rows.length, 1);
    assert.equal(deposits.rows[0].status, 'unapplied', 'a feed never applies a deposit');

    const disputes = await dbQuery("select case_number, amount_cents from disputes where case_number = 'C-500'");
    assert.equal(disputes.rows.length, 1);
    assert.equal(Number(disputes.rows[0].amount_cents), 4500);
  });

  await t.test('a replay of the same day adds nothing', async () => {
    const before = {
      volume: (await dbQuery('select count(*)::int as n from settled_volume')).rows[0].n,
      deposits: (await dbQuery('select count(*)::int as n from deposits')).rows[0].n,
      disputes: (await dbQuery('select count(*)::int as n from disputes')).rows[0].n,
    };
    const Fake = fakeClient(FILES);
    setSftpClient(Fake);
    const run = await owner.call('/api/processors/providers/wow_netevia/sftp/fetch', { method: 'POST', body: { date: '2026-11-05' } });
    assert.equal(run.json.run.status, 'ok');
    const after = {
      volume: (await dbQuery('select count(*)::int as n from settled_volume')).rows[0].n,
      deposits: (await dbQuery('select count(*)::int as n from deposits')).rows[0].n,
      disputes: (await dbQuery('select count(*)::int as n from disputes')).rows[0].n,
    };
    assert.deepEqual(after, before, 'every record is idempotent');
  });

  await t.test('a missing file is reported without stopping the others', async () => {
    const partial = { '/in/download/20261106/Transactions': TXN_XML };
    const Fake = fakeClient(partial);
    setSftpClient(Fake);
    const run = await owner.call('/api/processors/providers/wow_netevia/sftp/fetch', { method: 'POST', body: { date: '2026-11-06' } });
    assert.equal(run.status, 201);
    const files = run.json.run.detail.files;
    assert.equal(files.find((f) => f.type === 'Transactions').fetched, 2);
    assert.ok(files.find((f) => f.type === 'ACH').error, 'the absent file is named');
  });

  await t.test('a locked month refuses the whole file', async () => {
    const partner = (await dbQuery('select id from partners limit 1')).rows[0].id;
    await dbQuery("insert into payouts (partner_id, month, amount_cents, idempotency_key) values ($1,'2026-11',1000,'lock:sftp')", [partner]);
    const before = (await dbQuery('select count(*)::int as n from settled_volume')).rows[0].n;
    const Fake = fakeClient({ '/in/download/20261107/Transactions': TXN_XML });
    setSftpClient(Fake);
    const run = await owner.call('/api/processors/providers/wow_netevia/sftp/fetch', { method: 'POST', body: { date: '2026-11-07' } });
    assert.equal(run.json.run.status, 'failed');
    assert.match(run.json.run.reject_reason, /locked/);
    const after = (await dbQuery('select count(*)::int as n from settled_volume')).rows[0].n;
    assert.equal(after, before, 'nothing was written into a closed month');
  });
});
