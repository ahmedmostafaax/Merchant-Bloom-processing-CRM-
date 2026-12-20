import express from 'express';
import { one, many } from '../db.js';
import { HttpError, requireAuth } from '../http.js';
import {
  verifyPassword, hashPassword, signSession, sessionCookie, clearSessionCookie, verifyTotp, totpMatchCounter,
  generateTotpSecret, totpCode,
} from '../auth.js';
import { logAudit } from '../audit.js';

const router = express.Router();

// An email that does not exist must cost the same as one that does: the hash is verified against this
// value instead of being skipped, so the response time does not reveal which addresses have accounts.
const UNKNOWN_EMAIL_HASH = hashPassword('unknown-email-timing-equaliser');

// Per-account and per-network limits on *wrong* guesses. A correct password is never blocked by a
// counter, so an attacker cannot lock the owner out of their own account by guessing at it.
const MAX_FAILS = 10;
const MAX_IP_FAILS = 30;
// A budget across every bucket, so changing a header cannot mint fresh allowance.
const MAX_TOTAL_FAILS = 200;
const WINDOW_MIN = 15;

/**
 * The budget across every bucket, so changing a header cannot mint fresh allowance. It is counted
 * from the login_attempts table rather than from an array in this process: with two instances an
 * in-memory counter would hand an attacker the allowance twice, and a restart would hand it over
 * again.
 */
async function globalFailureCount() {
  const row = await one(
    `select count(*)::int as n from login_attempts
      where ok = false and at > now() - ($1 || ' minutes')::interval`,
    [WINDOW_MIN],
  );
  return row.n;
}

async function recordFailure(email, ip, reason) {
  await one('insert into login_attempts (email, ok, ip, reason) values ($1,false,$2,$3)', [email, ip, reason]);
}

router.post('/login', async (req, res, next) => {
  try {
    const email = String(req.body?.email || '').trim().toLowerCase();
    const password = String(req.body?.password || '');
    const totp = String(req.body?.totp || '');
    if (!email || !password) throw new HttpError(400, 'Email and password are required');

    // Misses only count since the last successful sign-in, so a correct password resets the counter
    // while the history of attempts stays in the table for the owner to read.
    const [accountFails, ipFails] = await Promise.all([
      one(`select count(*)::int as n from login_attempts
            where email = $1 and ok = false and at > now() - ($2 || ' minutes')::interval
              and at > coalesce((select max(at) from login_attempts where email = $1 and ok = true), 'epoch'::timestamptz)`,
        [email, WINDOW_MIN]),
      one(`select count(*)::int as n from login_attempts
            where ip = $1 and ok = false and at > now() - ($2 || ' minutes')::interval
              and at > coalesce((select max(at) from login_attempts where ip = $1 and ok = true), 'epoch'::timestamptz)`,
        [req.clientIp, WINDOW_MIN]),
    ]);

    const user = await one(
      `select u.*, p.name as partner_name, p.code as partner_code
         from users u left join partners p on p.id = u.partner_id
        where lower(u.email) = $1`,
      [email],
    );
    const okPassword = verifyPassword(password, user ? user.password_hash : UNKNOWN_EMAIL_HASH);

    if (!okPassword) {
      if (await globalFailureCount() >= MAX_TOTAL_FAILS) {
        throw new HttpError(429, 'Too many failed sign-in attempts on this server. Try again in 15 minutes.');
      }
      if (ipFails.n >= MAX_IP_FAILS) {
        throw new HttpError(429, 'Too many failed sign-in attempts from this network. Try again in 15 minutes.');
      }
      if (accountFails.n >= MAX_FAILS) {
        throw new HttpError(429, 'Too many failed sign-in attempts for this account. Try again in 15 minutes.');
      }
      await recordFailure(email, req.clientIp, user ? 'bad password' : 'unknown email');
      throw new HttpError(401, 'Email or password is incorrect');
    }

    if (user.status !== 'active') {
      await recordFailure(email, req.clientIp, 'account revoked');
      throw new HttpError(403, 'This account has been revoked. Contact the owner.');
    }

    if (user.mfa_enabled) {
      if (!totp) throw new HttpError(401, 'mfa_required', { mfa: true });
      const counter = totpMatchCounter(user.mfa_secret, totp);
      if (counter === null) {
        await recordFailure(email, req.clientIp, 'bad mfa code');
        throw new HttpError(401, 'Authenticator code is not valid', { mfa: true });
      }
      if (user.mfa_last_counter !== null && user.mfa_last_counter !== undefined && counter <= Number(user.mfa_last_counter)) {
        await recordFailure(email, req.clientIp, 'replayed mfa code');
        throw new HttpError(401, 'That authenticator code has already been used. Wait for the next one.', { mfa: true });
      }
      await one('update users set mfa_last_counter = $1 where id = $2', [counter, user.id]);
    }

    // A correct password plus a valid code resets the miss counter for this account (the rows stay).
    await one('insert into login_attempts (email, ok, ip, reason) values ($1,true,$2,$3)', [email, req.clientIp, 'ok']);
    await one('update users set last_login_at = now() where id = $1', [user.id]);

    const token = signSession({ sub: user.id, role: user.role, partner_id: user.partner_id, epoch: user.session_epoch });
    res.setHeader('Set-Cookie', sessionCookie(token));
    req.user = user;
    await logAudit(req, 'auth.login', 'user', user.id);
    res.json({
      user: {
        id: user.id, email: user.email, name: user.name, role: user.role,
        partner_id: user.partner_id, partner_name: user.partner_name, partner_code: user.partner_code,
        mfa_enabled: user.mfa_enabled,
      },
    });
  } catch (err) { next(err); }
});

