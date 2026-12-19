import express from 'express';
import { many, one } from '../db.js';
import { requireAuth, requireCapability, HttpError, wrap } from '../http.js';
import { logAudit } from '../audit.js';
import { can } from '../rbac.js';

const router = express.Router();

router.get('/', requireAuth, requireCapability((u) => u.role === 'OWNER' || u.role === 'EDITOR', 'The partner directory is staff only'), wrap(async (_req, res) => {
  const rows = await many(
    `select p.id, p.code, p.name, p.kind, p.default_split_pct, p.status,
            (select count(*)::int from assignments a where a.partner_id = p.id and a.effective_to is null) as open_assignments
       from partners p order by p.kind, p.name`,
  );
  res.json({ partners: rows });
}));

router.post('/', requireAuth, requireCapability(can.managePartners, 'Only the owner can add partners'), wrap(async (req, res) => {
  const b = req.body || {};
  if (!b.code || !b.name) throw new HttpError(400, 'code and name are required');
  const row = await one(
    `insert into partners (code, name, kind, default_split_pct) values ($1,$2,$3,$4) returning *`,
    [String(b.code).trim().toUpperCase(), String(b.name).trim(), b.kind || 'ISO', Number(b.default_split_pct) || 0],
  );
  await logAudit(req, 'partner.created', 'partner', row.id, { after: row });
  res.status(201).json({ partner: row });
}));

export default router;
