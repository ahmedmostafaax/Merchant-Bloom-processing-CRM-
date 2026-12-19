import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { freshDb, seedDemo, startApp, client, closePool, dbQuery } from './helpers.js';

const csv = (name) => fs.readFileSync(`seeds/${name}`, 'utf8');

test('C6: merchant and partner portals', async (t) => {
  await freshDb();
  await seedDemo({ accountsCsv: false });
  const app = await startApp();
  t.after(async () => { try { await app.close(); } catch { /* already closed */ } try { await closePool(); } catch { /* already closed */ } });
  const owner = client(app.baseUrl);
  const anon = client(app.baseUrl);
  await owner.login('owner@merchantbloom.test');
  await owner.call('/api/imports', { body: { kind: 'accounts', filename: '00_accounts.csv', csv: csv('00_accounts.csv') } });
  await owner.call('/api/imports', { body: { kind: 'residuals', filename: '01_original.csv', csv: csv('01_original.csv') } });

  const business = (await dbQuery('select id, legal_name from businesses limit 1')).rows[0];
  // A second merchant, so the portal can be shown to be scoped to one business.
  const other = (await dbQuery(`insert into businesses (legal_name, dba_name, status) values ('Other Meridian LLC','Other Meridian','active') returning id`)).rows[0];
  const otherAccount = (await dbQuery(
    `insert into processing_accounts (business_id, processor, mid, status) values ($1,'Alpha','777','active') returning id`, [other.id],
  )).rows[0];
  await dbQuery(
    `insert into residual_lines (processing_account_id, processor, mid, month, source_line_id, net_cents)
     values ($1,'Alpha','777','2026-11','OTHER-1',999900)`, [otherAccount.id],
  );

  const partners = (await owner.call('/api/partners')).json.partners;
  const pA = partners.find((p) => p.code === 'A');
  let merchantToken;
  let partnerToken;
  let merchantLinkId;

  await t.test('C6: the merchant link shows that merchant only', async () => {
    const created = await owner.call('/api/portals', { body: { kind: 'merchant', business_id: business.id, scopes: ['statements', 'documents'], expires_in_days: 7 } });
    assert.equal(created.status, 201);
    merchantToken = created.json.link.token;
    merchantLinkId = created.json.link.id;
    assert.match(created.json.url_path, /^\/portal\//);

    const opened = await anon.call(`/api/portal/${merchantToken}`);
    assert.equal(opened.status, 200);
    assert.equal(opened.json.kind, 'merchant');
    assert.equal(opened.json.business.name, 'Riverside Group');

    const statements = await anon.call(`/api/portal/${merchantToken}/statements`);
    assert.equal(statements.status, 200);
    const total = statements.json.months.reduce((s, m) => s + m.net_cents, 0);
    assert.equal(total, 25000, 'only the 250.00 booked to this business');
    assert.ok(!JSON.stringify(statements.json).includes('999900'), 'the other merchant is not visible');
    assert.ok(!JSON.stringify(statements.json).includes('split_pct'), 'no partner splits on a merchant link');
    assert.ok(!JSON.stringify(statements.json).includes('Atlas'), 'no partner names on a merchant link');

    const docs = await anon.call(`/api/portal/${merchantToken}/documents`);
    assert.equal(docs.status, 200);
    assert.ok(docs.json.documents.length >= 1);
    assert.ok(!JSON.stringify(docs.json).includes('storage_key'), 'no storage keys are exposed');
  });

  await t.test('C6: a revoked or expired link stops working', async () => {
    const revoked = await owner.call(`/api/portals/${merchantLinkId}/revoke`, { method: 'POST' });
    assert.equal(revoked.status, 200);
    const blocked = await anon.call(`/api/portal/${merchantToken}`);
    assert.equal(blocked.status, 410);

    const fresh = await owner.call('/api/portals', { body: { kind: 'merchant', business_id: business.id, expires_in_days: 2 } });
    await dbQuery(`update portal_links set expires_at = now() - interval '1 hour' where id = $1`, [fresh.json.link.id]);
    const expired = await anon.call(`/api/portal/${fresh.json.link.token}`);
    assert.equal(expired.status, 410);
    assert.match(expired.json.error, /expired/i);
    const unknown = await anon.call('/api/portal/not-a-real-token');
    assert.equal(unknown.status, 404);
  });

  await t.test('C6: the partner link submits a lead and reads nothing else', async () => {
    const created = await owner.call('/api/portals', { body: { kind: 'partner_lead', partner_id: pA.id, expires_in_days: 30 } });
    assert.equal(created.status, 201);
    partnerToken = created.json.link.token;

    const opened = await anon.call(`/api/portal/${partnerToken}`);
    assert.equal(opened.json.kind, 'partner_lead');
    assert.equal(opened.json.partner.name, 'Atlas ISO Partners');
    assert.equal((await anon.call(`/api/portal/${partnerToken}/statements`)).status, 403);
    assert.equal((await anon.call(`/api/portal/${partnerToken}/documents`)).status, 403);

    const lead = await anon.call(`/api/portal/${partnerToken}/leads`, {
      body: { business_name: 'Copper Kettle Diner', contact_name: 'Rae Lin', email: 'rae@copperkettle.test' },
    });
    assert.equal(lead.status, 201);
    assert.equal(lead.json.lead.business_name, 'Copper Kettle Diner');

    const staff = await owner.call('/api/leads');
    const found = staff.json.leads.find((l) => l.business_name === 'Copper Kettle Diner');
    assert.ok(found, 'the lead reaches the pipeline');
    assert.equal(found.source, 'Partner portal');
    const stored = await dbQuery('select partner_id, owner_user_id from leads where business_name = $1', ['Copper Kettle Diner']);
    assert.equal(stored.rows[0].partner_id, pA.id, 'the lead is credited to the partner behind the link');

    const missing = await anon.call(`/api/portal/${partnerToken}/leads`, { body: { contact_name: 'No name' } });
    assert.equal(missing.status, 400);
  });

  await t.test('C6: every portal visit is logged for staff', async () => {
    const links = await owner.call('/api/portals');
    assert.equal(links.status, 200);
    assert.ok(links.json.links.length >= 3);
    const merchant = links.json.links.find((l) => l.id === merchantLinkId);
    assert.equal(merchant.state, 'revoked');
    const partner = links.json.links.find((l) => l.token === partnerToken);
    assert.ok(partner.events >= 2, 'opening the link and submitting a lead are both recorded');
    const events = await dbQuery('select action from portal_events order by at');
    const actions = events.rows.map((e) => e.action);
    assert.ok(actions.includes('statements_viewed'));
    assert.ok(actions.includes('lead_submitted'));
    assert.ok(actions.includes('revoked'));
  });

  await app.close();
  await closePool();
});
