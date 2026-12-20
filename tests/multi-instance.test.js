import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { freshDb, seedDemo, startApp, client, dbQuery, closePool } from './helpers.js';

const csv = (name) => fs.readFileSync(`seeds/${name}`, 'utf8');

test('two instances running the critical path at the same moment', async (t) => {
  await freshDb();
  await seedDemo({ accountsCsv: false });
  const app = await startApp();
  t.after(async () => { await app.close(); await closePool(); });
  const owner = client(app.baseUrl);
  await owner.login('owner@merchantbloom.test');
  await owner.call('/api/imports', { body: { kind: 'accounts', filename: '00_accounts.csv', csv: csv('00_accounts.csv') } });
  await owner.call('/api/imports', { body: { kind: 'residuals', filename: '01_original.csv', csv: csv('01_original.csv') } });

  await t.test('two publishes of the same month leave exactly one published order', async () => {
    const first = await owner.call('/api/pay-orders', { body: { month: '2026-11' } });
    const second = await owner.call('/api/pay-orders', { body: { month: '2026-11' } });
    assert.equal(first.status, 201);
    assert.equal(second.status, 201);
    assert.notEqual(first.json.version.id, second.json.version.id);

    // The two publishers act as two instances would: no shared process, one database.
    const results = await Promise.all([
      owner.call(`/api/pay-orders/${first.json.version.id}/publish`, { body: {} }),
      owner.call(`/api/pay-orders/${second.json.version.id}/publish`, { body: {} }),
    ]);
    assert.deepEqual(results.map((r) => r.status), [200, 200], 'both calls are accepted');

    const published = await dbQuery("select id, version from pay_order_versions where month = '2026-11' and status = 'published'");
    assert.equal(published.rowCount, 1, 'one published order for the month, never two');
  });

  await t.test('two seeds at the same moment seed once', async () => {
    const { seed } = await import('../scripts/seed.js');
    await dbQuery('truncate pay_order_lines, pay_order_terms, pay_order_versions, residual_lines, import_rows, import_batches, exceptions, deposits, holds, deposit_applications, documents, terminals, assignments, processing_accounts, locations, contacts, business_owners, businesses, legal_owners, lead_stage_history, leads, audit_log, login_attempts, users, partners restart identity cascade');
    const results = await Promise.all([seed({}), seed({})]);
    const users = await dbQuery('select count(*)::int as n from users');
    const partners = await dbQuery('select count(*)::int as n from partners');
    assert.equal(users.rows[0].n, 5, 'five demo users, not ten');
    assert.equal(partners.rows[0].n, 4, 'four partners, not eight');
    assert.equal(results.filter((r) => !r.skipped).length, 1, 'one run did the work, the other found it done');
  });

  await t.test('two migrations at the same moment apply a new file once', async () => {
    const { migrate } = await import('../scripts/migrate.js');
    // A throwaway directory holding every real migration plus one that has never run, so both
    // instances have work to do. Without the lock both would try to apply it and one would die on
    // the ledger's primary key.
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mb-migrations-'));
    for (const f of fs.readdirSync('migrations')) fs.copyFileSync(path.join('migrations', f), path.join(dir, f));
    fs.writeFileSync(path.join(dir, '999_parallel_test.sql'), 'create table if not exists parallel_test_only (id int);');
    try {
      await Promise.all([migrate({ silent: true, dir }), migrate({ silent: true, dir })]);
      const ledger = await dbQuery("select count(*)::int as n from schema_migrations where filename = '999_parallel_test.sql'");
      assert.equal(ledger.rows[0].n, 1, 'the file is recorded once');
    } finally {
      await dbQuery("delete from schema_migrations where filename = '999_parallel_test.sql'");
      await dbQuery('drop table if exists parallel_test_only');
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