/** Signing out revokes the session on the server, not just the cookie in this browser. */
router.post('/logout', requireAuth, async (req, res, next) => {
  try {
    await one('update users set session_epoch = session_epoch + 1 where id = $1', [req.user.id]);
    await logAudit(req, 'auth.logout', 'user', req.user.id, { note: 'session revoked' });
    res.setHeader('Set-Cookie', clearSessionCookie());
    res.json({ ok: true });
  } catch (err) { next(err); }
});

router.get('/me', requireAuth, (req, res) => {
  res.json({
    user: {
      id: req.user.id, email: req.user.email, name: req.user.name, role: req.user.role,
      partner_id: req.user.partner_id, mfa_enabled: req.user.mfa_enabled,
    },
  });
});

// --- MFA enrollment (self-service) ---

/**
 * Start enrollment. This only issues a new secret while MFA is off: an enabled account cannot be
 * switched off by calling this endpoint, and no code is ever returned to the caller.
 */
router.post('/mfa/start', requireAuth, async (req, res, next) => {
  try {
    const row = await one('select mfa_enabled from users where id = $1', [req.user.id]);
    if (row?.mfa_enabled) {
      throw new HttpError(409, 'MFA is already enabled. Disable it first with your password and a current code.');
    }
    const secret = generateTotpSecret();
    await one('update users set mfa_secret = $1, mfa_enabled = false, mfa_last_counter = null where id = $2', [secret, req.user.id]);
    await logAudit(req, 'user.mfa_started', 'user', req.user.id);
    res.json({
      secret,
      otpauth: `otpauth://totp/MerchantBloom:${encodeURIComponent(req.user.email)}?secret=${secret}&issuer=MerchantBloom`,
    });
  } catch (err) { next(err); }
});

router.post('/mfa/enable', requireAuth, async (req, res, next) => {
  try {
    const code = String(req.body?.code || '');
    const row = await one('select mfa_secret from users where id = $1', [req.user.id]);
    if (!row?.mfa_secret) throw new HttpError(400, 'Start MFA enrollment first');
    if (!verifyTotp(row.mfa_secret, code)) throw new HttpError(400, 'Code is not valid');
    await one('update users set mfa_enabled = true, mfa_last_counter = null where id = $1', [req.user.id]);
    await logAudit(req, 'user.mfa_enabled', 'user', req.user.id);
    res.json({ ok: true, mfa_enabled: true });
  } catch (err) { next(err); }
});

/** Turning MFA off needs the password and a current code, and it is written to the audit log. */
router.post('/mfa/disable', requireAuth, async (req, res, next) => {
  try {
    if (req.user.role === 'OWNER') throw new HttpError(400, 'The owner account cannot disable MFA once enabled');
    const password = String(req.body?.password || '');
    const code = String(req.body?.code || '');
    const row = await one('select password_hash, mfa_secret, mfa_enabled from users where id = $1', [req.user.id]);
    if (!row?.mfa_enabled) throw new HttpError(400, 'MFA is not enabled on this account');
    if (!password) throw new HttpError(400, 'Your current password is required to turn MFA off');
    if (!verifyPassword(password, row.password_hash)) throw new HttpError(401, 'Password is incorrect');
    if (!code) throw new HttpError(400, 'A current authenticator code is required to turn MFA off');
    if (!verifyTotp(row.mfa_secret, code)) throw new HttpError(401, 'Authenticator code is not valid');

    await one('update users set mfa_enabled = false, mfa_secret = null, mfa_last_counter = null where id = $1', [req.user.id]);
    await logAudit(req, 'user.mfa_disabled', 'user', req.user.id, { note: 'password and code verified' });
    res.json({ ok: true, mfa_enabled: false });
  } catch (err) { next(err); }
});

router.get('/login-attempts', requireAuth, async (req, res, next) => {
  try {
    if (req.user.role !== 'OWNER') throw new HttpError(403, 'Owner only');
    const rows = await many('select at, email, ok, ip, reason from login_attempts order by at desc limit 50');
    res.json({ attempts: rows });
  } catch (err) { next(err); }
});

export default router;
