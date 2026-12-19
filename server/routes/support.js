import express from 'express';
import { many, one, withTx } from '../db.js';
import { HttpError, requireAuth, requireCapability, wrap } from '../http.js';
import { logAudit } from '../audit.js';
import { can, isStaff } from '../rbac.js';
import { routeSupportMessage } from '../domain/support.js';

const router = express.Router();
const canWrite = (u) => u.role === 'OWNER' || u.role === 'EDITOR';

// ---------------------------------------------------------------- support cases

router.post('/route', requireAuth, requireCapability(canWrite, 'Only staff can route support mail'), wrap(async (req, res) => {
  const b = req.body || {};
  if (!b.subject) throw new HttpError(400, 'subject is required');
  const routed = await routeSupportMessage({ subject: b.subject, body: b.body, fromEmail: b.from_email });

  const row = await withTx(async (tx) => {
    const r = await tx.query(
      `insert into support_cases (subject, body, from_email, business_id, processing_account_id, contact_id,
                                  route_status, candidates, priority, accountable_user_id, response_target_at, checklist)
       values ($1,$2,$3,$4,$5,$6,$7,$8::jsonb,$9,$10, now() + ($11 || ' hours')::interval, $12::jsonb)
       returning *`,
      [b.subject, b.body || null, b.from_email || null, routed.business_id, routed.processing_account_id,
        routed.contact_id, routed.route_status, JSON.stringify(routed.candidates), routed.priority,
        req.user.id, String(routed.response_target_hours), JSON.stringify(routed.checklist.map((label) => ({ label, done: false })))],
    );
    await tx.query(
      `insert into support_case_events (case_id, actor_user_id, actor_email, kind, note) values ($1,$2,$3,'routed',$4)`,
      [r.rows[0].id, req.user.id, req.user.email, routed.reason],
    );
    return r.rows[0];
  });
  await logAudit(req, 'support.routed', 'support_case', row.id, { note: routed.reason });
  res.status(201).json({ case: row, routing: routed });
}));

router.get('/cases', requireAuth, requireCapability(canWrite, 'Only staff can see support cases'), wrap(async (req, res) => {
  const params = [];
  const where = [];
  if (req.query.status) { params.push(String(req.query.status)); where.push(`c.status = $${params.length}`); }
  if (req.query.route_status) { params.push(String(req.query.route_status)); where.push(`c.route_status = $${params.length}`); }
  const rows = await many(
    `select c.*, b.legal_name as business_name, pa.processor, pa.mid, u.email as accountable_email,
            (c.response_target_at < now() and c.first_response_at is null) as overdue
       from support_cases c
       left join businesses b on b.id = c.business_id
       left join processing_accounts pa on pa.id = c.processing_account_id
       left join users u on u.id = c.accountable_user_id
      ${where.length ? `where ${where.join(' and ')}` : ''}
      order by (c.status = 'open') desc, c.response_target_at nulls last limit 200`, params,
  );
  res.json({ cases: rows });
}));

router.get('/cases/:id', requireAuth, requireCapability(canWrite, 'Only staff can see support cases'), wrap(async (req, res) => {
  const c = await one('select * from support_cases where id = $1', [req.params.id]);
  if (!c) throw new HttpError(404, 'Case not found');
  const events = await many('select * from support_case_events where case_id = $1 order by at', [c.id]);
  res.json({ case: c, events });
}));

router.post('/cases/:id/check', requireAuth, requireCapability(canWrite, 'Only staff can update a case'), wrap(async (req, res) => {
  const index = Number(req.body?.index);
  const done = req.body?.done !== false;
  const c = await one('select * from support_cases where id = $1', [req.params.id]);
  if (!c) throw new HttpError(404, 'Case not found');
  const list = Array.isArray(c.checklist) ? c.checklist : [];
  if (!Number.isInteger(index) || index < 0 || index >= list.length) throw new HttpError(400, 'Unknown checklist item');
  list[index] = { ...list[index], done, done_by: req.user.email, done_at: new Date().toISOString() };
  const updated = await one('update support_cases set checklist = $1::jsonb where id = $2 returning *', [JSON.stringify(list), c.id]);
  await one(`insert into support_case_events (case_id, actor_user_id, actor_email, kind, note) values ($1,$2,$3,'checklist',$4)`,
    [c.id, req.user.id, req.user.email, `${list[index].label}: ${done ? 'done' : 'reopened'}`]);
  res.json({ case: updated });
}));

