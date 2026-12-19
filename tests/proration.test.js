import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { freshDb, seedDemo, startApp, client, closePool } from './helpers.js';

const csv = (name) => fs.readFileSync(`seeds/${name}`, 'utf8');

test('A6: a mid-month change is priced by the days each partner held the account', async (t) => {
  await freshDb();
  await seedDemo({ accountsCsv: false });
  const app = await startApp();
  const owner = client(app.baseUrl);
  await owner.login('owner@merchantbloom.test');

  await owner.call('/api/imports', { body: { kind: 'accounts', filename: '00_accounts.csv', csv: csv('00_accounts.csv') } });
  const accounts = await owner.call('/api/accounts');
  const alpha = accounts.json.accounts.find((a) => a.processor === 'Alpha');
  const partners = await owner.call('/api/partners');
  const pB = partners.json.partners.find((p) => p.code === 'B');

  // 40% from the start of the year, 25% from 16 November: 15 days at 40, 15 days at 25.
  const change = await owner.call(`/api/accounts/${alpha.id}/assignments`, {
    body: { partner_id: pB.id, split_pct: 25, effective_from: '2026-11-16' },
  });
  assert.equal(change.status, 201);

  await owner.call('/api/imports', { body: { kind: 'residuals', filename: '01_original.csv', csv: csv('01_original.csv') } });

  await t.test('the line is split between the two partners and the house', async () => {
    const built = await owner.call('/api/pay-orders', { body: { month: '2026-11' } });
    assert.equal(built.status, 201);
    const v = await owner.call(`/api/pay-orders/${built.json.version.id}`);

    const rows = v.json.lines.filter((l) => l.source_line_id === 'A1');
    assert.equal(rows.length, 3, 'two partner components plus the house remainder');
    const total = rows.reduce((a, l) => a + Number(l.partner_cents), 0);
    // 100.00 at 40% for 15 of 30 days = 20.00, plus 100.00 at 25% for 15 of 30 days = 12.50
    assert.equal(total, 3250, 'USD 32.50 on a 100.00 line');
    const house = rows.reduce((a, l) => a + Number(l.house_cents), 0);
    assert.equal(house, 6750, 'USD 67.50 stays with the house');

    const notes = rows.map((l) => l.note).join(' ');
    assert.match(notes, /15 of 30 days/);
  });

  await t.test('the version totals add up and nothing is lost', async () => {
    const versions = await owner.call('/api/pay-orders?month=2026-11');
    const v = await owner.call(`/api/pay-orders/${versions.json.versions[0].id}`);
    assert.equal(Number(v.json.basis_total_cents), 25000);
    assert.equal(
      Number(v.json.partner_total_cents) + Number(v.json.house_total_cents),
      Number(v.json.basis_total_cents),
      'partner plus house equals the gross, to the cent',
    );
  });

  await t.test('a whole-month line is still one row, not a split', async () => {
    const versions = await owner.call('/api/pay-orders?month=2026-11');
    const v = await owner.call(`/api/pay-orders/${versions.json.versions[0].id}`);
    const a3 = v.json.lines.filter((l) => l.source_line_id === 'A3');
    assert.equal(a3.length, 3, 'the same mid-month term applies to every line that month');
  });

  await app.close();
  await closePool();
});
