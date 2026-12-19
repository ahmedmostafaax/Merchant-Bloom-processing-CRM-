import crypto from 'node:crypto';
import express from 'express';
import { many, one, withTx } from '../db.js';
import { HttpError, requireAuth, requireCapability, wrap } from '../http.js';
import { logAudit } from '../audit.js';
import { can, isStaff } from '../rbac.js';
import { encryptBuffer, decryptBuffer } from '../domain/securestore.js';

const router = express.Router();

const canSign = (u) => u.role === 'OWNER' || u.role === 'EDITOR';
const ownerOnly = (u) => u.role === 'OWNER';

// ---------------------------------------------------------------- intake: enter the merchant once

router.post('/intake', requireAuth, requireCapability(canSign, 'Only the owner or an editor can enter a merchant'), wrap(async (req, res) => {
  const b = req.body || {};
  const business = b.business || {};
  if (!String(business.legal_name || '').trim()) throw new HttpError(400, 'business.legal_name is required');

  const result = await withTx(async (tx) => {
    let ownerId = null;
    if (String(business.legal_owner_name || '').trim()) {
      const o = await tx.query(
        `insert into legal_owners (name, entity_type, tax_id_last4, email, phone) values ($1,$2,$3,$4,$5) returning id`,
        [business.legal_owner_name, business.entity_type || 'LLC', business.tax_id_last4 || null,
          business.owner_email || null, business.owner_phone || null],
      );
      ownerId = o.rows[0].id;
    }
    const biz = await tx.query(
      `insert into businesses (legal_name, dba_name, legal_owner_id, status) values ($1,$2,$3,'active') returning *`,
      [business.legal_name, business.dba_name || null, ownerId],
    );
    const businessId = biz.rows[0].id;
    if (ownerId) {
      await tx.query(`insert into business_owners (business_id, legal_owner_id, is_primary, since) values ($1,$2,true,current_date)`,
        [businessId, ownerId]);
    }
    for (const c of b.contacts || []) {
      if (!c.name) continue;
      await tx.query(`insert into contacts (business_id, name, role, email, phone) values ($1,$2,$3,$4,$5)`,
        [businessId, c.name, c.role || null, c.email || null, c.phone || null]);
    }
    for (const l of b.locations || []) {
      if (!l.name) continue;
      await tx.query(`insert into locations (business_id, name, city, region) values ($1,$2,$3,$4)
                      on conflict (business_id, name) do nothing`, [businessId, l.name, l.city || null, l.region || null]);
    }
    const intake = await tx.query(
      `insert into merchant_intakes (business_id, status, payload, created_by, submitted_at)
       values ($1,'submitted',$2,$3,now()) returning *`,
      [businessId, JSON.stringify(b), req.user.id],
    );
    return { intake: intake.rows[0], business: biz.rows[0] };
  });
  await logAudit(req, 'intake.submitted', 'business', result.business.id, { after: result.business });
  res.status(201).json(result);
}));

// ---------------------------------------------------------------- agreements

router.get('/', requireAuth, wrap(async (req, res) => {
  const params = [];
  const where = [];
  if (req.query.business_id) { params.push(String(req.query.business_id)); where.push(`a.business_id = $${params.length}`); }
  if (!isStaff(req.user)) {
    // A partner has no business with agreements; the list stays empty rather than leaking terms.
    return res.json({ agreements: [] });
  }
  const rows = await many(
    `select a.*, b.legal_name as business_name, u.email as verified_by_email
       from agreements a join businesses b on b.id = a.business_id
       left join users u on u.id = a.verified_by
      ${where.length ? `where ${where.join(' and ')}` : ''}
      order by a.created_at desc limit 200`, params,
  );
  res.json({ agreements: rows });
}));

router.post('/', requireAuth, requireCapability(canSign, 'Only the owner or an editor can prepare an agreement'), wrap(async (req, res) => {
  const businessId = String(req.body?.business_id || '');
  if (!businessId) throw new HttpError(400, 'business_id is required');
  const result = await withTx(async (tx) => {
    const last = await tx.query('select coalesce(max(version),0)::int as v from agreements where business_id = $1', [businessId]);
    const version = last.rows[0].v + 1;
    const a = await tx.query(
      `insert into agreements (business_id, version, status, provider, notes, created_by)
       values ($1,$2,'draft',$3,$4,$5) returning *`,
      [businessId, version, req.body?.provider || 'manual', req.body?.notes || null, req.user.id],
    );
    return a.rows[0];
  });
  await logAudit(req, 'agreement.created', 'agreement', result.id, { after: result });
  res.status(201).json({ agreement: result });
}));

router.post('/:id/send', requireAuth, requireCapability(canSign, 'Only the owner or an editor can send an agreement'), wrap(async (req, res) => {
  const result = await withTx(async (tx) => {
    const cur = await tx.query('select * from agreements where id = $1 for update', [req.params.id]);
    const a = cur.rows[0];
    if (!a) throw new HttpError(404, 'Agreement not found');
    if (a.status !== 'draft') throw new HttpError(400, `Agreement is already ${a.status}`);
    const envelope = a.envelope_id || `MB-${a.id.slice(0, 8)}-v${a.version}`;
    const updated = await tx.query(
      `update agreements set status = 'sent', sent_at = now(), envelope_id = $1, provider = $2 where id = $3 returning *`,
      [envelope, req.body?.provider || a.provider, a.id],
    );
    return { before: a, after: updated.rows[0] };
  });
  await logAudit(req, 'agreement.sent', 'agreement', req.params.id, { before: result.before, after: result.after });
  res.json(result);
}));

