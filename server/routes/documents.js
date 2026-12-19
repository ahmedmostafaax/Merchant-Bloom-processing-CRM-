import express from 'express';
import { many, one } from '../db.js';
import { requireAuth, requireCapability, HttpError, wrap } from '../http.js';
import { logAudit } from '../audit.js';
import { can, isStaff } from '../rbac.js';

/** Staff see every document. A partner sees only documents attached to its own accounts. */
function documentVisibilitySql(user, params, alias = 'd') {
  if (isStaff(user)) return 'true';
  params.push(user.partner_id);
  const i = params.length;
  return `exists (select 1 from assignments a where a.processing_account_id = ${alias}.processing_account_id and a.partner_id = $${i} and a.effective_to is null)`;
}
import fs from 'node:fs/promises';
import path from 'node:path';

const router = express.Router();
const DOC_ROOT = process.env.DOC_ROOT || path.resolve(process.cwd(), 'synthetic-documents');

router.get('/', requireAuth, requireCapability(can.viewDocuments, 'Your role cannot open documents'), wrap(async (req, res) => {
  const params = [];
  const vis = documentVisibilitySql(req.user, params, 'd');
  const rows = await many(
    `select d.id, d.name, d.mime_type, d.byte_size, d.created_at, b.legal_name as business_name
       from documents d left join businesses b on b.id = d.business_id
      where ${vis} order by d.created_at desc`,
    params,
  );
  res.json({ documents: rows });
}));

// Document preview is a scoped surface: a partner asking for another partner's document gets 404.
router.get('/:id', requireAuth, requireCapability(can.viewDocuments, 'Your role cannot open documents'), wrap(async (req, res) => {
  const params = [];
  const vis = documentVisibilitySql(req.user, params, 'd');
  params.push(req.params.id);
  const doc = await one(
    `select d.*, b.legal_name as business_name from documents d
       left join businesses b on b.id = d.business_id
      where d.id = $${params.length} and ${vis}`,
    params,
  );
  if (!doc) throw new HttpError(404, 'Document not found');

  const filePath = path.join(DOC_ROOT, path.basename(doc.storage_key));
  let body = null;
  try {
    body = await fs.readFile(filePath, 'utf8');
  } catch {
    body = null;
  }
  await logAudit(req, 'document.viewed', 'document', doc.id);
  res.json({
    document: { id: doc.id, name: doc.name, mime_type: doc.mime_type, business_name: doc.business_name },
    preview_text: body || 'Preview unavailable for this synthetic file.',
  });
}));

export default router;
