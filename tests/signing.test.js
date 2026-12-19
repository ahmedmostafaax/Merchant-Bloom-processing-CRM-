import test from 'node:test';
import assert from 'node:assert/strict';
import { freshDb, seedDemo, startApp, client, closePool, dbQuery } from './helpers.js';

test('B1: signing workflow and the protected document vault', async (t) => {
  await freshDb();
  await seedDemo({ accountsCsv: false });
  const app = await startApp();
  const owner = client(app.baseUrl);
  const editor = client(app.baseUrl);
  const isoA = client(app.baseUrl);
  await owner.login('owner@merchantbloom.test');
  await editor.login('editor@merchantbloom.test');
  await isoA.login('iso.a@merchantbloom.test');

  const ctx = {};

  await t.test('the merchant is entered once', async () => {
    const r = await owner.call('/api/agreements/intake', {
      body: {
        business: {
          legal_name: 'Harborview Coffee LLC', dba_name: 'Harborview Coffee',
          legal_owner_name: 'Harborview Holdings LLC', entity_type: 'LLC', tax_id_last4: '9931',
        },
        contacts: [{ name: 'Nadia Reyes', role: 'Owner', email: 'nadia@harborview.test', phone: '+1 555 0140' }],
        locations: [{ name: 'Main Street', city: 'Portland', region: 'OR' }],
      },
    });
    assert.equal(r.status, 201);
    assert.ok(r.json.business.id);
    ctx.businessId = r.json.business.id;

    const detail = await owner.call(`/api/accounts?q=Harborview`);
    assert.equal(detail.json.count, 0, 'intake alone creates no processing account');
  });

  await t.test('agreement goes draft -> sent -> signed -> countersigned', async () => {
    const draft = await owner.call('/api/agreements', { body: { business_id: ctx.businessId } });
    assert.equal(draft.status, 201);
    assert.equal(draft.json.agreement.version, 1);
    ctx.agreementId = draft.json.agreement.id;

    const sent = await owner.call(`/api/agreements/${ctx.agreementId}/send`, { body: {} });
    assert.equal(sent.status, 200);
    assert.equal(sent.json.after.status, 'sent');
    assert.ok(sent.json.after.envelope_id);
    ctx.envelope = sent.json.after.envelope_id;

    const signed = await owner.call(`/api/agreements/${ctx.agreementId}/signed`, {
      body: { signed_at: '2026-12-19T10:00:00Z', verified_at: '2026-12-19T11:30:00Z' },
    });
    assert.equal(signed.status, 200);
    assert.equal(signed.json.after.status, 'signed');
    assert.equal(signed.json.after.version, 1);
    assert.ok(signed.json.after.verified_at);

    const denied = await editor.call(`/api/agreements/${ctx.agreementId}/countersign`, { method: 'POST' });
    assert.equal(denied.status, 403, 'only the owner countersigns');

    const countersigned = await owner.call(`/api/agreements/${ctx.agreementId}/countersign`, { method: 'POST' });
    assert.equal(countersigned.json.after.status, 'countersigned');

    // A second agreement on the same business is version 2.
    const v2 = await owner.call('/api/agreements', { body: { business_id: ctx.businessId } });
    assert.equal(v2.json.agreement.version, 2);
  });

  await t.test('a replayed provider callback does not duplicate the record', async () => {
    // A fresh agreement is sent so the provider event has something to sign.
    const v3 = await owner.call('/api/agreements', { body: { business_id: ctx.businessId } });
    const sent = await owner.call(`/api/agreements/${v3.json.agreement.id}/send`, { body: {} });
    ctx.webhookEnvelope = sent.json.after.envelope_id;

    const event = {
      event_id: 'evt-1001', envelope_id: ctx.webhookEnvelope, kind: 'signed', signed_at: '2026-12-19T12:00:00Z',
    };
    process.env.SIGNATURE_WEBHOOK_SECRET = 'test-hook-secret';
    const hook = { 'x-signature-secret': 'test-hook-secret' };
    const first = await owner.call('/api/agreements/webhook/manual-provider', { body: event, headers: hook });
    assert.equal(first.status, 200);
    assert.equal(first.json.duplicate, false);
    assert.equal(first.json.agreement.status, 'signed');

    const replay = await owner.call('/api/agreements/webhook/manual-provider', { body: event, headers: hook });
    assert.equal(replay.status, 200);
    assert.equal(replay.json.duplicate, true, 'the same event id is recognised as a replay');

    const events = await dbQuery('select count(*)::int as n from signature_events where provider_event_id = $1', ['evt-1001']);
    assert.equal(events.rows[0].n, 1);
    const agreements = await dbQuery('select count(*)::int as n from agreements where business_id = $1 and version = 3', [ctx.businessId]);
    assert.equal(agreements.rows[0].n, 1, 'still one signed record for version 3');

    const unknown = await owner.call('/api/agreements/webhook/manual-provider', {
      body: { event_id: 'evt-1002', envelope_id: 'no-such-envelope', kind: 'signed' },
      headers: hook,
    });
    assert.equal(unknown.status, 200);
    assert.equal(unknown.json.agreement, null, 'an unknown envelope is recorded but changes nothing');
  });

  await t.test('identity, tax and bank files are encrypted and narrowly shared', async () => {
    const secret = 'W-9 for Harborview Coffee: EIN 12-3456789 (synthetic)';
    const stored = await owner.call('/api/agreements/secure-documents', {
      body: {
        business_id: ctx.businessId, kind: 'tax', name: 'W-9 (synthetic)',
        mime_type: 'text/plain', content_base64: Buffer.from(secret).toString('base64'),
      },
    });
    assert.equal(stored.status, 201);
    ctx.docId = stored.json.document.id;

    const raw = await dbQuery('select encode(ciphertext, \'base64\') as c from secure_documents where id = $1', [ctx.docId]);
    assert.ok(!raw.rows[0].c.includes(Buffer.from(secret).toString('base64')), 'the stored bytes are not the plaintext');

    const list = await owner.call('/api/agreements/secure-documents');
    assert.equal(list.json.documents.length, 1);
    assert.equal(list.json.documents[0].content_base64, undefined, 'the list never carries the content');

    const editorDenied = await editor.call(`/api/agreements/secure-documents/${ctx.docId}/content`);
    assert.equal(editorDenied.status, 403, 'an editor needs an explicit grant');

    const partnerDenied = await isoA.call(`/api/agreements/secure-documents/${ctx.docId}/content`);
    assert.equal(partnerDenied.status, 403);

    const users = await owner.call('/api/users');
    const editorUser = users.json.users.find((u) => u.email === 'editor@merchantbloom.test');
    const grant = await owner.call(`/api/agreements/secure-documents/${ctx.docId}/grants`, {
      body: { user_id: editorUser.id, reason: 'Preparing the boarding packet' },
    });
    assert.equal(grant.status, 201);

    const read = await editor.call(`/api/agreements/secure-documents/${ctx.docId}/content`);
    assert.equal(read.status, 200);
    assert.equal(Buffer.from(read.json.content_base64, 'base64').toString(), secret, 'decrypts back to the exact file');

    const access = await dbQuery('select count(*)::int as n from secure_document_access where document_id = $1', [ctx.docId]);
    assert.ok(access.rows[0].n >= 1, 'every read is logged');

    const revoked = await owner.call(`/api/agreements/secure-documents/${ctx.docId}/grants/${editorUser.id}`, { method: 'DELETE' });
    assert.equal(revoked.status, 200);
    const after = await editor.call(`/api/agreements/secure-documents/${ctx.docId}/content`);
    assert.equal(after.status, 403);
  });

  await app.close();
  await closePool();
});
