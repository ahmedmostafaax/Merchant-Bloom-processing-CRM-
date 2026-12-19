import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { freshDb, seedDemo, startApp, client, closePool, dbQuery } from './helpers.js';

const accounts = () => fs.readFileSync('seeds/00_accounts.csv', 'utf8');

// A provider file with names nothing in this system knows: the mapping is what makes it importable.
const ODD_FILE = [
  'Txn Ref,Merchant #,Stmt Month,Net Pay,Gross Vol,Note',
  'ODD-1,001,2026-11,120.00,1000.00,',
  'ODD-2,001,2026-11,-20.00,-100.00,chargeback',
].join('\n');

test('column mapping for file imports', async (t) => {
  await freshDb();
  await seedDemo({ accountsCsv: false });
  const app = await startApp();
  t.after(async () => { try { await app.close(); } catch { /* closed */ } try { await closePool(); } catch { /* closed */ } });

  const owner = client(app.baseUrl);
  await owner.login('owner@merchantbloom.test');
  await owner.call('/api/imports', { body: { kind: 'accounts', filename: '00_accounts.csv', csv: accounts() } });

  let mappingId = null;

  await t.test('preview detects the known columns and lists the rest', async () => {
    const r = await owner.call('/api/imports/preview', { body: { filename: 'odd.csv', csv: ODD_FILE, kind: 'residuals', provider: 'payarc' } });
    assert.equal(r.status, 200, r.text);
    assert.deepEqual(r.json.headers, ['Txn Ref', 'Merchant #', 'Stmt Month', 'Net Pay', 'Gross Vol', 'Note']);
    assert.equal(r.json.detected.mapping.line_id, 'Txn Ref');
    assert.equal(r.json.detected.mapping.mid, 'Merchant #');
    assert.equal(r.json.detected.mapping.month, 'Stmt Month');
    assert.equal(r.json.detected.mapping.net, 'Net Pay');
    assert.equal(r.json.detected.mapping.gross, 'Gross Vol');
    assert.deepEqual(r.json.detected.missing_required, []);
    assert.equal(r.json.sample.length, 2);
  });

  await t.test('a mapping is saved per provider and versioned', async () => {
    const v1 = await owner.call('/api/imports/mappings', {
      method: 'POST',
      body: { provider: 'payarc', kind: 'residuals', headers: ['Txn Ref'], mapping: { line_id: 'Txn Ref', mid: 'Merchant #', month: 'Stmt Month', net: 'Net Pay', gross: 'Gross Vol', reason: 'Note' } },
    });
    assert.equal(v1.status, 201, v1.text);
    assert.equal(v1.json.mapping.version, 1);
    mappingId = v1.json.mapping.id;

    const v2 = await owner.call('/api/imports/mappings', {
      method: 'POST',
      body: { provider: 'payarc', kind: 'residuals', mapping: { line_id: 'Txn Ref', mid: 'Merchant #', month: 'Stmt Month', net: 'Net Pay' } },
    });
    assert.equal(v2.json.mapping.version, 2);

    const list = await owner.call('/api/imports/mappings?provider=payarc&kind=residuals');
    assert.deepEqual(list.json.mappings.map((m) => m.version), [2, 1]);
  });

  await t.test('a missing required field is refused with the field names', async () => {
    const bad = await owner.call('/api/imports/mappings', {
      method: 'POST', body: { provider: 'payarc', kind: 'residuals', mapping: { line_id: 'Txn Ref' } },
    });
    assert.equal(bad.status, 400);
    assert.match(bad.text, /MID/);
  });

  await t.test('the import runs through the mapping and keeps the version it used', async () => {
    const r = await owner.call('/api/imports', { body: { kind: 'residuals', filename: 'odd.csv', csv: ODD_FILE, mapping_id: mappingId, provider: 'Alpha' } });
    assert.equal(r.status, 201, r.text);
    assert.equal(r.json.summary.posted, 2, r.text);
    assert.equal(r.json.batch.mapping_id, mappingId);
    const lines = await dbQuery("select source_line_id, net_cents from residual_lines where source_line_id like 'ODD-%' order by source_line_id");
    assert.deepEqual(lines.rows.map((l) => Number(l.net_cents)), [12000, -2000]);
    const batch = await dbQuery('select mapping_id from import_batches where id = $1', [r.json.batch.id]);
    assert.equal(batch.rows[0].mapping_id, mappingId, 'the batch records the mapping it used');
  });

  await t.test('the same file again adds nothing', async () => {
    const before = await dbQuery('select count(*)::int as n from residual_lines');
    const r = await owner.call('/api/imports', { body: { kind: 'residuals', filename: 'odd.csv', csv: ODD_FILE, mapping_id: mappingId, provider: 'Alpha' } });
    assert.equal(r.status, 201);
    assert.equal(r.json.summary.posted, 0);
    assert.equal(r.json.summary.duplicates, 2);
    const after = await dbQuery('select count(*)::int as n from residual_lines');
    assert.equal(after.rows[0].n, before.rows[0].n);
  });

  await t.test('an older mapping version still reads its own file back', async () => {
    const saved = await owner.call('/api/imports/mappings?provider=payarc&kind=residuals');
    const v1 = saved.json.mappings.find((m) => m.version === 1);
    assert.equal(v1.mapping.gross, 'Gross Vol');
    const v2 = saved.json.mappings.find((m) => m.version === 2);
    assert.equal(v2.mapping.gross, null, 'the newer version dropped the gross column');
  });

  await t.test('a deposit file maps and lands as an unapplied deposit', async () => {
    const file = 'Batch Ref,Deposit Amt,Period\nDEP-1,500.00,2026-11\n';
    const r = await owner.call('/api/imports', {
      body: {
        kind: 'deposits', filename: 'deposits.csv', csv: file, provider: 'Alpha',
        mapping: { reference: 'Batch Ref', amount: 'Deposit Amt', month: 'Period' },
      },
    });
    assert.equal(r.status, 201, r.text);
    const rows = await dbQuery("select reference, amount_cents, status from deposits where reference = 'DEP-1'");
    assert.equal(rows.rows.length, 1);
    assert.equal(Number(rows.rows[0].amount_cents), 50000);
    assert.equal(rows.rows[0].status, 'unapplied', 'a file never applies a deposit on its own');
  });
});
