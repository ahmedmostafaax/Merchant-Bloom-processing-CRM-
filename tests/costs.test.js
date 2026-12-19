import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { freshDb, seedDemo, startApp, client, closePool, dbQuery } from './helpers.js';

const csv = (name) => fs.readFileSync(`seeds/${name}`, 'utf8');

test('C8: service cost by location and merchant exits', async (t) => {
  await freshDb();
  await seedDemo({ accountsCsv: false });
  const app = await startApp();
  t.after(async () => { try { await app.close(); } catch { /* already closed */ } try { await closePool(); } catch { /* already closed */ } });
  const owner = client(app.baseUrl);
  const isoA = client(app.baseUrl);
  await owner.login('owner@merchantbloom.test');
  await isoA.login('iso.a@merchantbloom.test');

  await owner.call('/api/imports', { body: { kind: 'accounts', filename: '00_accounts.csv', csv: csv('00_accounts.csv') } });
  await owner.call('/api/imports', { body: { kind: 'residuals', filename: '01_original.csv', csv: csv('01_original.csv') } });
  await owner.call('/api/imports', { body: { kind: 'residuals', filename: '04_beta.csv', csv: csv('04_beta.csv') } });

  const locations = (await dbQuery('select id, name from locations order by name')).rows;
  const east = locations.find((l) => l.name === 'East');
  const west = locations.find((l) => l.name === 'West');
  const beta1 = (await dbQuery(`select id from processing_accounts where processor='Beta' and mid='001'`)).rows[0].id;
  const beta2 = (await dbQuery(`select id from processing_accounts where processor='Beta' and mid='002'`)).rows[0].id;

  await t.test('C8: cost is tracked against the income it protected', async () => {
    const a = await owner.call('/api/costs', { body: { location_id: east.id, kind: 'support_time', amount_usd: '300.00', minutes: 240, at: '2026-11-14', note: 'Onsite visit' } });
    assert.equal(a.status, 201);
    assert.equal(Number(a.json.cost.amount_cents), 30000);
    const b = await owner.call('/api/costs', { body: { processing_account_id: beta1, kind: 'terminal_subsidy', amount_usd: '100.00', at: '2026-11-20' } });
    assert.equal(b.status, 201);
    assert.equal(b.json.cost.location_id, west.id, 'the account location is inherited');

    const s = await owner.call('/api/costs/summary?month=2026-11');
    assert.equal(s.status, 200);
    const eastRow = s.json.locations.find((l) => l.location_name === 'East');
    assert.equal(eastRow.income_cents, 25000, 'Alpha booked 250.00 at East');
    assert.equal(eastRow.cost_cents, 30000);
    assert.equal(eastRow.net_cents, -5000);
    assert.equal(eastRow.cost_share_pct, 120, 'cost is 120% of the income it protected');
    const westRow = s.json.locations.find((l) => l.location_name === 'West');
    assert.equal(westRow.income_cents, 20000);
    assert.equal(westRow.cost_share_pct, 50);
    assert.equal(s.json.totals.income_cents, 48000, '250.00 Alpha plus 230.00 Beta booked');
    assert.equal(s.json.totals.cost_cents, 40000);
    assert.equal(s.json.totals.net_cents, 8000);
    assert.equal(s.json.totals.cost_share_pct, 83.33);
    assert.equal(s.json.by_kind.support_time, 30000);
    assert.equal(s.json.by_kind.terminal_subsidy, 10000);
  });

  await t.test('C8: a cost needs an amount and a place', async () => {
    assert.equal((await owner.call('/api/costs', { body: { kind: 'support_time', amount_usd: '10.00' } })).status, 400);
    assert.equal((await owner.call('/api/costs', { body: { location_id: east.id, kind: 'bribes', amount_usd: '10.00' } })).status, 400);
    assert.equal((await owner.call('/api/costs', { body: { location_id: east.id, kind: 'freight', amount_usd: 'lots' } })).status, 400);
  });

  await t.test('C8: exits record why merchants left', async () => {
    const exit = await owner.call('/api/costs/exits', {
      body: { processing_account_id: beta2, reason: 'closed location', outcome: 'lost', at: '2026-11-30', notes: 'Second site shut' },
    });
    assert.equal(exit.status, 201);
    const list = await owner.call('/api/costs/exits');
    assert.equal(list.json.total, 1);
    assert.equal(list.json.by_reason['closed location'], 1);
    assert.equal(list.json.by_outcome.lost, 1);
    assert.equal(list.json.exits[0].mid, '002');
  });

  await t.test('C8 is staff-only', async () => {
    assert.equal((await isoA.call('/api/costs/summary?month=2026-11')).status, 403);
    assert.equal((await isoA.call('/api/costs/exits')).status, 403);
  });

  await app.close();
  await closePool();
});
