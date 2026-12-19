import test from 'node:test';
import assert from 'node:assert/strict';
import { freshDb, seedDemo, startApp, client, closePool } from './helpers.js';
import { totpCode } from '../server/auth.js';

test('A3: access control, revocation, MFA and assignment history', async (t) => {
  await freshDb();
  await seedDemo();
  const app = await startApp();
  const owner = client(app.baseUrl);
  const editor = client(app.baseUrl);
  const isoA = client(app.baseUrl);
  const isoB = client(app.baseUrl);
  const referral = client(app.baseUrl);
  let editorSecret = null;

  await t.test('every API route refuses anonymous callers', async () => {
    const anon = client(app.baseUrl);
    for (const p of ['/api/accounts', '/api/documents', '/api/imports', '/api/pay-orders', '/api/audit', '/api/dashboard']) {
      const r = await anon.call(p);
      assert.equal(r.status, 401, `${p} must require sign-in`);
    }
  });

  await t.test('sign-in rejects a wrong password and records the attempt', async () => {
    const bad = client(app.baseUrl);
    const r = await bad.login('owner@merchantbloom.test', 'wrong-password');
    assert.equal(r.status, 401);
    const ok = await owner.login('owner@merchantbloom.test');
    assert.equal(ok.status, 200);
    const attempts = await owner.call('/api/auth/login-attempts');
    assert.ok(attempts.json.attempts.some((a) => a.ok === false));
  });

  await t.test('referral partners get a narrower field set', async () => {
    await referral.login('referral@merchantbloom.test');
    await isoA.login('iso.a@merchantbloom.test');
    const iso = await isoA.call('/api/accounts');
    const ref = await referral.call('/api/accounts');
    // Same merchant book as ISO A, but the processor and MID are not in the payload at all.
    assert.equal(ref.json.accounts.length, 1);
    assert.equal(ref.json.accounts[0].id, iso.json.accounts[0].id);
    assert.ok(iso.json.accounts.every((a) => 'mid' in a && 'processor' in a));
    assert.ok(ref.json.accounts.every((a) => !('mid' in a) && !('processor' in a) && !('house_approved' in a)));
    const docs = await referral.call('/api/documents');
    assert.equal(docs.status, 403, 'referral partners cannot open the document area');
    const exp = await referral.call('/api/accounts/export.csv');
    assert.equal(exp.status, 403);
  });

  await t.test('revoking a user kills their session immediately', async () => {
    const users = await owner.call('/api/users');
    const isoBUser = users.json.users.find((u) => u.email === 'iso.b@merchantbloom.test');
    await isoB.login('iso.b@merchantbloom.test');
    assert.equal((await isoB.call('/api/accounts')).status, 200);

    const revoke = await owner.call(`/api/users/${isoBUser.id}/revoke`, { method: 'POST' });
    assert.equal(revoke.status, 200);
    assert.equal(revoke.json.user.status, 'revoked');

    const after = await isoB.call('/api/accounts');
    assert.equal(after.status, 401, 'existing cookie stops working at once');

    const blocked = await client(app.baseUrl).login('iso.b@merchantbloom.test');
    assert.equal(blocked.status, 403);

    const restore = await owner.call(`/api/users/${isoBUser.id}/restore`, { method: 'POST' });
    assert.equal(restore.status, 200);
    const back = await client(app.baseUrl).login('iso.b@merchantbloom.test');
    assert.equal(back.status, 200);
  });

  await t.test('MFA can be enrolled and is then required at sign-in', async () => {
    const users = await owner.call('/api/users');
    const editorUser = users.json.users.find((u) => u.email === 'editor@merchantbloom.test');
    const reset = await owner.call(`/api/users/${editorUser.id}/reset-password`, {
      method: 'POST', body: { password: 'New-Editor-Pass-2026' },
    });
    assert.equal(reset.status, 200);

    const ed = client(app.baseUrl);
    const login = await ed.login('editor@merchantbloom.test', 'New-Editor-Pass-2026');
    assert.equal(login.status, 200);

    const start = await ed.call('/api/auth/mfa/start', { method: 'POST' });
    assert.equal(start.status, 200);
    const secret = start.json.secret;
    const code = totpCode(secret, Math.floor(Date.now() / 30000));
    const enable = await ed.call('/api/auth/mfa/enable', { method: 'POST', body: { code } });
    assert.equal(enable.status, 200);
    editorSecret = secret;

    const without = await client(app.baseUrl).login('editor@merchantbloom.test', 'New-Editor-Pass-2026');
    assert.equal(without.status, 401);
    assert.equal(without.json.error, 'mfa_required');

    const good = await client(app.baseUrl).login('editor@merchantbloom.test', 'New-Editor-Pass-2026',
      totpCode(secret, Math.floor(Date.now() / 30000)));
    assert.equal(good.status, 200);
  });

  await t.test('owner-only surfaces are refused to the editor', async () => {
    // A different code than the one already used: a replayed code is refused on purpose.
    await editor.login('editor@merchantbloom.test', 'New-Editor-Pass-2026',
      totpCode(editorSecret, Math.floor(Date.now() / 30000) + 1));
    for (const [method, p] of [['GET', '/api/users'], ['GET', '/api/audit']]) {
      const r = await editor.call(p, { method });
      assert.equal(r.status, 403, `${p} is owner only`);
    }
  });

  await t.test('assignment changes keep effective history', async () => {
    const list = await owner.call('/api/accounts');
    const alpha = list.json.accounts.find((a) => a.processor === 'Alpha');
    const partners = await owner.call('/api/partners');
    const pB = partners.json.partners.find((p) => p.code === 'B');

    const change = await owner.call(`/api/accounts/${alpha.id}/assignments`, {
      method: 'POST',
      body: { partner_id: pB.id, split_pct: 25, effective_from: '2026-12-20' },
    });
    assert.equal(change.status, 201);
    assert.equal(change.json.previous.split_pct, '40.0000');

    const detail = await owner.call(`/api/accounts/${alpha.id}`);
    assert.equal(detail.json.assignment_history.length, 2);
    const prior = detail.json.assignment_history.find((a) => a.effective_to);
    assert.ok(prior, 'the old term is closed, not deleted');
    assert.equal(prior.effective_to, '2026-12-19');
    const current = detail.json.assignment_history.find((a) => !a.effective_to);
    assert.equal(Number(current.split_pct), 25);

    // ISO A lost the account once it moved to partner B.
    await isoA.login('iso.a@merchantbloom.test');
    const aList = await isoA.call('/api/accounts');
    assert.ok(aList.json.accounts.every((a) => a.processor !== 'Alpha'), 'a reassigned account leaves the old portfolio');
  });

  await app.close();
  await closePool();
});
