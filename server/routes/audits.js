import express from 'express';
import { many, one } from '../db.js';
import { HttpError, requireAuth, requireCapability, wrap } from '../http.js';
import { logAudit } from '../audit.js';
import { can } from '../rbac.js';
import { applyPct, parseMoneyToCents, centsToDecimalString } from '../lib/money.js';

const router = express.Router();
const canWrite = (u) => u.role === 'OWNER' || u.role === 'EDITOR';

// ---------------------------------------------------------------- C1 statement review

/**
 * Expected markup = quoted bps of volume + quoted per-transaction fee.
 * 0.20% of 100,000 (200) plus 0.05 x 2,000 (100) = 300 expected; 340 charged is 40 above quote.
 */
export function computeExpectedMarkup({ volumeCents, txnCount, quotedBps, quotedPerTxnCents }) {
  const fromVolume = applyPct(Number(volumeCents), Number(quotedBps) / 100); // bps -> percent
  const fromTxns = Math.round(Number(quotedPerTxnCents) * Number(txnCount));
  return fromVolume + fromTxns;
}

router.get('/statement-reviews', requireAuth, requireCapability(canWrite, 'Only staff can review statements'), wrap(async (_req, res) => {
  const rows = await many(
    `select s.*, b.legal_name as business_name from statement_reviews s
       left join businesses b on b.id = s.business_id
      order by s.month desc, s.created_at desc limit 200`,
  );
  const flagged = rows.filter((r) => r.status === 'flagged');
  res.json({
    reviews: rows,
    summary: {
      count: rows.length,
      flagged: flagged.length,
      potential_savings_cents: flagged.reduce((a, r) => a + Math.max(0, Number(r.variance_cents)), 0),
    },
  });
}));

router.post('/statement-reviews', requireAuth, requireCapability(canWrite, 'Only staff can review statements'), wrap(async (req, res) => {
  const b = req.body || {};
  const processor = String(b.processor || '').trim();
  const month = String(b.month || '').trim();
  if (!processor || !/^\d{4}-\d{2}$/.test(month)) throw new HttpError(400, 'processor and month (YYYY-MM) are required');

  const volumeCents = b.volume_usd !== undefined ? parseMoneyToCents(b.volume_usd) : Number(b.volume_cents);
  const actual = b.actual_markup_usd !== undefined ? parseMoneyToCents(b.actual_markup_usd) : Number(b.actual_markup_cents);
  if (!Number.isFinite(volumeCents) || volumeCents < 0) throw new HttpError(400, 'volume must be a decimal amount');
  if (!Number.isFinite(actual)) throw new HttpError(400, 'actual markup must be a decimal amount');
  const txnCount = Number(b.txn_count || 0);
  const quotedBps = Number(b.quoted_bps || 0);
  const quotedPerTxn = Number(b.quoted_per_txn_cents || 0);

  const expected = computeExpectedMarkup({ volumeCents, txnCount, quotedBps, quotedPerTxnCents: quotedPerTxn });
  const variance = actual - expected;

  const row = await one(
    `insert into statement_reviews (business_id, processing_account_id, processor, month, volume_cents, txn_count,
                                    quoted_bps, quoted_per_txn_cents, actual_markup_cents, expected_markup_cents,
                                    variance_cents, status, notes, created_by)
     values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14) returning *`,
    [b.business_id || null, b.processing_account_id || null, processor, month, volumeCents, txnCount,
      quotedBps, quotedPerTxn, actual, expected, variance, variance > 0 ? 'flagged' : 'ok', b.notes || null, req.user.id],
  );
  await logAudit(req, 'statement.reviewed', 'statement_review', row.id, {
    note: `expected ${centsToDecimalString(expected)} vs charged ${centsToDecimalString(actual)}`,
  });
  res.status(201).json({ review: row });
}));

// ---------------------------------------------------------------- C2 schedule audit

/**
 * difference = (charged - agreed) x base units.
 * 0.05 charged against 0.03 agreed on 10,000 events = 200. At 80% affected, 160 is flagged.
 * Recovering 100 leaves 60 open; only realised recoveries count as income.
 */
export function computeAudit({ agreedRateCents, chargedRateCents, baseUnits, affectedPct }) {
  const difference = (Number(chargedRateCents) - Number(agreedRateCents)) * Number(baseUnits);
  const flagged = Math.round(difference * (Number(affectedPct) / 100));
  return { difference_cents: difference, flagged_cents: flagged };
}

