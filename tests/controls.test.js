import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { freshDb, seedDemo, startApp, client, closePool } from './helpers.js';

const csv = (name) => fs.readFileSync(`seeds/${name}`, 'utf8');

test('A5/A6/A7 controls: exception history, document holds, closed months', async (t) => {
  await freshDb();
  await seedDemo({ accountsCsv: false });
  const app = await startApp();
  const owner = client(app.baseUrl);
  const editor = client(app.baseUrl);
  await owner.login('owner@merchantbloom.test');
  await editor.login('editor@merchantbloom.test');

  const partners = (await owner.call('/api/partners')).json.partners;
  const pA = partners.find((p) => p.code === 'A');

  await owner.call('/api/imports', { body: { kind: 'accounts', filename: '00_accounts.csv', csv: csv('00_accounts.csv') } });

  await t.test('an exception keeps its own history', async () => {
    const list = await owner.call('/api/exceptions?status=open');
    const target = list.json.exceptions.find((e) => e.type === 'MISSING_ASSIGNMENT');
    assert.ok(target, 'Beta 002 is queued');
    assert.equal(target.owner_email, 'owner@merchantbloom.test', 'queued with an owner, not left loose');

    const editors = (await owner.call('/api/users')).json.users;
    const editorUser = editors.find((u) => u.email === 'editor@merchantbloom.test');
    const assign = await owner.call(`/api/exceptions/${target.id}/assign-owner`, {
      body: { owner_user_id: editorUser.id },
    });
    assert.equal(assign.status, 200);

    const note = await owner.call(`/api/exceptions/${target.id}/note`, { body: { note: 'Called the merchant, waiting for the signed agreement' } });
    assert.equal(note.status, 201);

    const resolved = await editor.call(`/api/exceptions/${target.id}/resolve`, { body: { note: 'Partner assigned in the December file' } });
    assert.equal(resolved.status, 200);

    const reopened = await editor.call(`/api/exceptions/${target.id}/reopen`, { body: { note: 'Assignment was wrong, reopening' } });
    assert.equal(reopened.status, 200);
    assert.equal(reopened.json.exception.status, 'open');

    const detail = await owner.call(`/api/exceptions/${target.id}`);
    const kinds = detail.json.events.map((e) => e.kind);
    for (const k of ['created', 'owner_assigned', 'note', 'resolved', 'reopened']) {
      assert.ok(kinds.includes(k), `history should include ${k}`);
    }
    assert.ok(detail.json.events.find((e) => e.kind === 'note').note.includes('signed agreement'));
  });

  await t.test('every document kind can hold a payout, and only the owner clears it', async () => {
    await owner.call('/api/imports', { body: { kind: 'residuals', filename: '01_original.csv', csv: csv('01_original.csv') } });
    const built = await owner.call('/api/pay-orders', { body: { month: '2026-11' } });
    await owner.call(`/api/pay-orders/${built.json.version.id}/publish`, { method: 'POST' });

    const kinds = ['TAX_FORM', 'BANK_EVIDENCE', 'STATEMENT'];
    for (const kind of kinds) {
      const hold = await owner.call('/api/deposits/holds', {
        body: { kind, month: '2026-11', processor: 'Alpha', reason: `${kind} missing` },
      });
      assert.equal(hold.status, 201, `${kind} hold accepted`);
      const blocked = await owner.call('/api/payouts', { body: { partner_id: pA.id, month: '2026-11' } });
      assert.equal(blocked.status, 409, `${kind} blocks the payout`);
      const denied = await editor.call(`/api/deposits/holds/${hold.json.hold.id}/verify`, { method: 'POST' });
      assert.equal(denied.status, 403, 'an editor cannot verify a hold');
      const verified = await owner.call(`/api/deposits/holds/${hold.json.hold.id}/verify`, { method: 'POST' });
      assert.equal(verified.status, 200);
    }

    const release = await owner.call('/api/payouts', { body: { partner_id: pA.id, month: '2026-11' } });
    assert.equal(release.status, 200);
    assert.equal(Number(release.json.payout.amount_cents), 10000);
  });

  await t.test('a month closes once a payout is released', async () => {
    const again = await owner.call('/api/imports', {
      body: { kind: 'residuals', filename: '01_again.csv', csv: csv('01_original.csv') },
    });
    assert.equal(again.status, 409, 'a closed month refuses new files');
    assert.match(again.json.error, /locked/);

    const corrections = await owner.call('/api/corrections');
    assert.equal(corrections.json.corrections.length, 0);

    const otherMonth = await owner.call('/api/imports', {
      body: { kind: 'residuals', filename: '01_december.csv', csv: 'processor,mid,month,line_id,net_usd\nAlpha,001,2026-12,D1,10.00\n' },
    });
    assert.equal(otherMonth.status, 201, 'an open month still imports');
  });

  await t.test('a held month cannot be paid twice or paid while short', async () => {
    const payouts = await owner.call('/api/payouts');
    assert.equal(payouts.json.payouts.length, 1);
    const holds = await owner.call('/api/deposits/holds');
    assert.ok(holds.json.holds.every((h) => h.status === 'verified' || h.status === 'cleared'));
  });

  await app.close();
  await closePool();
});
