import express from 'express';
import { many, one, withTx } from '../db.js';
import { requireAuth, requireCapability, HttpError, wrap } from '../http.js';
import { logAudit } from '../audit.js';
import { can, isStaff } from '../rbac.js';

const router = express.Router();

const STAGES = ['QUALIFICATION', 'DOCUMENTATION', 'SUBMISSION', 'APPROVAL', 'INSTALLATION',
  'FIRST_SETTLED_SALE', 'FIRST_MATCHED_RESIDUAL', 'LOST'];

router.get('/stages', requireAuth, (_req, res) => res.json({ stages: STAGES }));

router.get('/', requireAuth, wrap(async (req, res) => {
  const params = [];
  let filter = '';
  if (!isStaff(req.user)) {
    params.push(req.user.partner_id);
    filter = `where l.partner_id = $${params.length}`;
  }
  const rows = await many(
    `select l.id, l.business_name, l.contact_name, l.email, l.phone, l.stage, l.source,
            l.created_at, l.updated_at, p.name as partner_name
       from leads l left join partners p on p.id = l.partner_id
      ${filter} order by l.updated_at desc limit 200`,
    params,
  );
  res.json({ leads: rows, stages: STAGES });
}));

router.get('/:id', requireAuth, wrap(async (req, res) => {
  const params = [];
  let filter = '';
  if (!isStaff(req.user)) {
    params.push(req.user.partner_id);
    filter = `and l.partner_id = $${params.length}`;
  }
  params.push(req.params.id);
  const lead = await one(
    `select l.*, p.name as partner_name from leads l left join partners p on p.id = l.partner_id
      where l.id = $${params.length} ${filter}`,
    params,
  );
  if (!lead) throw new HttpError(404, 'Lead not found');
  const history = await many(
    `select h.id, h.from_stage, h.to_stage, h.reason, h.changed_at, u.email as changed_by
       from lead_stage_history h left join users u on u.id = h.changed_by
      where h.lead_id = $1 order by h.changed_at desc`,
    [lead.id],
  );
  res.json({ lead, history });
}));

router.post('/', requireAuth, requireCapability(can.writeAccounts, 'Only the owner or an editor can add leads'), wrap(async (req, res) => {
  const b = req.body || {};
  if (!b.business_name) throw new HttpError(400, 'business_name is required');
  const stage = b.stage || 'QUALIFICATION';
  if (!STAGES.includes(stage)) throw new HttpError(400, `stage must be one of ${STAGES.join(', ')}`);
  const lead = await withTx(async (tx) => {
    const r = await tx.query(
      `insert into leads (business_name, contact_name, email, phone, source, stage, partner_id, owner_user_id)
       values ($1,$2,$3,$4,$5,$6,$7,$8) returning *`,
      [b.business_name, b.contact_name || null, b.email || null, b.phone || null, b.source || null, stage,
        b.partner_id || null, req.user.id],
    );
    await tx.query(
      `insert into lead_stage_history (lead_id, from_stage, to_stage, reason, changed_by) values ($1,null,$2,$3,$4)`,
      [r.rows[0].id, stage, b.reason || 'Lead created', req.user.id],
    );
    return r.rows[0];
  });
  await logAudit(req, 'lead.created', 'lead', lead.id, { after: lead });
  res.status(201).json({ lead });
}));

router.post('/:id/stage', requireAuth, requireCapability(can.writeAccounts, 'Only the owner or an editor can move a lead'), wrap(async (req, res) => {
  const b = req.body || {};
  const to = String(b.stage || '');
  const reason = String(b.reason || '').trim();
  if (!STAGES.includes(to)) throw new HttpError(400, `stage must be one of ${STAGES.join(', ')}`);
  if (!reason) throw new HttpError(400, 'A reason is required for every stage change');

  const result = await withTx(async (tx) => {
    const cur = await tx.query('select * from leads where id = $1 for update', [req.params.id]);
    const lead = cur.rows[0];
    if (!lead) throw new HttpError(404, 'Lead not found');
    if (lead.stage === to) throw new HttpError(400, 'Lead is already in that stage');
    const updated = await tx.query(
      'update leads set stage = $1, updated_at = now() where id = $2 returning *',
      [to, req.params.id],
    );
    await tx.query(
      `insert into lead_stage_history (lead_id, from_stage, to_stage, reason, changed_by) values ($1,$2,$3,$4,$5)`,
      [req.params.id, lead.stage, to, reason, req.user.id],
    );
    return { before: lead, after: updated.rows[0] };
  });
  await logAudit(req, 'lead.stage_changed', 'lead', req.params.id, { before: result.before, after: result.after, note: reason });
  res.json(result);
}));

export default router;
