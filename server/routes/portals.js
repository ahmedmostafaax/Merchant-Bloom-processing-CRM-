import crypto from 'node:crypto';
import express from 'express';
import { many, one } from '../db.js';
import { HttpError, requireAuth, requireCapability, wrap } from '../http.js';
import { logAudit } from '../audit.js';
import { mailer } from '../adapters/email/index.js';

const router = express.Router();
const publicRouter = express.Router();
const canWrite = (u) => u.role === 'OWNER' || u.role === 'EDITOR';

const DEFAULT_SCOPES = { merchant: ['statements'], partner_lead: ['lead_submit'] };

// The lead form is the one public write in the app, so it gets its own small limiter per link and IP.
// It is counted in Postgres: an in-memory counter would give a second instance its own allowance and
// forget everything on restart.
const LEAD_MAX = 5;
const LEAD_WINDOW_MS = 10 * 60 * 1000;

/**
 * Count the window, record this hit and prune what has aged out, in one statement. The count is taken
 * from the snapshot before the insert, so it is the number of hits before this one.
 */
async function overBucket(key, max) {
  const row = await one(
    `with prior as (
       select count(*)::int as n from rate_limit_hits
        where bucket = $1 and at > now() - ($2 || ' seconds')::interval
     ), hit as (
       insert into rate_limit_hits (bucket) values ($1) returning 1
     ), pruned as (
       delete from rate_limit_hits where at < now() - interval '1 hour' returning 1
     )
     select prior.n as n from prior`,
    [key, Math.round(LEAD_WINDOW_MS / 1000)],
  );
  return row.n + 1 > max;
}

// Three buckets: this link and address, this link overall, and the server overall. Rotating a header
// or moving between links cannot mint fresh allowance, because the address comes from the socket.
async function overLeadLimit(linkId, clientIp) {
  if (await overBucket(`ip:${linkId}:${clientIp}`, LEAD_MAX)) return true;
  if (await overBucket(`link:${linkId}`, LEAD_MAX * 4)) return true;
  return overBucket('all', LEAD_MAX * 12);
}

async function loadLink(token) {
  const link = await one('select * from portal_links where token = $1', [String(token || '')]);
  if (!link) throw new HttpError(404, 'This link is not valid');
  if (link.revoked_at) throw new HttpError(410, 'This link was revoked');
  if (link.expires_at && new Date(link.expires_at).getTime() < Date.now()) throw new HttpError(410, 'This link has expired');
  return link;
}

function hasScope(link, scope) {
  return Array.isArray(link.scopes) && link.scopes.includes(scope);
}

// Anonymous visits are cheap to make, so the log is bounded: the newest EVENT_CAP rows per link are
// kept, and anything older than EVENT_DAYS is dropped. Nothing a person needs lives only here.
const EVENT_CAP = 200;
const EVENT_DAYS = 180;

export async function prunePortalEvents(linkId = null) {
  if (linkId) {
    await one(
      `delete from portal_events where portal_link_id = $1 and id not in
         (select id from portal_events where portal_link_id = $1 order by at desc, id desc limit $2)`,
      [linkId, EVENT_CAP],
    );
  }
  await one(`delete from portal_events where at < now() - ($1 || ' days')::interval`, [String(EVENT_DAYS)]);
}

async function logEvent(link, action, detail) {
  await one(
    `insert into portal_events (portal_link_id, action, detail) values ($1,$2,$3) returning id`,
    [link ? link.id : null, action, detail || null],
  );
  if (link) await prunePortalEvents(link.id);
}

/** Everything a merchant portal shows is scoped to that one business. */
router.get('/merchants/:token', requireAuth, requireCapability(canWrite, 'Only staff can preview a merchant portal'), wrap(async (req, res) => {
  const link = await loadLink(req.params.token);
  res.json({ link: { id: link.id, kind: link.kind, scopes: link.scopes, business_id: link.business_id } });
}));

router.get('/', requireAuth, requireCapability(canWrite, 'Only staff can manage portals'), wrap(async (_req, res) => {
  const links = await many(
    `select pl.*, b.legal_name as business_name, p.name as partner_name,
            (select count(*)::int from portal_events e where e.portal_link_id = pl.id) as events
       from portal_links pl
       left join businesses b on b.id = pl.business_id
       left join partners p on p.id = pl.partner_id
      order by pl.created_at desc limit 200`,
  );
  res.json({
    links: links.map((l) => ({
      ...l,
      url_path: `/portal/${l.token}`,
      state: l.revoked_at ? 'revoked' : l.expires_at && new Date(l.expires_at).getTime() < Date.now() ? 'expired' : 'active',
    })),
    scopes: DEFAULT_SCOPES,
  });
}));

