import express from 'express';
import { many, one } from '../db.js';
import { HttpError, requireAuth, requireCapability, wrap } from '../http.js';
import { logAudit } from '../audit.js';
import { applyPct } from '../lib/money.js';

const router = express.Router();
const canWrite = (u) => u.role === 'OWNER' || u.role === 'EDITOR';

// ---------------------------------------------------------------- C7 change simulation

/**
 * Simulate a rule change against what already happened. Nothing is written to the book:
 * a simulation is a what-if, and accepting one only records the decision and its effective date.
 * 500.00 at 40% is 200.00; the same 500.00 at 45% is 225.00, so the change is worth 25.00.
 */
export function simulateChange({ kind, params = {}, monthlyBase = [] }) {
  const fromPct = Number(params.from_pct || 0);
  const toPct = Number(params.to_pct || 0);
  const rows = monthlyBase.map((row) => {
    const base = Number(row.base_cents);
    const current = applyPct(base, fromPct);
    const simulated = applyPct(base, toPct);
    return { month: row.month, base_cents: base, current_cents: current, simulated_cents: simulated, delta_cents: simulated - current };
  });
  const total = (key) => rows.reduce((s, r) => s + Number(r[key]), 0);
  return {
    kind,
    params,
    months: rows,
    totals: {
      base_cents: total('base_cents'),
      current_cents: total('current_cents'),
      simulated_cents: total('simulated_cents'),
      delta_cents: total('delta_cents'),
    },
  };
}

async function monthlyBaseFor(kind, params) {
  if (kind === 'partner_split') {
    if (!params.partner_id) throw new HttpError(400, 'partner_id is required for a partner split simulation');
    return many(
      `select r.month, coalesce(sum(r.net_cents),0)::bigint as base_cents
         from residual_lines r
         join assignments a on a.processing_account_id = r.processing_account_id and a.partner_id = $1 and a.effective_to is null
        group by r.month order by r.month`,
      [params.partner_id],
    );
  }
  if (kind === 'schedule_a') {
    return many(
      `select month, coalesce(sum(net_cents),0)::bigint as base_cents from residual_lines group by month order by month`,
    );
  }
  throw new HttpError(400, 'kind must be schedule_a or partner_split');
}

router.get('/simulations', requireAuth, requireCapability(canWrite, 'Only staff can see simulations'), wrap(async (_req, res) => {
  const rows = await many('select * from change_simulations order by created_at desc limit 200');
  res.json({ simulations: rows });
}));

router.post('/simulations', requireAuth, requireCapability(canWrite, 'Only staff can simulate a change'), wrap(async (req, res) => {
  const b = req.body || {};
  const kind = b.kind;
  const params = b.params || {};
  if (!['schedule_a', 'partner_split'].includes(kind)) throw new HttpError(400, 'kind must be schedule_a or partner_split');
  if (params.from_pct === undefined || params.to_pct === undefined) throw new HttpError(400, 'from_pct and to_pct are required');
  if (Number(params.from_pct) < 0 || Number(params.to_pct) < 0 || Number(params.from_pct) > 100 || Number(params.to_pct) > 100) {
    throw new HttpError(400, 'percentages must be between 0 and 100');
  }

  const base = await monthlyBaseFor(kind, params);
  if (base.length === 0) throw new HttpError(400, 'There is no booked residual to simulate against yet');
  const result = simulateChange({ kind, params, monthlyBase: base });

  const row = await one(
    `insert into change_simulations (kind, title, params, months, result, created_by)
     values ($1,$2,$3::jsonb,$4,$5::jsonb,$6) returning *`,
    [kind, b.title || null, JSON.stringify(params), result.months.map((m) => m.month), JSON.stringify(result), req.user.id],
  );
  await logAudit(req, 'simulation.created', 'change_simulation', row.id, {
    note: `${kind}: delta ${result.totals.delta_cents} cents across ${result.months.length} month(s)`,
  });
  res.status(201).json({ simulation: row });
}));

router.post('/simulations/:id/decide', requireAuth, requireCapability((u) => u.role === 'OWNER', 'Only the owner can accept a change'), wrap(async (req, res) => {
  const b = req.body || {};
  const sim = await one('select * from change_simulations where id = $1', [req.params.id]);
  if (!sim) throw new HttpError(404, 'Simulation not found');
  if (sim.status !== 'draft') throw new HttpError(409, `This simulation is already ${sim.status}`);
  const decision = b.decision;
  if (!['accept', 'reject'].includes(decision)) throw new HttpError(400, 'decision must be accept or reject');
  let effectiveFrom = null;
  if (decision === 'accept') {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(String(b.effective_from || ''))) throw new HttpError(400, 'effective_from (YYYY-MM-DD) is required to accept');
    effectiveFrom = b.effective_from;
  }
  const row = await one(
    `update change_simulations set status = $2, effective_from = $3, decided_by = $4, decided_at = now()
      where id = $1 returning *`,
    [sim.id, decision === 'accept' ? 'accepted' : 'rejected', effectiveFrom, req.user.id],
  );
  await logAudit(req, 'simulation.decided', 'change_simulation', row.id, { note: `${decision}${effectiveFrom ? ` from ${effectiveFrom}` : ''}` });
  res.json({ simulation: row, book_changed: false, note: 'The decision is recorded. Historical months are not rewritten.' });
}));

