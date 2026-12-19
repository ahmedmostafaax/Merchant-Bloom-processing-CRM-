import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { freshDb, seedDemo, startApp, client, closePool } from './helpers.js';

const csv = (name) => fs.readFileSync(`seeds/${name}`, 'utf8');

test('A6: a pay order uses the terms that were in force for that month', async (t) => {
  await freshDb();
  await seedDemo({ accountsCsv: false });
  const app = await startApp();
  const owner = client(app.baseUrl);
  await owner.login('owner@merchantbloom.test');

  await owner.call('/api/imports', { body: { kind: 'accounts', filename: '00_accounts.csv', csv: csv('00_accounts.csv') } });
  await owner.call('/api/imports', { body: { kind: 'residuals', filename: '01_original.csv', csv: csv('01_original.csv') } });

  await t.test('November uses the 40% term', async () => {
    const built = await owner.call('/api/pay-orders', { body: { month: '2026-11' } });
    assert.equal(built.status, 201);
    const v = await owner.call(`/api/pay-orders/${built.json.version.id}`);
    const alpha = v.json.lines.filter((l) => l.processor === 'Alpha');
    const partnerTotal = alpha.reduce((a, l) => a + Number(l.partner_cents), 0);
    assert.equal(partnerTotal, 10000);
    const terms = v.json.terms.filter((x) => x.seq === 1);
    assert.equal(Number(terms.find((x) => x.partner_name.startsWith('Atlas')).pct), 40);
  });

  await t.test('a later reassignment does not rewrite an earlier month', async () => {
    const accounts = await owner.call('/api/accounts');
    const alpha = accounts.json.accounts.find((a) => a.processor === 'Alpha');
    const partners = await owner.call('/api/partners');
    const pB = partners.json.partners.find((p) => p.code === 'B');
    const change = await owner.call(`/api/accounts/${alpha.id}/assignments`, {
      body: { partner_id: pB.id, split_pct: 25, effective_from: '2026-12-20' },
    });
    assert.equal(change.status, 201);

    const rebuilt = await owner.call('/api/pay-orders', { body: { month: '2026-11' } });
    assert.equal(rebuilt.status, 201);
    const v = await owner.call(`/api/pay-orders/${rebuilt.json.version.id}`);
    const alphaLines = v.json.lines.filter((l) => l.processor === 'Alpha');
    const atlasShare = alphaLines.reduce((a, l) => a + Number(l.partner_cents), 0);
    assert.equal(atlasShare, 10000, 'November still pays the partner who was in force in November');
    assert.equal(v.json.version, 2, 'a rebuild creates a new version, it does not edit v1');
  });

  await t.test('a month with no posted lines cannot be published', async () => {
    const r = await owner.call('/api/pay-orders', { body: { month: '2026-12' } });
    assert.equal(r.status, 400);
  });

  await app.close();
  await closePool();
});