router.post('/', requireAuth, requireCapability(canWrite, 'Only staff can create a portal link'), wrap(async (req, res) => {
  const b = req.body || {};
  if (!['merchant', 'partner_lead'].includes(b.kind)) throw new HttpError(400, 'kind must be merchant or partner_lead');
  if (b.kind === 'merchant' && !b.business_id) throw new HttpError(400, 'business_id is required for a merchant portal');
  if (b.kind === 'partner_lead' && !b.partner_id) throw new HttpError(400, 'partner_id is required for a partner portal');
  const scopes = Array.isArray(b.scopes) && b.scopes.length ? b.scopes : DEFAULT_SCOPES[b.kind];
  const days = b.expires_in_days === undefined ? 14 : Number(b.expires_in_days);
  if (!Number.isFinite(days) || days <= 0 || days > 365) throw new HttpError(400, 'expires_in_days must be between 1 and 365');

  const token = crypto.randomBytes(18).toString('hex');
  const row = await one(
    `insert into portal_links (token, kind, business_id, partner_id, scopes, expires_at, created_by)
     values ($1,$2,$3,$4,$5, now() + ($6 || ' days')::interval, $7) returning *`,
    [token, b.kind, b.business_id || null, b.partner_id || null, scopes, String(days), req.user.id],
  );
  await logAudit(req, 'portal.created', 'portal_link', row.id, { note: `${b.kind} ${scopes.join('+')}` });

  // Sending the link is a convenience, never a condition: the link exists whether or not an email
  // transport is configured. With the default no-op transport this reports why it did not send.
  const notify = String(b.notify_email || '').trim();
  let notification = null;
  if (notify) {
    const origin = String(process.env.PUBLIC_ORIGIN || '').replace(/\/+$/, '');
    notification = await mailer.send({
      to: notify,
      subject: 'Your Merchant Bloom statements link',
      text: `This link shows your own statements and nothing else:\n${origin}/portal/${row.token}\nIt stops working on ${String(row.expires_at).slice(0, 10)}.`,
    });
    await logAudit(req, 'portal.link_emailed', 'portal_link', row.id, { note: notification.sent ? 'sent' : notification.reason });
  }
  res.status(201).json({ link: row, url_path: `/portal/${row.token}`, ...(notification ? { email: notification } : {}) });
}));

router.post('/:id/revoke', requireAuth, requireCapability(canWrite, 'Only staff can revoke a portal link'), wrap(async (req, res) => {
  const row = await one(
    `update portal_links set revoked_at = now() where id = $1 and revoked_at is null returning *`,
    [req.params.id],
  );
  if (!row) throw new HttpError(404, 'Link not found or already revoked');
  await logEvent(row, 'revoked', `by ${req.user.email}`);
  await logAudit(req, 'portal.revoked', 'portal_link', row.id, {});
  res.json({ link: row });
}));

// ---------------------------------------------------------------- public portal (token only, no session)

publicRouter.get('/:token', wrap(async (req, res) => {
  const link = await loadLink(req.params.token);
  await logEvent(link, 'opened', null);
  if (link.kind === 'merchant') {
    const business = await one('select id, legal_name, dba_name from businesses where id = $1', [link.business_id]);
    return res.json({
      kind: 'merchant',
      business: business ? { name: business.dba_name || business.legal_name } : null,
      scopes: link.scopes,
      expires_at: link.expires_at,
    });
  }
  const partner = await one('select id, name from partners where id = $1', [link.partner_id]);
  return res.json({ kind: 'partner_lead', partner: partner ? { name: partner.name } : null, scopes: link.scopes, expires_at: link.expires_at });
}));

publicRouter.get('/:token/statements', wrap(async (req, res) => {
  const link = await loadLink(req.params.token);
  if (link.kind !== 'merchant' || !hasScope(link, 'statements')) throw new HttpError(403, 'This link cannot see statements');
  const rows = await many(
    `select r.month, count(*)::int as lines, coalesce(sum(r.net_cents),0)::bigint as net_cents
       from residual_lines r
       join processing_accounts pa on pa.id = r.processing_account_id
      where pa.business_id = $1
      group by r.month order by r.month desc limit 24`,
    [link.business_id],
  );
  await logEvent(link, 'statements_viewed', `${rows.length} month(s)`);
  res.json({
    months: rows.map((r) => ({ month: r.month, lines: r.lines, net_cents: Number(r.net_cents) })),
    note: 'Your own statements only. No partner splits or other merchants are shown here.',
  });
}));

publicRouter.get('/:token/documents', wrap(async (req, res) => {
  const link = await loadLink(req.params.token);
  if (link.kind !== 'merchant' || !hasScope(link, 'documents')) throw new HttpError(403, 'This link cannot see documents');
  const rows = await many(
    `select name, mime_type, byte_size, created_at from documents where business_id = $1 order by created_at desc limit 100`,
    [link.business_id],
  );
  await logEvent(link, 'documents_viewed', `${rows.length} document(s)`);
  res.json({ documents: rows });
}));

publicRouter.post('/:token/leads', wrap(async (req, res) => {
  const link = await loadLink(req.params.token);
  if (link.kind !== 'partner_lead' || !hasScope(link, 'lead_submit')) throw new HttpError(403, 'This link cannot submit leads');
  if (await overLeadLimit(link.id, req.clientIp)) throw new HttpError(429, 'Too many leads from this link in a short time. Try again later.');
  const b = req.body || {};
  const name = String(b.business_name || '').trim();
  if (!name) throw new HttpError(400, 'business_name is required');
  const row = await one(
    `insert into leads (business_name, contact_name, email, phone, source, stage, partner_id)
     values ($1,$2,$3,$4,'Partner portal','QUALIFICATION',$5) returning id, business_name, stage, created_at`,
    [name, b.contact_name || null, b.email || null, b.phone || null, link.partner_id],
  );
  await logEvent(link, 'lead_submitted', name);
  res.status(201).json({ lead: row, note: 'Submitted to Merchant Bloom. You will see nothing else on this link.' });
}));

export { publicRouter };
export default router;
