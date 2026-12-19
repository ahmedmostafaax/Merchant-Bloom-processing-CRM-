import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { freshDb, seedDemo, startApp, client, closePool, dbQuery } from './helpers.js';

const csv = (name) => fs.readFileSync(`seeds/${name}`, 'utf8');

test('C3/C4/C9: feed incidents, owner actions and drafts', async (t) => {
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

  const business = (await dbQuery('select id from businesses limit 1')).rows[0].id;
  async function makeAccounts(processor, count, months, start = 1) {
    for (let i = 0; i < count; i += 1) {
      const mid = String(100 + start + i);
      const acct = await dbQuery(
        `insert into processing_accounts (business_id, processor, mid, status) values ($1,$2,$3,'active') returning id`,
        [business, processor, mid],
      );
      for (const month of months) {
        await dbQuery(
          `insert into residual_lines (processing_account_id, processor, mid, month, source_line_id, net_cents)
           values ($1,$2,$3,$4,$5,1000)`,
          [acct.rows[0].id, processor, mid, month, `${processor}-${mid}-${month}`],
        );
      }
    }
  }
  // Twenty merchants go quiet on one feed while the feed itself keeps producing.
  await makeAccounts('Gamma', 20, ['2026-10']);
  await makeAccounts('Gamma', 3, ['2026-10', '2026-11'], 21);
  // A small feed with one quiet merchant is attrition, not an incident.
  await makeAccounts('Delta', 1, ['2026-10'], 1);
  await makeAccounts('Delta', 1, ['2026-10', '2026-11'], 2);

  await t.test('C3: twenty quiet merchants on one live feed is one incident, not twenty alerts', async () => {
    const r = await owner.call('/api/audits/feed-check', { body: { processor: 'Gamma', month: '2026-11' } });
    assert.equal(r.status, 201);
    assert.equal(r.json.classification, 'incident');
    assert.equal(r.json.quiet_accounts.length, 20);
    assert.equal(r.json.individual_alerts, 0, 'no per-merchant churn alerts are raised for an incident month');
    assert.equal(r.json.incident.account_count, 20);
    assert.equal(r.json.incident.status, 'open');

    const list = await owner.call('/api/audits/feed-incidents');
    assert.equal(list.json.incidents.length, 1);
    assert.equal(list.json.incidents[0].accounts.length, 20);
    assert.equal(list.json.summary.open, 1);
    assert.equal(list.json.summary.accounts_affected, 20);
  });

  await t.test('C3: a silent feed is a data problem, not an incident', async () => {
    const r = await owner.call('/api/audits/feed-check', { body: { processor: 'Gamma', month: '2026-12' } });
    assert.equal(r.status, 200);
    assert.equal(r.json.classification, 'feed_silent');
    assert.equal(r.json.incident, null);
    assert.match(r.json.message, /data problem/i);
    const list = await owner.call('/api/audits/feed-incidents');
    assert.equal(list.json.incidents.length, 1, 'no incident was opened for the silent month');
  });

  await t.test('C3: one quiet merchant below the threshold stays individual churn', async () => {
    const r = await owner.call('/api/audits/feed-check', { body: { processor: 'Delta', month: '2026-11' } });
    assert.equal(r.status, 200);
    assert.equal(r.json.classification, 'attrition');
    assert.equal(r.json.individual_alerts, 1);
    assert.equal(r.json.incident, null);
  });

  await t.test('C3: resolving the incident closes it', async () => {
    const list = await owner.call('/api/audits/feed-incidents');
    const incident = list.json.incidents[0];
    const done = await owner.call(`/api/audits/feed-incidents/${incident.id}/resolve`, { body: { note: 'Feed backfilled by the processor' } });
    assert.equal(done.status, 200);
    assert.equal(done.json.incident.status, 'resolved');
    const after = await owner.call('/api/audits/feed-incidents');
    assert.equal(after.json.summary.open, 0);
  });

  await t.test('C3/C9 are staff-only', async () => {
    assert.equal((await isoA.call('/api/audits/feed-incidents')).status, 403);
    assert.equal((await isoA.call('/api/audits/owner-actions')).status, 403);
    assert.equal((await isoA.call('/api/audits/reply-drafts')).status, 403);
  });

  await t.test('C9: the morning list is built from live state and a dismissal does not fix anything', async () => {
    const caseRow = await owner.call('/api/support/route', {
      body: { subject: 'Terminal will not connect', body: 'Card reader offline since Friday', from_email: 'dana@riverside.test' },
    });
    assert.equal(caseRow.status, 201);
    await dbQuery(`update support_cases set response_target_at = now() - interval '3 hours' where id = $1`, [caseRow.json.case.id]);
    await dbQuery(
      `insert into exceptions (type, status, processor, mid, month, amount_cents) values ('UNKNOWN_ACCOUNT','open','Gamma','999','2026-11',5000)`,
    );
    await dbQuery(
      `insert into deposits (processor, month, reference, amount_cents, status) values ('Alpha','2026-11','SYN-1',10000,'unapplied')`,
    );

    const first = await owner.call('/api/audits/owner-actions');
    assert.equal(first.status, 200);
    const keys = first.json.actions.map((a) => a.key);
    assert.ok(keys.includes('exceptions.unresolved'));
    assert.ok(keys.includes('deposits.unapplied'));
    assert.ok(keys.includes('support.overdue'));
    const exceptions = first.json.actions.find((a) => a.key === 'exceptions.unresolved');
    assert.ok(Number(exceptions.amount_cents) >= 5000, 'the open exception amount is on the action');
    assert.equal(first.json.actions[0].severity, 'high', 'high items sort first');

    const dismissed = await owner.call('/api/audits/owner-actions/dismiss', { body: { action_key: 'deposits.unapplied', note: 'Bank file arrives Monday' } });
    assert.equal(dismissed.status, 201);
    const second = await owner.call('/api/audits/owner-actions');
    assert.ok(!second.json.actions.map((a) => a.key).includes('deposits.unapplied'));
    assert.equal(second.json.dismissed.length, 1);
    const deposit = await dbQuery(`select status from deposits where reference = 'SYN-1'`);
    assert.equal(deposit.rows[0].status, 'unapplied', 'dismissing the reminder leaves the deposit unapplied');

    const all = await owner.call('/api/audits/owner-actions?include_dismissed=1');
    assert.ok(all.json.actions.map((a) => a.key).includes('deposits.unapplied'));

    const restored = await owner.call('/api/audits/owner-actions/restore', { body: { action_key: 'deposits.unapplied' } });
    assert.equal(restored.status, 200);
    const third = await owner.call('/api/audits/owner-actions');
    assert.ok(third.json.actions.map((a) => a.key).includes('deposits.unapplied'));
  });

  await t.test('C4: a draft is composed from the case and approved, never sent', async () => {
    const cases = await owner.call('/api/support/cases');
    const openCase = cases.json.cases.find((c) => c.subject === 'Terminal will not connect');
    assert.ok(openCase);

    const draft = await editor.call('/api/audits/reply-drafts', { body: { support_case_id: openCase.id, kind: 'support_reply' } });
    assert.equal(draft.status, 201);
    assert.equal(draft.json.draft.status, 'draft');
    assert.match(draft.json.draft.body, /Terminal will not connect/);
    assert.equal(draft.json.outbound_enabled, false);

    const approved = await editor.call(`/api/audits/reply-drafts/${draft.json.draft.id}/approve`, { method: 'POST' });
    assert.equal(approved.status, 200);
    assert.equal(approved.json.draft.status, 'approved');
    assert.equal(approved.json.outbound_enabled, false);

    const noSend = await editor.call(`/api/audits/reply-drafts/${draft.json.draft.id}/send`, { method: 'POST' });
    assert.equal(noSend.status, 404, 'there is no send path in this app');

    const statement = await editor.call('/api/audits/reply-drafts', { body: { support_case_id: openCase.id, kind: 'statement_request' } });
    assert.equal(statement.status, 201);
    assert.match(statement.json.draft.body, /statement/i);

    const listed = await editor.call('/api/audits/reply-drafts');
    assert.equal(listed.json.outbound_enabled, false);
    assert.equal(listed.json.drafts.length, 2);
  });

  await app.close();
  await closePool();
});