/**
 * Manual fallback for signing: the completed envelope is recorded with its version, the signature
 * date and the date the operator verified it. Used when no e-signature provider is connected.
 */
router.post('/:id/signed', requireAuth, requireCapability(canSign, 'Only the owner or an editor can record a signature'), wrap(async (req, res) => {
  const signedAt = req.body?.signed_at ? new Date(req.body.signed_at) : new Date();
  const verifiedAt = req.body?.verified_at ? new Date(req.body.verified_at) : new Date();
  if (Number.isNaN(signedAt.getTime()) || Number.isNaN(verifiedAt.getTime())) throw new HttpError(400, 'signed_at and verified_at must be dates');

  const result = await withTx(async (tx) => {
    const cur = await tx.query('select * from agreements where id = $1 for update', [req.params.id]);
    const a = cur.rows[0];
    if (!a) throw new HttpError(404, 'Agreement not found');
    if (a.status === 'countersigned') return { already: true, before: a, after: a };
    if (!['sent', 'signed'].includes(a.status)) throw new HttpError(400, `Agreement is ${a.status}; send it first`);
    const updated = await tx.query(
      `update agreements set status = 'signed', signed_at = $1, verified_at = $2, verified_by = $3,
              envelope_id = coalesce($4, envelope_id), document_id = coalesce($5, document_id)
        where id = $6 returning *`,
      [signedAt, verifiedAt, req.user.id, req.body?.envelope_id || null, req.body?.document_id || null, a.id],
    );
    return { already: false, before: a, after: updated.rows[0] };
  });
  await logAudit(req, 'agreement.signed', 'agreement', req.params.id, { before: result.before, after: result.after, note: 'manual envelope record' });
  res.json(result);
}));

router.post('/:id/countersign', requireAuth, requireCapability(ownerOnly, 'Only the owner can countersign'), wrap(async (req, res) => {
  const a = await one('select * from agreements where id = $1', [req.params.id]);
  if (!a) throw new HttpError(404, 'Agreement not found');
  if (a.status !== 'signed') throw new HttpError(400, `Agreement is ${a.status}; it must be signed first`);
  const updated = await one(`update agreements set status = 'countersigned' where id = $1 returning *`, [a.id]);
  await logAudit(req, 'agreement.countersigned', 'agreement', a.id, { before: a, after: updated });
  res.json({ before: a, after: updated });
}));

/**
 * Provider callback. No provider is connected yet; the endpoint is provider-shaped and idempotent so
 * a real webhook can be pointed at it later without changing the data model.
 * A replayed event updates the same agreement once and never creates a second signed record.
 */
router.post('/webhook/:provider', wrap(async (req, res) => {
  const provider = String(req.params.provider || 'unknown');
  const secret = process.env.SIGNATURE_WEBHOOK_SECRET;
  // Fail closed: with no shared secret configured, nobody can mark an agreement signed from outside.
  if (!secret) throw new HttpError(503, 'The signature webhook is not configured on this deployment');
  const given = Buffer.from(String(req.headers['x-signature-secret'] || ''));
  const expected = Buffer.from(String(secret));
  if (given.length !== expected.length || !crypto.timingSafeEqual(given, expected)) {
    throw new HttpError(401, 'Bad webhook secret');
  }

  const eventId = String(req.body?.event_id || '');
  const envelopeId = String(req.body?.envelope_id || '');
  const kind = String(req.body?.kind || 'unknown');
  if (!eventId || !envelopeId) throw new HttpError(400, 'event_id and envelope_id are required');

  const result = await withTx(async (tx) => {
    const ins = await tx.query(
      `insert into signature_events (provider, provider_event_id, envelope_id, kind, payload)
       values ($1,$2,$3,$4,$5) on conflict (provider_event_id) do nothing returning *`,
      [provider, eventId, envelopeId, kind, JSON.stringify(req.body)],
    );
    if (!ins.rows[0]) {
      return { duplicate: true, event: await one('select * from signature_events where provider_event_id = $1', [eventId]) };
    }
    const agreement = await tx.query('select * from agreements where envelope_id = $1 for update', [envelopeId]);
    const a = agreement.rows[0];
    if (!a) return { duplicate: false, event: ins.rows[0], agreement: null, note: 'no agreement matches this envelope' };
    if (['signed', 'completed', 'countersigned'].includes(kind) && a.status !== 'countersigned') {
      const signedAt = req.body?.signed_at ? new Date(req.body.signed_at) : new Date();
      const updated = await tx.query(
        `update agreements set status = 'signed', signed_at = $1, verified_at = now() where id = $2 returning *`,
        [signedAt, a.id],
      );
      return { duplicate: false, event: ins.rows[0], agreement: updated.rows[0] };
    }
    return { duplicate: false, event: ins.rows[0], agreement: a };
  });
  res.json(result);
}));