router.get('/schedule-audits', requireAuth, requireCapability(canWrite, 'Only staff can audit schedules'), wrap(async (_req, res) => {
  const rows = await many('select * from schedule_audits order by month desc, created_at desc limit 200');
  const recoveries = await many('select * from schedule_audit_recoveries order by created_at');
  res.json({
    audits: rows.map((a) => ({ ...a, recoveries: recoveries.filter((r) => r.audit_id === a.id) })),
    summary: {
      flagged_cents: rows.reduce((s, a) => s + Number(a.flagged_cents), 0),
      recovered_cents: rows.reduce((s, a) => s + Number(a.recovered_cents), 0),
      open_cents: rows.reduce((s, a) => s + Number(a.open_cents), 0),
      realised_income_cents: recoveries.filter((r) => r.realised).reduce((s, r) => s + Number(r.amount_cents), 0),
    },
  });
}));

router.post('/schedule-audits', requireAuth, requireCapability(canWrite, 'Only staff can audit schedules'), wrap(async (req, res) => {
  const b = req.body || {};
  if (!b.processor || !b.item) throw new HttpError(400, 'processor and item are required');
  if (!/^\d{4}-\d{2}$/.test(String(b.month || ''))) throw new HttpError(400, 'month must look like 2026-11');
  const agreed = Number(b.agreed_rate_cents);
  const charged = Number(b.charged_rate_cents);
  const units = Number(b.base_units);
  if (![agreed, charged, units].every(Number.isFinite)) throw new HttpError(400, 'agreed rate, charged rate and base units are required');
  const affectedPct = b.affected_pct === undefined ? 100 : Number(b.affected_pct);
  if (affectedPct < 0 || affectedPct > 100) throw new HttpError(400, 'affected_pct must be between 0 and 100');

  const { difference_cents, flagged_cents } = computeAudit({ agreedRateCents: agreed, chargedRateCents: charged, baseUnits: units, affectedPct });
  const row = await one(
    `insert into schedule_audits (processor, month, item, agreed_rate_cents, charged_rate_cents, base_units, affected_pct,
                                  difference_cents, flagged_cents, recovered_cents, open_cents, status, notes, created_by)
     values ($1,$2,$3,$4,$5,$6,$7,$8,$9,0,$9,'open',$10,$11) returning *`,
    [b.processor, b.month, b.item, agreed, charged, units, affectedPct, difference_cents, flagged_cents, b.notes || null, req.user.id],
  );
  await logAudit(req, 'schedule.audited', 'schedule_audit', row.id, { note: `flagged ${flagged_cents} of ${difference_cents}` });
  res.status(201).json({ audit: row });
}));

router.post('/schedule-audits/:id/recoveries', requireAuth, requireCapability(canWrite, 'Only staff can record a recovery'), wrap(async (req, res) => {
  const b = req.body || {};
  const cents = Number(b.amount_cents);
  if (!Number.isFinite(cents) || cents <= 0) throw new HttpError(400, 'amount_cents must be positive');
  const audit = await one('select * from schedule_audits where id = $1', [req.params.id]);
  if (!audit) throw new HttpError(404, 'Audit not found');

  const openBefore = Number(audit.open_cents);
  if (cents > openBefore) throw new HttpError(400, `Only ${openBefore} cents remain open on this audit`);
  const realised = b.realised === true;

  const result = await (async () => {
    const rec = await one(
      `insert into schedule_audit_recoveries (audit_id, amount_cents, realised, note, created_by) values ($1,$2,$3,$4,$5) returning *`,
      [audit.id, cents, realised, b.note || null, req.user.id],
    );
    const recovered = Number(audit.recovered_cents) + cents;
    const open = Number(audit.flagged_cents) - recovered;
    const status = open === 0 ? 'recovered' : 'partially_recovered';
    const updated = await one(
      `update schedule_audits set recovered_cents = $1, open_cents = $2, status = $3 where id = $4 returning *`,
      [recovered, open, status, audit.id],
    );
    return { recovery: rec, audit: updated };
  })();

  await logAudit(req, 'schedule.recovery', 'schedule_audit', audit.id, { note: `${cents} cents, realised=${realised}` });
  res.status(201).json(result);
}));

export default router;

// ---------------------------------------------------------------- C3 feed incident vs attrition

/**
 * A month where a processor's feed is alive but a block of accounts goes quiet is one incident,
 * not one churn alert per merchant. A month where the feed itself produced nothing is a data
 * problem, so no incident is opened at all.
 */