router.post('/cases/:id/respond', requireAuth, requireCapability(canWrite, 'Only staff can update a case'), wrap(async (req, res) => {
  const note = String(req.body?.note || '').trim();
  if (!note) throw new HttpError(400, 'A note is required');
  const c = await one('select * from support_cases where id = $1', [req.params.id]);
  if (!c) throw new HttpError(404, 'Case not found');
  const updated = await one(
    `update support_cases set first_response_at = coalesce(first_response_at, now()), status = case when status = 'open' then 'waiting' else status end
      where id = $1 returning *`, [c.id],
  );
  await one(`insert into support_case_events (case_id, actor_user_id, actor_email, kind, note) values ($1,$2,$3,'response',$4)`,
    [c.id, req.user.id, req.user.email, note]);
  res.json({ case: updated });
}));

router.post('/cases/:id/escalate', requireAuth, requireCapability(canWrite, 'Only staff can escalate a case'), wrap(async (req, res) => {
  const c = await one('select * from support_cases where id = $1', [req.params.id]);
  if (!c) throw new HttpError(404, 'Case not found');
  const updated = await one(
    `update support_cases set escalation_level = escalation_level + 1, priority = 'urgent' where id = $1 returning *`, [c.id],
  );
  await one(`insert into support_case_events (case_id, actor_user_id, actor_email, kind, note) values ($1,$2,$3,'escalated',$4)`,
    [c.id, req.user.id, req.user.email, String(req.body?.note || 'Escalated')]);
  await logAudit(req, 'support.escalated', 'support_case', c.id);
  res.json({ case: updated });
}));

router.post('/cases/:id/resolve', requireAuth, requireCapability(canWrite, 'Only staff can resolve a case'), wrap(async (req, res) => {
  const note = String(req.body?.note || '').trim();
  if (!note) throw new HttpError(400, 'A resolution note is required');
  const c = await one('select * from support_cases where id = $1', [req.params.id]);
  if (!c) throw new HttpError(404, 'Case not found');
  const updated = await one(
    `update support_cases set status = 'resolved', resolved_at = now(),
            first_response_at = coalesce(first_response_at, now()) where id = $1 returning *`, [c.id],
  );
  await one(`insert into support_case_events (case_id, actor_user_id, actor_email, kind, note) values ($1,$2,$3,'resolved',$4)`,
    [c.id, req.user.id, req.user.email, note]);
  await logAudit(req, 'support.resolved', 'support_case', c.id, { note });
  res.json({ case: updated });
}));

// ---------------------------------------------------------------- disputes

router.get('/disputes', requireAuth, requireCapability(canWrite, 'Only staff can see disputes'), wrap(async (_req, res) => {
  const rows = await many(
    `select d.*, pa.processor, pa.mid, b.legal_name as business_name,
            (d.evidence_due_at < now() and d.submitted_at is null) as overdue
       from disputes d
       left join processing_accounts pa on pa.id = d.processing_account_id
       left join businesses b on b.id = pa.business_id
      order by (d.outcome = 'pending') desc, d.evidence_due_at limit 200`,
  );
  res.json({ disputes: rows });
}));

router.post('/disputes', requireAuth, requireCapability(canWrite, 'Only staff can record a dispute'), wrap(async (req, res) => {
  const b = req.body || {};
  if (!b.case_number) throw new HttpError(400, 'case_number is required');
  if (!b.amount_usd && !b.amount_cents) throw new HttpError(400, 'amount is required');
  const cents = b.amount_cents ? Number(b.amount_cents) : Math.round(Number(b.amount_usd) * 100);
  const received = b.received_at ? new Date(b.received_at) : new Date();
  const due = b.evidence_due_at ? new Date(b.evidence_due_at) : new Date(received.getTime() + 7 * 86400000);
  if (Number.isNaN(received.getTime()) || Number.isNaN(due.getTime())) throw new HttpError(400, 'dates must be valid');
  if (due < received) throw new HttpError(400, 'The evidence deadline cannot be before the dispute was received');

  const row = await one(
    `insert into disputes (case_number, processing_account_id, amount_cents, reason_code, received_at, evidence_due_at,
                           source_timezone, evidence_notes)
     values ($1,$2,$3,$4,$5,$6,$7,$8) returning *`,
    [b.case_number, b.processing_account_id || null, cents, b.reason_code || null, received, due,
      b.source_timezone || 'America/New_York', b.evidence_notes || null],
  );
  await logAudit(req, 'dispute.recorded', 'dispute', row.id, { after: row });
  res.status(201).json({ dispute: row });
}));

router.post('/disputes/:id/submit', requireAuth, requireCapability(canWrite, 'Only staff can submit dispute evidence'), wrap(async (req, res) => {
  const receipt = String(req.body?.submission_receipt || '').trim();
  if (!receipt) throw new HttpError(400, 'A submission receipt is required');
  const d = await one('select * from disputes where id = $1', [req.params.id]);
  if (!d) throw new HttpError(404, 'Dispute not found');
  const updated = await one(
    `update disputes set submitted_at = now(), submission_receipt = $1 where id = $2 returning *`, [receipt, d.id],
  );
  await logAudit(req, 'dispute.submitted', 'dispute', d.id, { note: receipt });
  res.json({ before: d, dispute: updated });
}));