// ---------------------------------------------------------------- secure document vault

router.get('/secure-documents', requireAuth, wrap(async (req, res) => {
  if (!isStaff(req.user)) throw new HttpError(403, 'Not allowed for your role');
  const params = [];
  let filter = '';
  if (!['OWNER'].includes(req.user.role)) {
    params.push(req.user.id);
    filter = `and exists (select 1 from secure_document_grants g where g.document_id = d.id and g.user_id = $${params.length})`;
  }
  const rows = await many(
    `select d.id, d.business_id, d.kind, d.name, d.mime_type, d.byte_size, d.sha256, d.created_at,
            b.legal_name as business_name
       from secure_documents d join businesses b on b.id = d.business_id
      where true ${filter} order by d.created_at desc limit 200`, params,
  );
  res.json({ documents: rows });
}));

router.post('/secure-documents', requireAuth, requireCapability(ownerOnly, 'Only the owner can store identity, tax or bank files'), wrap(async (req, res) => {
  const b = req.body || {};
  const kind = String(b.kind || '');
  if (!['identity', 'tax', 'bank', 'agreement', 'other'].includes(kind)) throw new HttpError(400, 'kind must be identity, tax, bank, agreement or other');
  if (!b.business_id || !b.name || !b.content_base64) throw new HttpError(400, 'business_id, name and content_base64 are required');
  const plain = Buffer.from(String(b.content_base64), 'base64');
  if (plain.length > 4 * 1024 * 1024) throw new HttpError(413, 'File is larger than 4 MB');
  const enc = encryptBuffer(plain);
  const row = await one(
    `insert into secure_documents (business_id, kind, name, mime_type, byte_size, sha256, iv, tag, ciphertext, uploaded_by)
     values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)
     returning id, business_id, kind, name, byte_size, sha256, created_at`,
    [b.business_id, kind, b.name, b.mime_type || 'application/octet-stream', plain.length, enc.sha256, enc.iv, enc.tag, enc.ciphertext, req.user.id],
  );
  await logAudit(req, 'secure_document.stored', 'secure_document', row.id, { note: `${kind}: ${b.name}` });
  res.status(201).json({ document: row });
}));

async function allowedDocument(user, id) {
  const doc = await one('select * from secure_documents where id = $1', [id]);
  if (!doc) throw new HttpError(404, 'Document not found');
  if (user.role === 'OWNER') return doc;
  if (!isStaff(user)) throw new HttpError(403, 'Not allowed for your role');
  const grant = await one('select 1 from secure_document_grants where document_id = $1 and user_id = $2', [id, user.id]);
  if (!grant) throw new HttpError(403, 'This document has not been shared with you');
  return doc;
}

router.get('/secure-documents/:id/content', requireAuth, wrap(async (req, res) => {
  const doc = await allowedDocument(req.user, req.params.id);
  const plain = decryptBuffer({ iv: doc.iv, tag: doc.tag, ciphertext: doc.ciphertext });
  await one('insert into secure_document_access (document_id, user_id, action) values ($1,$2,$3)',
    [doc.id, req.user.id, 'view']);
  await logAudit(req, 'secure_document.viewed', 'secure_document', doc.id);
  res.json({
    document: { id: doc.id, name: doc.name, kind: doc.kind, mime_type: doc.mime_type, sha256: doc.sha256 },
    content_base64: plain.toString('base64'),
  });
}));

router.post('/secure-documents/:id/grants', requireAuth, requireCapability(ownerOnly, 'Only the owner can share a protected document'), wrap(async (req, res) => {
  const userId = String(req.body?.user_id || '');
  if (!userId) throw new HttpError(400, 'user_id is required');
  const doc = await one('select id from secure_documents where id = $1', [req.params.id]);
  if (!doc) throw new HttpError(404, 'Document not found');
  const target = await one('select id, role from users where id = $1', [userId]);
  if (!target) throw new HttpError(404, 'User not found');
  if (!['OWNER', 'EDITOR'].includes(target.role)) throw new HttpError(400, 'Only staff can be granted access to protected documents');
  await one(
    `insert into secure_document_grants (document_id, user_id, granted_by, reason) values ($1,$2,$3,$4)
     on conflict (document_id, user_id) do update set reason = excluded.reason`,
    [doc.id, userId, req.user.id, req.body?.reason || null],
  );
  await logAudit(req, 'secure_document.granted', 'secure_document', doc.id, { note: `granted to ${userId}` });
  res.status(201).json({ ok: true });
}));

router.delete('/secure-documents/:id/grants/:userId', requireAuth, requireCapability(ownerOnly, 'Only the owner can change access'), wrap(async (req, res) => {
  await one('delete from secure_document_grants where document_id = $1 and user_id = $2', [req.params.id, req.params.userId]);
  await logAudit(req, 'secure_document.revoked', 'secure_document', req.params.id, { note: `revoked from ${req.params.userId}` });
  res.json({ ok: true });
}));

export default router;
