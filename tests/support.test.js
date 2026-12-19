import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { freshDb, seedDemo, startApp, client, closePool, dbQuery } from './helpers.js';

const csv = (name) => fs.readFileSync(`seeds/${name}`, 'utf8');

test('B3: support routing, disputes and equipment', async (t) => {
  await freshDb();
  await seedDemo({ accountsCsv: false });
  const app = await startApp();
  const owner = client(app.baseUrl);
  const isoA = client(app.baseUrl);
  await owner.login('owner@merchantbloom.test');
  await isoA.login('iso.a@merchantbloom.test');
  await owner.call('/api/imports', { body: { kind: 'accounts', filename: '00_accounts.csv', csv: csv('00_accounts.csv') } });

  const ctx = {};

  await t.test('one clear MID routes the message', async () => {
    const r = await owner.call('/api/support/route', {
      body: { subject: 'Terminal offline at East', body: 'Alpha MID 001 stopped settling this morning', from_email: 'unknown@example.test' },
    });
    assert.equal(r.status, 201);
    assert.equal(r.json.routing.route_status, 'routed');
    assert.match(r.json.routing.reason, /names Alpha/, 'the processor name settles an ambiguous MID');
    assert.equal(r.json.case.route_status, 'routed');
    assert.ok(r.json.case.processing_account_id, 'routed to an account');
    assert.equal(r.json.case.priority, 'urgent', '"offline" is treated as urgent');
    assert.ok(r.json.case.response_target_at);
    ctx.caseId = r.json.case.id;
  });

  await t.test('a bare MID that exists at two processors goes to review', async () => {
    const r = await owner.call('/api/support/route', {
      body: { subject: 'Settlement short', body: 'MID 001 looks short this month', from_email: 'nobody@example.test' },
    });
    assert.equal(r.json.routing.route_status, 'needs_review');
    assert.equal(r.json.routing.candidates.length, 2, 'Alpha 001 and Beta 001 both match');
    assert.equal(r.json.case.processing_account_id, null, 'nothing is attached automatically');
  });

  await t.test('two MIDs in one message go to review, not to a guess', async () => {
    const r = await owner.call('/api/support/route', {
      body: { subject: 'Batch question', body: 'Both 001 and 003 look short', from_email: 'nobody@example.test' },
    });
    assert.equal(r.json.routing.route_status, 'needs_review');
    assert.ok(r.json.routing.candidates.length >= 2);
    assert.equal(r.json.case.processing_account_id, null, 'nothing is attached automatically');
  });

  await t.test('a known sender routes by contact even without a MID', async () => {
    const r = await owner.call('/api/support/route', {
      body: { subject: 'Statement question', body: 'Where can I see November?', from_email: 'dana@riverside.test' },
    });
    assert.equal(r.json.routing.route_status, 'routed');
    assert.ok(r.json.case.business_id);
    assert.ok(r.json.case.contact_id);
  });

  await t.test('an unknown sender with no MID is held for review', async () => {
    const r = await owner.call('/api/support/route', {
      body: { subject: 'Hello', body: 'Who do I speak to about pricing?', from_email: 'stranger@example.test' },
    });
    assert.equal(r.json.routing.route_status, 'needs_review');
    assert.equal(r.json.routing.candidates.length, 0);
  });

  await t.test('the case has a checklist, a response target and an escalation', async () => {
    const detail = await owner.call(`/api/support/cases/${ctx.caseId}`);
    assert.equal(detail.json.case.checklist.length, 4);
    assert.ok(detail.json.case.response_target_at);

    const checked = await owner.call(`/api/support/cases/${ctx.caseId}/check`, { body: { index: 0, done: true } });
    assert.equal(checked.status, 200);
    assert.equal(checked.json.case.checklist[0].done, true);
    assert.equal(checked.json.case.checklist[0].done_by, 'owner@merchantbloom.test');

    const responded = await owner.call(`/api/support/cases/${ctx.caseId}/respond`, { body: { note: 'Called the merchant; terminal is rebooting' } });
    assert.ok(responded.json.case.first_response_at);
    assert.equal(responded.json.case.status, 'waiting');

    const escalated = await owner.call(`/api/support/cases/${ctx.caseId}/escalate`, { body: { note: 'No answer after two hours' } });
    assert.equal(escalated.json.case.escalation_level, 1);
    assert.equal(escalated.json.case.priority, 'urgent');

    const resolved = await owner.call(`/api/support/cases/${ctx.caseId}/resolve`, { body: { note: 'Terminal swapped, settling again' } });
    assert.equal(resolved.json.case.status, 'resolved');

    const events = await dbQuery('select kind from support_case_events where case_id = $1 order by at', [ctx.caseId]);
    const kinds = events.rows.map((e) => e.kind);
    for (const k of ['routed', 'checklist', 'response', 'escalated', 'resolved']) assert.ok(kinds.includes(k), `history has ${k}`);

    const denied = await isoA.call('/api/support/cases');
    assert.equal(denied.status, 403, 'partners do not see the support desk');
  });

  await t.test('a dispute keeps its deadline, receipt and outcome', async () => {
    const accounts = await owner.call('/api/accounts');
    const alpha = accounts.json.accounts.find((a) => a.processor === 'Alpha');
    const created = await owner.call('/api/support/disputes', {
      body: {
        case_number: 'CB-9001', processing_account_id: alpha.id, amount_usd: '125.50', reason_code: '13.1',
        received_at: '2026-12-01T15:00:00Z', evidence_due_at: '2026-12-08T15:00:00Z', source_timezone: 'America/New_York',
      },
    });
    assert.equal(created.status, 201);
    assert.equal(Number(created.json.dispute.amount_cents), 12550);
    assert.equal(created.json.dispute.source_timezone, 'America/New_York');

    const bad = await owner.call('/api/support/disputes', {
      body: { case_number: 'CB-9002', amount_usd: '10.00', received_at: '2026-12-05T00:00:00Z', evidence_due_at: '2026-12-01T00:00:00Z' },
    });
    assert.equal(bad.status, 400, 'a deadline before receipt is refused');

    const submitted = await owner.call(`/api/support/disputes/${created.json.dispute.id}/submit`, { body: { submission_receipt: 'RCPT-77120' } });
    assert.ok(submitted.json.dispute.submitted_at);
    assert.equal(submitted.json.dispute.submission_receipt, 'RCPT-77120');

    const outcome = await owner.call(`/api/support/disputes/${created.json.dispute.id}/outcome`, { body: { outcome: 'won' } });
    assert.equal(outcome.json.dispute.outcome, 'won');
    assert.ok(outcome.json.dispute.outcome_at);
  });

  await t.test('equipment tracks delivery, return and replacement cost', async () => {
    const accounts = await owner.call('/api/accounts');
    const beta = accounts.json.accounts.find((a) => a.processor === 'Beta' && a.mid === '001');
    const created = await owner.call('/api/support/equipment', {
      body: { serial: 'TERM-SYN-9001', model: 'Ingenico Move 5000', processing_account_id: beta.id, contract_exit_on: '2027-06-30' },
    });
    assert.equal(created.status, 201);
    const id = created.json.terminal.id;

    const delivered = await owner.call(`/api/support/equipment/${id}/events`, { body: { kind: 'delivered', at: '2026-12-10', note: 'Courier' } });
    assert.equal(delivered.json.terminal.delivered_on, '2026-12-10');

    const returned = await owner.call(`/api/support/equipment/${id}/events`, {
      body: { kind: 'returned', at: '2026-12-15', cost_cents: 4500, note: 'Returned damaged, replacement charged' },
    });
    assert.equal(returned.json.terminal.returned_on, '2026-12-15');
    assert.equal(Number(returned.json.terminal.replacement_cost_cents), 4500);

    const list = await owner.call('/api/support/equipment');
    const row = list.json.equipment.find((e) => e.serial === 'TERM-SYN-9001');
    assert.equal(row.contract_exit_on, '2027-06-30');
    assert.equal(row.business_name, 'Riverside Hospitality Group LLC');
  });

  await app.close();
  await closePool();
});
