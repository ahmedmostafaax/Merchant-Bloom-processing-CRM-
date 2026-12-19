import express from 'express';
import { many, one } from '../db.js';
import { requireAuth, requireCapability, HttpError, wrap } from '../http.js';
import { logAudit } from '../audit.js';
import { can } from '../rbac.js';
import { hashPassword, generateTotpSecret } from '../auth.js';

const router = express.Router();

router.get('/', requireAuth, requireCapability(can.manageUsers, 'Only the owner can manage users'), wrap(async (_req, res) => {
  const rows = await many(
    `select u.id, u.email, u.name, u.role, u.status, u.mfa_enabled, u.last_login_at, u.created_at,
            p.name as partner_name, p.code as partner_code
       from users u left join partners p on p.id = u.partner_id
      order by u.role, u.email`,
  );
  res.json({ users: rows });
}));

router.post('/', requireAuth, requireCapability(can.manageUsers, 'Only the owner can manage users'), wrap(async (req, res) => {
  const b = req.body || {};
  const role = String(b.role || '').toUpperCase();
  if (!['OWNER', 'EDITOR', 'ISO', 'REFERRAL'].includes(role)) throw new HttpError(400, 'role must be OWNER, EDITOR, ISO or REFERRAL');
  if (!b.email || !b.password) throw new HttpError(400, 'email and password are required');
  if (String(b.password).length < 12) throw new HttpError(400, 'Password must be at least 12 characters');
  if ((role === 'ISO' || role === 'REFERRAL') && !b.partner_id) throw new HttpError(400, 'partner_id is required for ISO and referral users');
  if ((role === 'OWNER' || role === 'EDITOR') && b.partner_id) throw new HttpError(400, 'Staff users cannot be tied to a partner');

  const row = await one(
    `insert into users (email, name, role, partner_id, password_hash, mfa_secret)
     values ($1,$2,$3,$4,$5,$6) returning id, email, name, role, partner_id, status`,
    [String(b.email).trim().toLowerCase(), String(b.name || b.email).trim(), role, b.partner_id || null,
      hashPassword(String(b.password)), b.mfa_required ? generateTotpSecret() : null],
  );
  await logAudit(req, 'user.created', 'user', row.id, { after: row });
  res.status(201).json({ user: row });
}));

// Access revocation: bumping session_epoch kills every existing session immediately.
router.post('/:id/revoke', requireAuth, requireCapability(can.manageUsers, 'Only the owner can revoke access'), wrap(async (req, res) => {
  if (req.params.id === req.user.id) throw new HttpError(400, 'You cannot revoke your own access');
  const before = await one('select id, email, status, session_epoch from users where id = $1', [req.params.id]);
  if (!before) throw new HttpError(404, 'User not found');
  const row = await one(
    `update users set status = 'revoked', session_epoch = session_epoch + 1 where id = $1
     returning id, email, status, session_epoch`,
    [req.params.id],
  );
  await logAudit(req, 'user.revoked', 'user', req.params.id, { before, after: row });
  res.json({ user: row });
}));

router.post('/:id/restore', requireAuth, requireCapability(can.manageUsers, 'Only the owner can restore access'), wrap(async (req, res) => {
  const before = await one('select id, email, status, session_epoch from users where id = $1', [req.params.id]);
  if (!before) throw new HttpError(404, 'User not found');
  const row = await one(
    `update users set status = 'active', session_epoch = session_epoch + 1 where id = $1
     returning id, email, status, session_epoch`,
    [req.params.id],
  );
  await logAudit(req, 'user.restored', 'user', req.params.id, { before, after: row });
  res.json({ user: row });
}));

/**
 * Break-glass for a lost authenticator: an owner clears another user's MFA so they can enrol again.
 * It is audited, and the affected user must set it up again on next sign-in.
 */
router.post('/:id/mfa-reset', requireAuth, requireCapability(can.manageUsers, 'Only the owner can reset MFA'), wrap(async (req, res) => {
  if (req.params.id === req.user.id) {
    throw new HttpError(400, 'You cannot reset your own MFA here. Ask another owner, or use scripts/mfa-reset.js on the server.');
  }
  const before = await one('select id, email, mfa_enabled from users where id = $1', [req.params.id]);
  if (!before) throw new HttpError(404, 'User not found');
  const row = await one(
    `update users set mfa_enabled = false, mfa_secret = null, mfa_last_counter = null,
            session_epoch = session_epoch + 1
      where id = $1 returning id, email, mfa_enabled`,
    [req.params.id],
  );
  await logAudit(req, 'user.mfa_reset', 'user', req.params.id, { before, after: row, note: 'owner reset, sessions revoked' });
  res.json({ user: row, note: 'MFA cleared. The user enrols again after signing in with their password.' });
}));

router.post('/:id/reset-password', requireAuth, requireCapability(can.manageUsers, 'Only the owner can reset passwords'), wrap(async (req, res) => {
  const password = String(req.body?.password || '');
  if (password.length < 12) throw new HttpError(400, 'Password must be at least 12 characters');
  const row = await one(
    `update users set password_hash = $1, session_epoch = session_epoch + 1 where id = $2 returning id, email`,
    [hashPassword(password), req.params.id],
  );
  if (!row) throw new HttpError(404, 'User not found');
  await logAudit(req, 'user.password_reset', 'user', req.params.id);
  res.json({ ok: true, user: row });
}));

export default router;