// ---------------------------------------------------------------- C10 continuity

export function planReadiness(plan) {
  const steps = Array.isArray(plan.recovery_steps) ? plan.recovery_steps : [];
  const gaps = [];
  if (!plan.standby_contact) gaps.push('no standby contact');
  if (!plan.manual_fallback) gaps.push('no manual fallback written down');
  if (steps.length === 0) gaps.push('no recovery steps');
  return { ready: gaps.length === 0, gaps };
}

router.get('/continuity', requireAuth, requireCapability(canWrite, 'Only staff can see continuity plans'), wrap(async (_req, res) => {
  const plans = await many('select * from continuity_plans order by scope, key');
  const rehearsals = await many('select * from continuity_rehearsals order by at desc');
  const processors = await many('select processor from processor_sources order by processor');

  const withDetail = plans.map((p) => {
    const mine = rehearsals.filter((r) => r.plan_id === p.id);
    return {
      ...p,
      ...planReadiness(p),
      last_rehearsal_at: mine[0] ? mine[0].at : null,
      last_rehearsal_outcome: mine[0] ? mine[0].outcome : null,
      rehearsal_count: mine.length,
    };
  });
  const processorPlans = processors.map((p) => {
    const plan = withDetail.find((d) => d.scope === 'processor' && d.key === p.processor);
    return { processor: p.processor, has_plan: Boolean(plan), ready: plan ? plan.ready : false, plan_id: plan ? plan.id : null };
  });
  res.json({
    plans: withDetail,
    processor_coverage: processorPlans,
    summary: {
      plans: withDetail.length,
      ready: withDetail.filter((d) => d.ready).length,
      gaps: withDetail.filter((d) => !d.ready).length,
      processors_without_plan: processorPlans.filter((p) => !p.has_plan).length,
      never_rehearsed: withDetail.filter((d) => d.rehearsal_count === 0).length,
    },
  });
}));

router.post('/continuity', requireAuth, requireCapability(canWrite, 'Only staff can edit a continuity plan'), wrap(async (req, res) => {
  const b = req.body || {};
  const scope = b.scope;
  const key = String(b.key || '').trim();
  if (!['processor', 'employee'].includes(scope)) throw new HttpError(400, 'scope must be processor or employee');
  if (!key) throw new HttpError(400, 'key is required');
  const steps = Array.isArray(b.recovery_steps) ? b.recovery_steps : [];
  const row = await one(
    `insert into continuity_plans (scope, key, standby_contact, manual_fallback, recovery_steps, updated_by)
     values ($1,$2,$3,$4,$5::jsonb,$6)
     on conflict (scope, key) do update set standby_contact = excluded.standby_contact,
       manual_fallback = excluded.manual_fallback, recovery_steps = excluded.recovery_steps,
       updated_by = excluded.updated_by, updated_at = now()
     returning *`,
    [scope, key, b.standby_contact || null, b.manual_fallback || null, JSON.stringify(steps), req.user.id],
  );
  await logAudit(req, 'continuity.plan_saved', 'continuity_plan', row.id, { note: `${scope}:${key}` });
  res.status(201).json({ plan: { ...row, ...planReadiness(row) } });
}));

router.post('/continuity/:id/rehearse', requireAuth, requireCapability(canWrite, 'Only staff can run a rehearsal'), wrap(async (req, res) => {
  const b = req.body || {};
  const plan = await one('select * from continuity_plans where id = $1', [req.params.id]);
  if (!plan) throw new HttpError(404, 'Plan not found');
  if (!b.outcome) throw new HttpError(400, 'outcome is required');
  const row = await one(
    `insert into continuity_rehearsals (plan_id, outcome, notes, ran_by) values ($1,$2,$3,$4) returning *`,
    [plan.id, b.outcome, b.notes || null, req.user.id],
  );
  await logAudit(req, 'continuity.rehearsed', 'continuity_plan', plan.id, { note: b.outcome });
  res.status(201).json({ rehearsal: row });
}));

export default router;