export function classifyQuietFeed({ feedLineCount, quietCount, threshold = 3 }) {
  if (Number(feedLineCount) === 0) return 'feed_silent';
  if (Number(quietCount) >= Number(threshold)) return 'incident';
  return 'attrition';
}

export function previousMonth(month) {
  const [y, m] = String(month).split('-').map(Number);
  const d = new Date(Date.UTC(y, m - 2, 1));
  return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}`;
}

router.post('/feed-check', requireAuth, requireCapability(canWrite, 'Only staff can check feeds'), wrap(async (req, res) => {
  const b = req.body || {};
  const processor = String(b.processor || '').trim();
  const month = String(b.month || '').trim();
  if (!processor) throw new HttpError(400, 'processor is required');
  if (!/^\d{4}-\d{2}$/.test(month)) throw new HttpError(400, 'month must look like 2026-11');
  const threshold = b.threshold === undefined ? 3 : Number(b.threshold);
  if (!Number.isFinite(threshold) || threshold < 1) throw new HttpError(400, 'threshold must be at least 1');

  const feed = await one(
    `select count(*)::int as lines, coalesce(sum(net_cents), 0)::bigint as net_cents
       from residual_lines where processor = $1 and month = $2`,
    [processor, month],
  );
  const quiet = await many(
    `select pa.id, pa.mid, pa.location_id, b.legal_name as business_name, l.name as location_name,
            (select max(r.month) from residual_lines r where r.processing_account_id = pa.id and r.month < $2) as last_line_month
       from processing_accounts pa
       join businesses b on b.id = pa.business_id
       left join locations l on l.id = pa.location_id
      where pa.processor = $1 and pa.status <> 'closed'
        and exists (select 1 from residual_lines r where r.processing_account_id = pa.id and r.month < $2)
        and not exists (select 1 from residual_lines r where r.processing_account_id = pa.id and r.month = $2)
      order by pa.mid`,
    [processor, month],
  );

  const classification = classifyQuietFeed({ feedLineCount: feed.lines, quietCount: quiet.length, threshold });
  const base = {
    processor,
    month,
    threshold,
    feed_lines: feed.lines,
    feed_net_cents: Number(feed.net_cents),
    quiet_accounts: quiet,
    classification,
  };

  if (classification === 'feed_silent') {
    await logAudit(req, 'feed.checked', 'feed', null, { note: `${processor} ${month}: feed silent, no incident opened` });
    return res.json({
      ...base,
      incident: null,
      individual_alerts: 0,
      message: 'The whole feed is missing for this month. Treat it as a data problem and re-request the file, not as merchants leaving.',
    });
  }

  if (classification === 'attrition') {
    await logAudit(req, 'feed.checked', 'feed', null, { note: `${processor} ${month}: ${quiet.length} quiet account(s), below the incident threshold` });
    return res.json({
      ...base,
      incident: null,
      individual_alerts: quiet.length,
      message: 'Too few quiet accounts to be a feed problem. Follow these up as individual churn.',
    });
  }

  const incident = await one(
    `insert into feed_incidents (processor, first_quiet_month, account_count, status, note)
     values ($1,$2,$3,'open',$4)
     on conflict (processor, first_quiet_month)
       do update set account_count = excluded.account_count, status = 'open', resolved_at = null, note = excluded.note
     returning *`,
    [processor, month, quiet.length, b.note || `${quiet.length} accounts went quiet while the feed stayed alive`],
  );
  for (const acct of quiet) {
    await one(
      `insert into feed_incident_accounts (incident_id, processing_account_id, last_line_month)
       values ($1,$2,$3) on conflict (incident_id, processing_account_id) do update set last_line_month = excluded.last_line_month`,
      [incident.id, acct.id, acct.last_line_month],
    );
  }
  await logAudit(req, 'feed.incident_opened', 'feed_incident', incident.id, { note: `${processor} ${month}: ${quiet.length} accounts` });

  res.status(201).json({
    ...base,
    incident,
    individual_alerts: 0,
    message: `One incident covering ${quiet.length} accounts. No per-merchant churn alerts were raised for this month.`,
  });
}));

router.get('/feed-incidents', requireAuth, requireCapability(canWrite, 'Only staff can see feed incidents'), wrap(async (_req, res) => {
  const incidents = await many('select * from feed_incidents order by first_quiet_month desc, detected_at desc limit 200');
  const accounts = await many(
    `select fia.incident_id, fia.processing_account_id, fia.last_line_month,
            pa.mid, pa.status as account_status, b.legal_name as business_name, l.name as location_name
       from feed_incident_accounts fia
       join processing_accounts pa on pa.id = fia.processing_account_id
       join businesses b on b.id = pa.business_id
       left join locations l on l.id = pa.location_id
      order by pa.mid`,
  );
  res.json({
    incidents: incidents.map((i) => ({ ...i, accounts: accounts.filter((a) => a.incident_id === i.id) })),
    summary: {
      open: incidents.filter((i) => i.status === 'open').length,
      accounts_affected: incidents.filter((i) => i.status === 'open').reduce((s, i) => s + Number(i.account_count), 0),
    },
  });
}));

router.post('/feed-incidents/:id/resolve', requireAuth, requireCapability(canWrite, 'Only staff can resolve a feed incident'), wrap(async (req, res) => {
  const incident = await one('select * from feed_incidents where id = $1', [req.params.id]);
  if (!incident) throw new HttpError(404, 'Incident not found');
  const updated = await one(
    `update feed_incidents set status = 'resolved', resolved_at = now(),
            note = coalesce($2, note) where id = $1 returning *`,
    [incident.id, (req.body || {}).note || null],
  );
  await logAudit(req, 'feed.incident_resolved', 'feed_incident', incident.id, { note: (req.body || {}).note || null });
  res.json({ incident: updated });
}));

// ---------------------------------------------------------------- C9 daily owner actions

/**
 * One list the owner works down each morning. Every item is a live query, never a stored copy,
 * so a dismissed item reappears if the condition is still true after its dismissal window.
 */
router.get('/owner-actions', requireAuth, requireCapability(canWrite, 'Only staff see the owner list'), wrap(async (req, res) => {
  const includeDismissed = req.query.include_dismissed === '1';
  const dismissedRows = await many('select action_key, dismissed_at, note from owner_action_dismissals');
  const dismissedKeys = new Set(dismissedRows.map((d) => d.action_key));

  const [exceptions, deposits, drafts, overdueCases, overdueDisputes, holds, incidents, audits, flaggedReviews, sentAgreements, missingPlans, overpayments] = await Promise.all([
    one(`select count(*)::int as n,
                coalesce(sum(greatest(amount_cents,0)),0)::bigint as amount,
                count(*) filter (where amount_cents < 0)::int as reversals
           from exceptions where status = 'open' and type <> 'HOUSE_ACCOUNT'`),
    one(`select count(*)::int as n, coalesce(sum(amount_cents),0)::bigint as amount
           from deposits where status = 'unapplied'`),
    one(`select count(*)::int as n from pay_order_versions where status = 'draft'`),
    one(`select count(*)::int as n from support_cases
          where status = 'open' and first_response_at is null and response_target_at < now()`),
    one(`select count(*)::int as n from disputes where submitted_at is null and evidence_due_at < now()`),
    one(`select count(*)::int as n, coalesce(sum(amount_cents),0)::bigint as amount
           from holds where status = 'open'`),
    one(`select count(*)::int as n from feed_incidents where status = 'open'`),
    one(`select count(*)::int as n, coalesce(sum(open_cents),0)::bigint as amount
           from schedule_audits where open_cents > 0`),
    one(`select count(*)::int as n, coalesce(sum(variance_cents),0)::bigint as amount
           from statement_reviews where status = 'flagged'`),
    one(`select count(*)::int as n from agreements where status = 'sent'`),
    one(`select count(*)::int as n, coalesce(sum(amount_cents),0)::bigint as amount
           from holds where kind = 'OVERPAYMENT' and status = 'open'`),
    one(`select count(*)::int as n from processor_sources ps
          where not exists (select 1 from continuity_plans cp where cp.scope = 'processor' and cp.key = ps.processor)`),
  ]);

  const push = (action) => {
    if (!includeDismissed && dismissedKeys.has(action.key)) return;
    if (!action.count || action.count <= 0) return;
    actions.push({ amount_cents: 0, ...action });
  };
  const actions = [];

  push({ key: 'exceptions.unresolved', title: 'Unresolved import exceptions', count: exceptions.n,
    amount_cents: Number(exceptions.amount), severity: 'high', href: '/exceptions',
    detail: exceptions.reversals
      ? `Records held out of pay until someone decides on them, including ${exceptions.reversals} reversal(s) with no reference.`
      : 'Records held out of pay until someone decides on them.' });
  push({ key: 'deposits.unapplied', title: 'Deposits not applied', count: deposits.n,
    amount_cents: Number(deposits.amount), severity: 'high', href: '/deposits',
    detail: 'Money received but not matched to a month yet.' });
  push({ key: 'holds.open', title: 'Holds still open', count: holds.n,
    amount_cents: Number(holds.amount), severity: 'high', href: '/pay-orders',
    detail: 'Shortfalls, tax forms and bank evidence waiting on a person.' });
  push({ key: 'support.overdue', title: 'Support cases past the response target', count: overdueCases.n,
    severity: 'high', href: '/support', detail: 'A merchant is waiting on a first reply.' });
  push({ key: 'disputes.evidence_overdue', title: 'Disputes past the evidence deadline', count: overdueDisputes.n,
    severity: 'high', href: '/support', detail: 'Evidence not submitted yet; the money is at risk.' });
  push({ key: 'feed.incidents_open', title: 'Open feed incidents', count: incidents.n,
    severity: 'high', href: '/audits', detail: 'A whole block of accounts went quiet on one feed.' });
  push({ key: 'payorders.draft', title: 'Pay orders still in draft', count: drafts.n,
    severity: 'normal', href: '/pay-orders', detail: 'Built but not published, so nothing is payable.' });
  push({ key: 'audits.open_recovery', title: 'Schedule audit money still open', count: audits.n,
    amount_cents: Number(audits.amount), severity: 'normal', href: '/audits',
    detail: 'Rate differences flagged but not recovered or written off.' });
  push({ key: 'statements.flagged', title: 'Statements charged above the quote', count: flaggedReviews.n,
    amount_cents: Number(flaggedReviews.amount), severity: 'normal', href: '/audits',
    detail: 'Worth renegotiating or claiming back.' });
  push({ key: 'deposits.overpaid', title: 'Deposits received above the month total', count: overpayments.n,
    amount_cents: Number(overpayments.amount), severity: 'normal', href: '/deposits',
    detail: 'Money arrived that the month does not account for. Payouts are not blocked by it.' });
  push({ key: 'agreements.unsigned', title: 'Agreements sent, not signed', count: sentAgreements.n,
    severity: 'normal', href: '/agreements', detail: 'Envelopes out with no signature yet.' });
  push({ key: 'continuity.plans_missing', title: 'Processors with no continuity plan', count: missingPlans.n,
    severity: 'normal', href: '/planning', detail: 'If this feed stops, there is no written fallback.' });

  actions.sort((a, b) => (a.severity === b.severity ? b.amount_cents - a.amount_cents : a.severity === 'high' ? -1 : 1));

  res.json({
    generated_at: new Date().toISOString(),
    actions,
    total_actions: actions.length,
    total_amount_cents: actions.reduce((s, a) => s + Number(a.amount_cents || 0), 0),
    dismissed: dismissedRows,
  });
}));

router.post('/owner-actions/dismiss', requireAuth, requireCapability(canWrite, 'Only staff can dismiss an action'), wrap(async (req, res) => {
  const b = req.body || {};
  const key = String(b.action_key || '').trim();
  if (!key) throw new HttpError(400, 'action_key is required');
  const row = await one(
    `insert into owner_action_dismissals (action_key, dismissed_by, note) values ($1,$2,$3)
     on conflict (action_key) do update set dismissed_by = excluded.dismissed_by,
       dismissed_at = now(), note = excluded.note returning *`,
    [key, req.user.id, b.note || null],
  );
  await logAudit(req, 'owner_action.dismissed', 'owner_action', key, { note: b.note || null });
  res.status(201).json({ dismissal: row });
}));

router.post('/owner-actions/restore', requireAuth, requireCapability(canWrite, 'Only staff can restore an action'), wrap(async (req, res) => {
  const key = String((req.body || {}).action_key || '').trim();
  if (!key) throw new HttpError(400, 'action_key is required');
  await one('delete from owner_action_dismissals where action_key = $1', [key]);
  await logAudit(req, 'owner_action.restored', 'owner_action', key, {});
  res.json({ restored: true, action_key: key });
}));

// ---------------------------------------------------------------- C4 controlled automation (drafts only)

/**
 * The CRM prepares words; a person still sends them. There is no send path in this app on purpose.
 */
export function composeReply({ kind = 'support_reply', caseRow = {}, businessName = '', contactName = '' }) {
  const who = contactName || 'there';
  const subject = caseRow.subject || 'your request';
  const merchant = businessName || 'your account';
  if (kind === 'statement_request') {
    return [
      `Hi ${who},`,
      '',
      `We are closing the books and have not received the ${caseRow.month || 'latest'} processor statement for ${merchant}.`,
      '',
      'Could you send it over as a PDF when you have it? Once it arrives we can reconcile the month and release anything held.',
      '',
      'Thank you,',
      'Merchant Bloom',
    ].join('\n');
  }
  if (kind === 'reminder') {
    return [
      `Hi ${who},`,
      '',
      `A quick reminder on "${subject}". We are still waiting on your side before we can close it out.`,
      '',
      'If it is already handled, ignore this and we will pick it up from the thread.',
      '',
      'Thank you,',
      'Merchant Bloom',
    ].join('\n');
  }
  return [
    `Hi ${who},`,
    '',
    `Thanks for flagging "${subject}". I have it on my desk and will come back to you with the next step today.`,
    '',
    `If anything else looks off on ${merchant}, reply here and I will fold it into the same case.`,
    '',
    'Thank you,',
    'Merchant Bloom',
  ].join('\n');
}

router.get('/reply-drafts', requireAuth, requireCapability(canWrite, 'Only staff can see drafts'), wrap(async (_req, res) => {
  const rows = await many(
    `select d.*, c.subject as case_subject, b.legal_name as business_name, u.email as approved_email
       from reply_drafts d
       left join support_cases c on c.id = d.support_case_id
       left join businesses b on b.id = c.business_id
       left join users u on u.id = d.approved_by
      order by d.created_at desc limit 200`,
  );
  res.json({ drafts: rows, outbound_enabled: false, note: 'Drafts only. The CRM never sends email; a person copies the text out.' });
}));

router.post('/reply-drafts', requireAuth, requireCapability(canWrite, 'Only staff can draft a reply'), wrap(async (req, res) => {
  const b = req.body || {};
  const kind = b.kind || 'support_reply';
  if (!['support_reply', 'reminder', 'statement_request'].includes(kind)) throw new HttpError(400, 'unknown draft kind');
  const caseRow = await one(
    `select c.*, b.legal_name as business_name, ct.name as contact_name, ct.email as contact_email
       from support_cases c
       left join businesses b on b.id = c.business_id
       left join contacts ct on ct.id = c.contact_id
      where c.id = $1`,
    [b.support_case_id || null],
  );
  if (!caseRow) throw new HttpError(404, 'Support case not found');

  const body = composeReply({ kind, caseRow, businessName: caseRow.business_name, contactName: caseRow.contact_name });
  const row = await one(
    `insert into reply_drafts (support_case_id, kind, to_address, subject, body, created_by)
     values ($1,$2,$3,$4,$5,$6) returning *`,
    [caseRow.id, kind, caseRow.contact_email || caseRow.from_email || null,
      kind === 'statement_request' ? `Statement request: ${caseRow.business_name || 'your account'}` : `Re: ${caseRow.subject}`,
      body, req.user.id],
  );
  await logAudit(req, 'draft.created', 'reply_draft', row.id, { note: kind });
  res.status(201).json({ draft: row, outbound_enabled: false });
}));

router.post('/reply-drafts/:id/approve', requireAuth, requireCapability(canWrite, 'Only staff can approve a draft'), wrap(async (req, res) => {
  const draft = await one('select * from reply_drafts where id = $1', [req.params.id]);
  if (!draft) throw new HttpError(404, 'Draft not found');
  if (draft.status !== 'draft') throw new HttpError(409, `This draft is already ${draft.status}`);
  const row = await one(
    `update reply_drafts set status = 'approved', approved_by = $2, approved_at = now() where id = $1 returning *`,
    [draft.id, req.user.id],
  );
  await logAudit(req, 'draft.approved', 'reply_draft', row.id, {});
  res.json({ draft: row, outbound_enabled: false, note: 'Approved for a person to send. The CRM does not send it.' });
}));

router.post('/reply-drafts/:id/discard', requireAuth, requireCapability(canWrite, 'Only staff can discard a draft'), wrap(async (req, res) => {
  const row = await one(
    `update reply_drafts set status = 'discarded' where id = $1 and status <> 'discarded' returning *`,
    [req.params.id],
  );
  if (!row) throw new HttpError(404, 'Draft not found');
  await logAudit(req, 'draft.discarded', 'reply_draft', row.id, {});
  res.json({ draft: row });
}));
