import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { freshDb, seedDemo, startApp, client, closePool, dbQuery } from './helpers.js';

const csv = (name) => fs.readFileSync(`seeds/${name}`, 'utf8');

test('C7/C10: change simulation and continuity plans', async (t) => {
  await freshDb();
  await seedDemo({ accountsCsv: false });
  const app = await startApp();
  t.after(async () => { try { await app.close(); } catch { /* already closed */ } try { await closePool(); } catch { /* already closed */ } });
  const owner = client(app.baseUrl);
  const editor = client(app.baseUrl);
  const isoA = client(app.baseUrl);
  await owner.login('owner@merchantbloom.test');
  await editor.login('editor@merchantbloom.test');
  await isoA.login('iso.a@merchantbloom.test');

  await owner.call('/api/imports', { body: { kind: 'accounts', filename: '00_accounts.csv', csv: csv('00_accounts.csv') } });
  await owner.call('/api/imports', { body: { kind: 'residuals', filename: '01_original.csv', csv: csv('01_original.csv') } });
  await owner.call('/api/imports', { body: { kind: 'residuals', filename: '04_beta.csv', csv: csv('04_beta.csv') } });
  const partners = (await owner.call('/api/partners')).json.partners;
  const pA = partners.find((p) => p.code === 'A');

  await t.test('C7: 40% to 45% on 480.00 of November residual is worth 24.00', async () => {
    const r = await owner.call('/api/planning/simulations', { body: { kind: 'schedule_a', title: 'Raise the house share', params: { from_pct: 40, to_pct: 45 } } });
    assert.equal(r.status, 201);
    const result = r.json.simulation.result;
    const nov = result.months.find((m) => m.month === '2026-11');
    assert.equal(nov.base_cents, 48000, '250.00 Alpha plus 230.00 Beta is 480.00 booked');
    assert.equal(nov.current_cents, 19200);
    assert.equal(nov.simulated_cents, 21600);
    assert.equal(nov.delta_cents, 2400);
    assert.equal(result.totals.delta_cents, 2400);
  });

  await t.test('C7: a partner split simulation only uses that partner book', async () => {
    const r = await owner.call('/api/planning/simulations', {
      body: { kind: 'partner_split', params: { partner_id: pA.id, from_pct: 40, to_pct: 35 } },
    });
    assert.equal(r.status, 201);
    const nov = r.json.simulation.result.months.find((m) => m.month === '2026-11');
    assert.equal(nov.base_cents, 25000, 'only Alpha sits with partner A');
    assert.equal(nov.delta_cents, -1250);
  });

  await t.test('C7: accepting records the decision and leaves history alone', async () => {
    const sims = (await owner.call('/api/planning/simulations')).json.simulations;
    const target = sims.find((s) => s.kind === 'schedule_a');
    const before = (await dbQuery('select coalesce(sum(net_cents),0)::bigint as n from residual_lines')).rows[0].n;
    const linesBefore = (await dbQuery('select count(*)::int as n from residual_lines')).rows[0].n;

    const editorTries = await editor.call(`/api/planning/simulations/${target.id}/decide`, { body: { decision: 'accept', effective_from: '2027-01-01' } });
    assert.equal(editorTries.status, 403);
    const noDate = await owner.call(`/api/planning/simulations/${target.id}/decide`, { body: { decision: 'accept' } });
    assert.equal(noDate.status, 400);

    const accepted = await owner.call(`/api/planning/simulations/${target.id}/decide`, { body: { decision: 'accept', effective_from: '2027-01-01' } });
    assert.equal(accepted.status, 200);
    assert.equal(accepted.json.simulation.status, 'accepted');
    assert.equal(accepted.json.book_changed, false);
    const after = (await dbQuery('select coalesce(sum(net_cents),0)::bigint as n from residual_lines')).rows[0].n;
    const linesAfter = (await dbQuery('select count(*)::int as n from residual_lines')).rows[0].n;
    assert.equal(after, before, 'residual lines are untouched by an accepted simulation');
    assert.equal(linesAfter, linesBefore);

    const again = await owner.call(`/api/planning/simulations/${target.id}/decide`, { body: { decision: 'reject' } });
    assert.equal(again.status, 409, 'a decided simulation cannot be decided twice');
  });

  await t.test('C10: processor coverage shows what has no plan', async () => {
    const r = await owner.call('/api/planning/continuity');
    assert.equal(r.status, 200);
    assert.equal(r.json.summary.processors_without_plan, 3);
    const payarc = r.json.processor_coverage.find((p) => p.processor === 'PayArc');
    assert.equal(payarc.has_plan, false);
  });

  await t.test('C10: a half-written plan is a gap until it has a fallback and steps', async () => {
    const partial = await owner.call('/api/planning/continuity', {
      body: { scope: 'processor', key: 'PayArc', standby_contact: 'Relationship manager, PayArc' },
    });
    assert.equal(partial.status, 201);
    assert.equal(partial.json.plan.ready, false);
    assert.ok(partial.json.plan.gaps.includes('no manual fallback written down'));
    assert.ok(partial.json.plan.gaps.includes('no recovery steps'));

    const full = await owner.call('/api/planning/continuity', {
      body: {
        scope: 'processor', key: 'PayArc', standby_contact: 'Relationship manager, PayArc',
        manual_fallback: 'Import the processor portal CSV by hand and post residuals in the batch file',
        recovery_steps: ['Export the portal CSV', 'Import as a residual batch', 'Reconcile against last month'],
      },
    });
    assert.equal(full.status, 201);
    assert.equal(full.json.plan.ready, true);
    assert.deepEqual(full.json.plan.gaps, []);

    const rehearsed = await owner.call(`/api/planning/continuity/${full.json.plan.id}/rehearse`, {
      body: { outcome: 'passed', notes: 'Manual import took 40 minutes' },
    });
    assert.equal(rehearsed.status, 201);
    const after = await owner.call('/api/planning/continuity');
    const plan = after.json.plans.find((p) => p.key === 'PayArc');
    assert.equal(plan.rehearsal_count, 1);
    assert.ok(plan.last_rehearsal_at);
    assert.equal(after.json.summary.processors_without_plan, 2);
    assert.equal(after.json.summary.ready, 1);
  });

  await t.test('C7/C10 are staff-only', async () => {
    assert.equal((await isoA.call('/api/planning/simulations')).status, 403);
    assert.equal((await isoA.call('/api/planning/continuity')).status, 403);
  });

  await app.close();
  await closePool();
});
