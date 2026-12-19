import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { freshDb, seedDemo, startApp, client, closePool, dbQuery } from './helpers.js';

const csv = (name) => fs.readFileSync(`seeds/${name}`, 'utf8');

const TRACKER = [
  'business,legal_owner,contact_name,contact_email,location,processor,mid,partner,split_pct,status,opened_on',
  'Harborview Coffee LLC,Harborview Holdings LLC,Nadia Reyes,nadia@harborview.test,Main Street,PayArc,0042,A,35,active,2026-03-01',
  'Harborview Coffee LLC,Harborview Holdings LLC,Nadia Reyes,nadia@harborview.test,Airport,PayArc,0043,A,35,active,2026-05-04',
  'Riverside Hospitality Group LLC,Riverside Holdings LLC,Dana Whitfield,dana@riverside.test,East,Alpha,001,A,40,active,2026-01-02',
  'Bad Row Co,,,,Main,PayArc,12X,,,active,',
  'Unknown Partner Co,,,,Main,PayArc,0055,Z,10,active,2026-02-01',
].join('\n');

test('B2: processor mapping and a tracker migration with rollback', async (t) => {
  await freshDb();
  await seedDemo({ accountsCsv: false });
  const app = await startApp();
  const owner = client(app.baseUrl);
  const editor = client(app.baseUrl);
  await owner.login('owner@merchantbloom.test');
  await editor.login('editor@merchantbloom.test');

  await owner.call('/api/imports', { body: { kind: 'accounts', filename: '00_accounts.csv', csv: csv('00_accounts.csv') } });

  await t.test('each processor is its own row with its own access record', async () => {
    const r = await owner.call('/api/processors');
    assert.equal(r.json.sources.length, 3);
    const names = r.json.sources.map((s) => s.processor).sort();
    assert.deepEqual(names, ['Luqra', 'PayArc', 'WOW/Netevia']);
    for (const s of r.json.sources) {
      assert.equal(s.entitlement_status, 'unconfirmed');
      assert.equal(s.capabilities.length, 6, 'six data types tracked per processor');
      assert.ok(s.capabilities.every((c) => c.available === 'unknown'));
    }

    const payarc = r.json.sources.find((s) => s.processor === 'PayArc');
    const patched = await owner.call(`/api/processors/${payarc.id}`, {
      method: 'PATCH',
      body: { access_method: 'file', entitlement_status: 'confirmed', latency_note: 'Monthly file, T+3', history_note: '24 months' },
    });
    assert.equal(patched.status, 200);
    assert.ok(patched.json.source.verified_at, 'confirming entitlement records who and when');

    const caps = await owner.call(`/api/processors/${payarc.id}/capabilities`, {
      method: 'PUT',
      body: {
        capabilities: [
          { data_type: 'residual', available: 'yes', method: 'file', latency_note: 'T+3' },
          { data_type: 'chargebacks', available: 'no', method: 'manual', notes: 'Not in the file' },
        ],
      },
    });
    assert.equal(caps.status, 200);
    const residual = caps.json.capabilities.find((c) => c.data_type === 'residual');
    assert.equal(residual.available, 'yes');

    const denied = await editor.call(`/api/processors/${payarc.id}`, { method: 'PATCH', body: { notes: 'x' } });
    assert.equal(denied.status, 403, 'only the owner changes access records');
  });

  await t.test('a tracker copy is staged without touching the book', async () => {
    const staged = await owner.call('/api/migrations', {
      body: { processor: 'PayArc', filename: 'tracker.csv', csv: TRACKER },
    });
    assert.equal(staged.status, 201);
    assert.equal(staged.json.totals.rows, 5);
    assert.equal(staged.json.totals.new, 2, 'two MIDs are new');
    assert.equal(staged.json.totals.matched, 1, 'Alpha 001 already exists');
    assert.equal(staged.json.totals.unmatched, 2, 'a bad MID and an unknown partner code');
    ctxRun = staged.json.run.id;

    const accounts = await owner.call('/api/accounts');
    assert.equal(accounts.json.count, 5, 'staging creates no accounts');

    const again = await owner.call('/api/migrations', { body: { processor: 'PayArc', filename: 'tracker.csv', csv: TRACKER } });
    assert.equal(again.status, 409, 'the same tracker copy cannot be staged twice');
  });

  await t.test('validation and two shadow closes are required before commit', async () => {
    await owner.call('/api/imports', { body: { kind: 'residuals', filename: '01_original.csv', csv: csv('01_original.csv') } });

    const validated = await owner.call(`/api/migrations/${ctxRun}/validate`, { method: 'POST' });
    assert.equal(validated.status, 200);
    assert.equal(validated.json.totals.rows, 5);
    assert.equal(validated.json.totals.unmatched, 2);

    const early = await owner.call(`/api/migrations/${ctxRun}/commit`, { method: 'POST' });
    assert.equal(early.status, 400, 'no commit before the shadow closes');

    const one = await owner.call(`/api/migrations/${ctxRun}/shadow-close`, {
      body: { month: '2026-11', source_total_usd: '250.00', note: 'tracker November' },
    });
    assert.equal(one.status, 201);
    assert.equal(Number(one.json.shadow_close.delta_cents), 0, 'tracker and system agree on November');
    assert.equal(one.json.closes, 1);

    const two = await owner.call(`/api/migrations/${ctxRun}/shadow-close`, {
      body: { month: '2026-11', source_total_usd: '245.00', note: 'second pass with the corrected tracker' },
    });
    assert.equal(two.status, 201);
    assert.equal(Number(two.json.shadow_close.delta_cents), 500, 'the difference is recorded, not hidden');
    assert.equal(two.json.closes, 2);

    const denied = await editor.call(`/api/migrations/${ctxRun}/commit`, { method: 'POST' });
    assert.equal(denied.status, 403, 'only the owner replaces the tracker');
  });

  await t.test('commit creates only the clean rows, with leading zeros intact', async () => {
    const committed = await owner.call(`/api/migrations/${ctxRun}/commit`, { method: 'POST' });
    assert.equal(committed.status, 200);
    assert.equal(committed.json.created, 2);

    const accounts = await owner.call('/api/accounts');
    assert.equal(accounts.json.count, 7);
    const harbor = accounts.json.accounts.filter((a) => a.processor === 'PayArc');
    assert.equal(harbor.length, 2);
    assert.deepEqual(harbor.map((a) => a.mid).sort(), ['0042', '0043'], 'MIDs keep their leading zeros');
    assert.ok(harbor.every((a) => a.partner_code === 'A' && Number(a.split_pct) === 35));

    const bad = await dbQuery(`select count(*)::int as n from processing_accounts where mid in ('12X','0055')`);
    assert.equal(bad.rows[0].n, 0, 'unmatched rows are not created');
  });

  await t.test('rollback removes what the run created and nothing else', async () => {
    const rolled = await owner.call(`/api/migrations/${ctxRun}/rollback`, { method: 'POST' });
    assert.equal(rolled.status, 200);
    assert.equal(rolled.json.removed, 2);

    const accounts = await owner.call('/api/accounts');
    assert.equal(accounts.json.count, 5, 'the original book is untouched');
    const run = await owner.call(`/api/migrations/${ctxRun}`);
    assert.equal(run.json.run.status, 'rolled_back');
    assert.equal(run.json.shadow_closes.length, 2);
  });

  await app.close();
  await closePool();
});

let ctxRun = null;