router.post('/disputes/:id/outcome', requireAuth, requireCapability(canWrite, 'Only staff can record a dispute outcome'), wrap(async (req, res) => {
  const outcome = String(req.body?.outcome || '');
  if (!['won', 'lost', 'withdrawn'].includes(outcome)) throw new HttpError(400, 'outcome must be won, lost or withdrawn');
  const d = await one('select * from disputes where id = $1', [req.params.id]);
  if (!d) throw new HttpError(404, 'Dispute not found');
  const updated = await one(
    `update disputes set outcome = $1, outcome_at = now() where id = $2 returning *`, [outcome, d.id],
  );
  await logAudit(req, 'dispute.outcome', 'dispute', d.id, { before: d, after: updated });
  res.json({ before: d, dispute: updated });
}));

// ---------------------------------------------------------------- equipment

router.get('/equipment', requireAuth, requireCapability(canWrite, 'Only staff can see equipment'), wrap(async (_req, res) => {
  const rows = await many(
    `select t.id, t.serial, t.model, t.status, t.installed_on, t.returned_on, t.delivered_on,
            t.replacement_cost_cents, t.contract_exit_on, pa.processor, pa.mid, b.legal_name as business_name
       from terminals t
       join processing_accounts pa on pa.id = t.processing_account_id
       join businesses b on b.id = pa.business_id
      order by t.created_at desc limit 200`,
  );
  res.json({ equipment: rows });
}));

router.post('/equipment', requireAuth, requireCapability(canWrite, 'Only staff can record equipment'), wrap(async (req, res) => {
  const b = req.body || {};
  if (!b.serial || !b.processing_account_id) throw new HttpError(400, 'serial and processing_account_id are required');
  const row = await one(
    `insert into terminals (processing_account_id, serial, model, status, delivered_on, installed_on, replacement_cost_cents, contract_exit_on)
     values ($1,$2,$3,$4,$5,$6,$7,$8) returning *`,
    [b.processing_account_id, b.serial, b.model || null, b.status || 'ordered', b.delivered_on || null,
      b.installed_on || null, b.replacement_cost_cents || null, b.contract_exit_on || null],
  );
  await one(`insert into equipment_events (terminal_id, kind, note, actor_user_id) values ($1,'ordered',$2,$3)`,
    [row.id, `Recorded ${b.serial}`, req.user.id]);
  await logAudit(req, 'equipment.created', 'terminal', row.id, { after: row });
  res.status(201).json({ terminal: row });
}));

router.post('/equipment/:id/events', requireAuth, requireCapability(canWrite, 'Only staff can record equipment events'), wrap(async (req, res) => {
  const b = req.body || {};
  const kinds = ['ordered', 'delivered', 'installed', 'returned', 'replaced', 'lost', 'note'];
  if (!kinds.includes(b.kind)) throw new HttpError(400, `kind must be one of ${kinds.join(', ')}`);
  const t = await one('select * from terminals where id = $1', [req.params.id]);
  if (!t) throw new HttpError(404, 'Terminal not found');
  const updated = await withTx(async (tx) => {
    await tx.query(`insert into equipment_events (terminal_id, kind, note, cost_cents, actor_user_id) values ($1,$2,$3,$4,$5)`,
      [t.id, b.kind, b.note || null, b.cost_cents || null, req.user.id]);
    const statusMap = { delivered: 'shipped', installed: 'installed', returned: 'returned', lost: 'lost' };
    const sets = [];
    const params = [];
    if (statusMap[b.kind]) { params.push(statusMap[b.kind]); sets.push(`status = $${params.length}`); }
    if (b.kind === 'delivered') { params.push(b.at || new Date().toISOString().slice(0, 10)); sets.push(`delivered_on = $${params.length}::date`); }
    if (b.kind === 'installed') { params.push(b.at || new Date().toISOString().slice(0, 10)); sets.push(`installed_on = $${params.length}::date`); }
    if (b.kind === 'returned') { params.push(b.at || new Date().toISOString().slice(0, 10)); sets.push(`returned_on = $${params.length}::date`); }
    if (b.cost_cents) { params.push(Number(b.cost_cents)); sets.push(`replacement_cost_cents = $${params.length}`); }
    params.push(t.id);
    return tx.query(`update terminals set ${sets.length ? sets.join(', ') : 'status = status'} where id = $${params.length} returning *`, params);
  });
  await logAudit(req, 'equipment.event', 'terminal', t.id, { note: b.kind });
  res.json({ terminal: updated.rows[0] });
}));

export default router;
