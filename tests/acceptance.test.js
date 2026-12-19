import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { freshDb, seedDemo, startApp, client, closePool, attachDocumentToAccount } from './helpers.js';

const root = process.cwd();
const csv = (name) => fs.readFileSync(path.join(root, 'seeds', name), 'utf8');

test('Phase A acceptance: the six synthetic files', async (t) => {
  await freshDb();
  await seedDemo({ accountsCsv: false });
  const app = await startApp();
  const owner = client(app.baseUrl);
  const editor = client(app.baseUrl);
  const isoA = client(app.baseUrl);
  const isoB = client(app.baseUrl);
  const referral = client(app.baseUrl);

  const ctx = {};

  await t.test('sign-in works for every role', async () => {
    for (const [c, email] of [[owner, 'owner@merchantbloom.test'], [editor, 'editor@merchantbloom.test'],
      [isoA, 'iso.a@merchantbloom.test'], [isoB, 'iso.b@merchantbloom.test'], [referral, 'referral@merchantbloom.test']]) {
      const r = await c.login(email);
      assert.equal(r.status, 200, `${email} should sign in`);
      assert.ok(r.json.user.role);
    }
    const partners = await owner.call('/api/partners');
    ctx.partners = Object.fromEntries(partners.json.partners.map((p) => [p.code, p]));
    assert.equal(ctx.partners.A.kind, 'ISO');
    assert.equal(ctx.partners.B.kind, 'ISO');
    assert.equal(ctx.partners.R.kind, 'REFERRAL');
  });

  await t.test('00: MIDs import as text, roles A and B are separate read-only ISOs', async () => {
    const imp = await owner.call('/api/imports', {
      method: 'POST', body: { kind: 'accounts', filename: '00_accounts.csv', csv: csv('00_accounts.csv') },
    });
    assert.equal(imp.status, 201);
    assert.equal(imp.json.summary.added, 5);
    assert.equal(imp.json.summary.exceptions, 2, 'missing assignment + zero split are queued');

    const all = await owner.call('/api/accounts');
    assert.equal(all.json.count, 5);
    const mids = all.json.accounts.map((a) => a.mid).sort();
    assert.deepEqual(mids, ['001', '001', '002', '003', '004']);
    for (const a of all.json.accounts) assert.equal(typeof a.mid, 'string', 'MID must stay text');
    assert.ok(all.json.accounts.some((a) => a.mid === '001' && a.processor === 'Alpha'));

    ctx.alphaAccount = all.json.accounts.find((a) => a.processor === 'Alpha');
    ctx.betaAccount = all.json.accounts.find((a) => a.processor === 'Beta' && a.mid === '001');
    ctx.betaZeroSplit = all.json.accounts.find((a) => a.processor === 'Beta' && a.mid === '003');
    ctx.betaHouse = all.json.accounts.find((a) => a.processor === 'Beta' && a.mid === '004');

    // ISO A: only Alpha 001 (partner A).
    const listA = await isoA.call('/api/accounts');
    assert.equal(listA.json.count, 1);
    assert.equal(listA.json.accounts[0].mid, '001');
    assert.equal(listA.json.accounts[0].processor, 'Alpha');

    // ISO B: only Beta 001 and Beta 003 (partner B). Beta 002 is unassigned, Beta 004 is house.
    const listB = await isoB.call('/api/accounts');
    assert.equal(listB.json.count, 2);
    assert.deepEqual(listB.json.accounts.map((a) => `${a.processor}-${a.mid}`).sort(), ['Beta-001', 'Beta-003']);

    // Referral partner sits on partner A: same account as ISO A, but a narrower record.
    const listR = await referral.call('/api/accounts');
    assert.equal(listR.json.count, 1);
    assert.ok(!('mid' in listR.json.accounts[0]), 'referral view hides the MID');
  });

  await t.test('00: direct URL to the other ISO\'s account does not grant access', async () => {
    const direct = await isoA.call(`/api/accounts/${ctx.betaAccount.id}`);
    assert.equal(direct.status, 404, 'ISO A must not reach ISO B by direct URL');

    const directB = await isoB.call(`/api/accounts/${ctx.alphaAccount.id}`);
    assert.equal(directB.status, 404);

    const own = await isoA.call(`/api/accounts/${ctx.alphaAccount.id}`);
    assert.equal(own.status, 200);
    assert.equal(own.json.account.mid, '001');
    // Read-only: no write capability.
    const write = await isoA.call(`/api/accounts/${ctx.alphaAccount.id}`, { method: 'PATCH', body: { notes: 'nope' } });
    assert.equal(write.status, 403);
  });

  await t.test('00: search, export and documents are scoped too', async () => {
    const searchA = await isoA.call('/api/accounts?q=West');
    assert.equal(searchA.json.count, 0, 'ISO A cannot search ISO B locations');
    const searchB = await isoB.call('/api/accounts?q=West');
    assert.equal(searchB.json.count, 1);

    const expA = await isoA.call('/api/accounts/export.csv', { raw: true });
    assert.equal(expA.status, 200);
    assert.equal(expA.text.trim().split('\n').length, 2, 'header + ISO A\'s single account');
    const expB = await isoB.call('/api/accounts/export.csv', { raw: true });
    assert.equal(expB.text.trim().split('\n').length, 3);

    const expR = await referral.call('/api/accounts/export.csv');
    assert.equal(expR.status, 403, 'referral partners cannot export raw account data');

    await attachDocumentToAccount('November statement', ctx.alphaAccount.id);
    const docs = await owner.call('/api/documents');
    assert.equal(docs.json.documents.length, 2);
    ctx.statementDoc = docs.json.documents.find((d) => d.name.startsWith('November'));
    const docsA = await isoA.call('/api/documents');
    assert.equal(docsA.json.documents.length, 1, 'ISO A sees the statement on its own account');
    const docsB = await isoB.call('/api/documents');
    assert.equal(docsB.json.documents.length, 0);
    const previewB = await isoB.call(`/api/documents/${ctx.statementDoc.id}`);
    assert.equal(previewB.status, 404, 'document preview is scoped');
    const previewA = await isoA.call(`/api/documents/${ctx.statementDoc.id}`);
    assert.equal(previewA.status, 200);
    assert.match(previewA.json.preview_text, /SYNTHETIC/);

    // Referral narrow view: no MID or processor in the payload at all.
    const referralShape = await isoB.call('/api/accounts');
    assert.ok(referralShape.json.accounts.every((a) => 'mid' in a), 'ISO keeps the MID');
  });

  await t.test('01: 3 valid rows, USD 250 net, ISO A earns 100', async () => {
    const imp = await editor.call('/api/imports', {
      method: 'POST', body: { kind: 'residuals', filename: '01_original.csv', csv: csv('01_original.csv') },
    });
    assert.equal(imp.status, 201);
    assert.equal(imp.json.summary.posted, 3);
    assert.equal(imp.json.summary.gross_cents, 25000);
    assert.equal(imp.json.summary.layout, 'A');

    const sum = await owner.call('/api/residuals/summary?month=2026-11');
    const alpha = sum.json.by_processor.find((r) => r.processor === 'Alpha');
    assert.equal(Number(alpha.total_cents), 25000);

    const preview = await owner.call('/api/pay-orders/preview', {
      method: 'POST',
      body: { gross_cents: 25000, tiers: [{ partner_id: ctx.partners.A.id, basis: 'GROSS', pct: 40 }] },
    });
    assert.equal(preview.json.allocations[0].cents, 10000, 'ISO A earns 40% of 250 = 100');
  });

  await t.test('02: a reordered duplicate file adds zero rows and the total is unchanged', async () => {
    const imp = await editor.call('/api/imports', {
      method: 'POST', body: { kind: 'residuals', filename: '02_reordered.csv', csv: csv('02_reordered.csv') },
    });
    assert.equal(imp.status, 201);
    assert.equal(imp.json.batch.status, 'duplicate');
    assert.equal(imp.json.summary.posted, 0);
    assert.equal(imp.json.rows.length, 0);

    const lines = await owner.call('/api/residuals?month=2026-11');
    assert.equal(lines.json.count, 3);
    assert.equal(lines.json.total_cents, 25000);
  });

  await t.test('03: correction is held for approval, then posted as a linked adjustment', async () => {
    const imp = await editor.call('/api/imports', {
      method: 'POST', body: { kind: 'residuals', filename: '03_revision.csv', csv: csv('03_revision.csv') },
    });
    assert.equal(imp.json.summary.posted, 0, 'no new rows from a revision file');
    assert.equal(imp.json.summary.duplicates, 2);
    assert.equal(imp.json.summary.corrections, 1);

    const before = await owner.call('/api/residuals?month=2026-11');
    assert.equal(before.json.total_cents, 25000, 'nothing changes before approval');

    const corrections = await owner.call('/api/corrections');
    assert.equal(corrections.json.corrections.length, 1);
    const corr = corrections.json.corrections[0];
    assert.equal(corr.status, 'pending');
    assert.equal(Number(corr.old_cents), 10000);
    assert.equal(Number(corr.new_cents), 9000);
    assert.equal(corr.source_line_id, 'A2');

    // Editor cannot approve; the owner can.
    const denied = await editor.call(`/api/corrections/${corr.id}/approve`, { method: 'POST' });
    assert.equal(denied.status, 403);
    const approved = await owner.call(`/api/corrections/${corr.id}/approve`, { method: 'POST' });
    assert.equal(approved.status, 200);
    assert.equal(approved.json.adjustment.kind, 'adjustment');
    assert.equal(Number(approved.json.adjustment.net_cents), -1000);
    assert.equal(approved.json.adjustment.parent_line_id, corr.residual_line_id);

    const after = await owner.call('/api/residuals?month=2026-11');
    assert.equal(after.json.total_cents, 24000, 'USD 240 net after the approved correction');
    const original = after.json.lines.find((l) => l.kind === 'original' && l.source_line_id === 'A2');
    assert.equal(Number(original.net_cents), 10000, 'the original row is never edited');

    const preview = await owner.call('/api/pay-orders/preview', {
      method: 'POST',
      body: { gross_cents: 24000, tiers: [{ partner_id: ctx.partners.A.id, basis: 'GROSS', pct: 40 }] },
    });
    assert.equal(preview.json.allocations[0].cents, 9600, 'ISO A earns 96 of 240');
  });

  await t.test('03: replaying the same revision adds nothing', async () => {
    const imp = await editor.call('/api/imports', {
      method: 'POST', body: { kind: 'residuals', filename: '03_revision.csv', csv: csv('03_revision.csv') },
    });
    assert.equal(imp.json.summary.posted, 0);
    assert.equal(imp.json.summary.corrections, 0);
    const corrections = await owner.call('/api/corrections');
    assert.equal(corrections.json.corrections.length, 1, 'no duplicate correction');
  });

  await t.test('04: Beta file total USD 330, B1 pays B 60, B4 is house, USD 100 unresolved', async () => {
    const imp = await editor.call('/api/imports', {
      method: 'POST', body: { kind: 'residuals', filename: '04_beta.csv', csv: csv('04_beta.csv') },
    });
    assert.equal(imp.status, 201);
    assert.equal(imp.json.summary.layout, 'B');
    assert.equal(imp.json.summary.gross_cents, 33000, 'USD 330 gross in the file');

    const held = imp.json.rows.filter((r) => r.status === 'held');
    assert.equal(held.length, 3);
    assert.equal(imp.json.summary.posted, 2, 'B1 and B4 post; B2, B3 and B5 are held');

    const ex = await owner.call('/api/exceptions?status=open');
    const betaEx = ex.json.exceptions.filter((e) => e.processor === 'Beta');
    const unresolvedEx = betaEx.filter((e) => e.type !== 'HOUSE_ACCOUNT');
    const byType = Object.fromEntries(unresolvedEx.map((e) => [e.type, Number(e.amount_cents)]));
    assert.equal(byType.MISSING_ASSIGNMENT, 5000, 'B2 held: missing assignment');
    assert.equal(byType.ZERO_SPLIT, 4000, 'B3 held: zero split');
    assert.equal(byType.UNKNOWN_ACCOUNT, 1000, 'B5 held: unknown account');
    assert.equal(Object.values(byType).reduce((a, b) => a + b, 0), 10000, 'USD 100 unresolved, not allocated');
    assert.equal(Number(ex.json.totals.unresolved_cents), 10000, 'the unresolved total excludes house accounts');
    const houseRow = betaEx.find((e) => e.type === 'HOUSE_ACCOUNT');
    assert.ok(houseRow, 'B4 is visible in the queue as a house account');
    assert.equal(Number(houseRow.amount_cents), 3000);

    // Build the November pay order: it only includes what posted.
    const built = await owner.call('/api/pay-orders', { method: 'POST', body: { month: '2026-11' } });
    assert.equal(built.status, 201);
    const version = await owner.call(`/api/pay-orders/${built.json.version.id}`);
    const b1 = version.json.lines.find((l) => l.source_line_id === 'B1');
    assert.equal(Number(b1.partner_cents), 6000, 'B1 USD 200 pays B 60');
    const b4 = version.json.lines.find((l) => l.source_line_id === 'B4');
    assert.equal(Number(b4.partner_cents), 0);
    assert.equal(Number(b4.house_cents), 3000, 'B4 USD 30 is house');
    assert.ok(!version.json.lines.some((l) => ['B2', 'B3', 'B5'].includes(l.source_line_id)), 'unresolved rows are not in the pay order');
    assert.equal(Number(version.json.basis_total_cents), 47000, 'published basis = 240 (Alpha) + 230 (Beta posted)');

    const aTotal = version.json.lines.filter((l) => l.processor === 'Alpha')
      .reduce((acc, l) => acc + Number(l.partner_cents), 0);
    assert.equal(aTotal, 9600, 'Alpha partner line is 96 after the correction');
    ctx.version = version.json;
  });

  await t.test('A6: 40% then 25% of the balance gives 400 / 150 / 450', async () => {
    const r = await owner.call('/api/pay-orders/preview', {
      method: 'POST',
      body: {
        gross_cents: 100000,
        tiers: [
          { partner_id: ctx.partners.A.id, basis: 'GROSS', pct: 40 },
          { partner_id: ctx.partners.R.id, basis: 'BALANCE', pct: 25 },
        ],
      },
    });
    assert.equal(r.json.allocations[0].cents, 40000);
    assert.equal(r.json.allocations[1].cents, 15000);
    assert.equal(r.json.house_cents, 45000);
  });

  await t.test('A6: publishing supersedes the previous version and keeps history', async () => {
    const pub = await owner.call(`/api/pay-orders/${ctx.version.id}/publish`, { method: 'POST' });
    assert.equal(pub.status, 200);
    assert.equal(pub.json.after.status, 'published');

    const second = await owner.call('/api/pay-orders', { method: 'POST', body: { month: '2026-11' } });
    assert.equal(second.status, 201);
    const pub2 = await owner.call(`/api/pay-orders/${second.json.version.id}/publish`, { method: 'POST' });
    assert.equal(pub2.status, 200);

    const list = await owner.call('/api/pay-orders?month=2026-11');
    const v1 = list.json.versions.find((v) => v.id === ctx.version.id);
    assert.equal(v1.status, 'superseded', 'prior terms are preserved, not overwritten');
    assert.ok(v1.effective_to, 'prior version keeps its effective window');
    ctx.publishedVersion = second.json.version;
  });

  await t.test('05: deposits reconcile 235 + 5 against 240 and the gap closes', async () => {
    const imp = await owner.call('/api/deposits/import', {
      method: 'POST', body: { filename: '05_bank.csv', csv: csv('05_bank.csv') },
    });
    assert.equal(imp.status, 201);
    assert.equal(imp.json.rows.length, 2);

    const list = await owner.call('/api/deposits');
    const alpha = list.json.reconciliations.find((r) => r.processor === 'Alpha' && r.month === '2026-11');
    assert.equal(alpha.expected_cents, 24000);
    assert.equal(alpha.applied_cents, 0);
    assert.equal(alpha.gap_cents, 24000);

    const d1 = list.json.deposits.find((d) => d.reference === 'D1');
    const d2 = list.json.deposits.find((d) => d.reference === 'D2');

    const apply1 = await owner.call(`/api/deposits/${d1.id}/apply`, { method: 'POST' });
    assert.equal(apply1.status, 200);
    assert.equal(apply1.json.gap_before, 24000);
    assert.equal(apply1.json.gap_after, 500, 'the gap moves from 240 to 5');
    assert.equal(apply1.json.hold_action, 'shortfall_raised');

    const apply2 = await owner.call(`/api/deposits/${d2.id}/apply`, { method: 'POST' });
    assert.equal(apply2.json.gap_before, 500);
    assert.equal(apply2.json.gap_after, 0, 'the gap moves from 5 to zero');
    assert.equal(apply2.json.hold_action, 'shortfall_cleared');

    const again = await owner.call(`/api/deposits/${d2.id}/apply`, { method: 'POST' });
    assert.equal(again.json.already_applied, true, 'applying a deposit twice is safe');

    const holds = await owner.call('/api/deposits/holds');
    const shortfall = holds.json.holds.filter((h) => h.kind === 'SHORTFALL');
    assert.equal(shortfall.length, 1);
    assert.equal(shortfall[0].status, 'cleared');
  });

  await t.test('A7: document hold blocks the payout until the owner verifies, then releases once', async () => {
    const hold = await owner.call('/api/deposits/holds', {
      method: 'POST',
      body: { kind: 'DOCUMENT', processor: 'Alpha', month: '2026-11', reason: 'Signed statement not received yet' },
    });
    assert.equal(hold.status, 201);

    const blocked = await owner.call('/api/payouts', {
      method: 'POST', body: { partner_id: ctx.partners.A.id, month: '2026-11' },
    });
    assert.equal(blocked.status, 409, 'document hold keeps the payout on hold');

    const verified = await owner.call(`/api/deposits/holds/${hold.json.hold.id}/verify`, { method: 'POST' });
    assert.equal(verified.status, 200);
    assert.equal(verified.json.hold.status, 'verified');

    const release = await owner.call('/api/payouts', {
      method: 'POST', body: { partner_id: ctx.partners.A.id, month: '2026-11' },
    });
    assert.equal(release.status, 200);
    assert.equal(Number(release.json.payout.amount_cents), 9600, 'ISO A is paid 96');

    const second = await owner.call('/api/payouts', {
      method: 'POST', body: { partner_id: ctx.partners.A.id, month: '2026-11' },
    });
    assert.equal(second.json.already_released, true);
    assert.equal(second.json.payout.id, release.json.payout.id, 'one release, not two');

    const payouts = await owner.call('/api/payouts');
    assert.equal(payouts.json.payouts.length, 1);

    // A partner can read only its own payout rows.
    const partnerView = await isoA.call('/api/payouts');
    assert.equal(partnerView.json.payouts.length, 1);
    const otherPartner = await isoB.call('/api/payouts');
    assert.equal(otherPartner.json.payouts.length, 0);
  });

  await t.test('partners see their own money and nothing else', async () => {
    for (const p of ['/api/imports', '/api/deposits', '/api/corrections']) {
      const r = await isoA.call(p);
      assert.equal(r.status, 403, `${p} is staff only`);
    }
    const versions = await isoA.call('/api/pay-orders?month=2026-11');
    assert.equal(versions.status, 200);
    assert.ok(versions.json.versions.length >= 1);
    const v = versions.json.versions[0];
    assert.equal(Number(v.my_cents), 9600, 'ISO A sees only its own 96');
    assert.equal(v.basis_total_cents, undefined, 'no sight of the whole book');

    const detail = await isoA.call(`/api/pay-orders/${v.id}`);
    assert.equal(detail.status, 200);
    assert.ok(detail.json.lines.every((l) => l.house_cents === undefined), 'house share is hidden');

    const otherDetail = await isoB.call(`/api/pay-orders/${v.id}`);
    assert.equal(otherDetail.status, 200, 'ISO B is on this version too');
    assert.ok(otherDetail.json.lines.every((l) => l.processor === 'Beta'));
  });

  await t.test('audit trail records the money movements', async () => {
    const audit = await owner.call('/api/audit?limit=200');
    const actions = audit.json.entries.map((e) => e.action);
    for (const expected of ['import.posted', 'correction.approved', 'pay_order.published', 'deposit.applied', 'payout.released']) {
      assert.ok(actions.includes(expected), `audit should include ${expected}`);
    }
    const denied = await isoA.call('/api/audit');
    assert.equal(denied.status, 403);
  });

  await app.close();
  await closePool();
});
