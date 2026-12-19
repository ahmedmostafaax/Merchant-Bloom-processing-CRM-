import { one } from './db.js';
import { parseCookies, verifySession, SESSION_COOKIE } from './auth.js';

export class HttpError extends Error {
  constructor(status, message, details) {
    super(message);
    this.status = status;
    this.details = details;
    // Deliberate errors keep their message in the response; unexpected ones are masked.
    this.expose = true;
  }
}

/** Load the signed-in user from the session cookie and enforce revocation. */
export async function attachUser(req, _res, next) {
  try {
    const cookies = parseCookies(req.headers.cookie);
    const token = cookies[SESSION_COOKIE];
    if (!token) return next();
    const payload = verifySession(token);
    if (!payload) return next();
    const user = await one(
      `select id, email, name, role, partner_id, status, session_epoch, mfa_enabled
         from users where id = $1`,
      [payload.sub],
    );
    if (!user) return next();
    if (user.status !== 'active') return next();
    if (Number(payload.epoch) !== Number(user.session_epoch)) return next();
    req.user = user;
    return next();
  } catch (err) {
    return next(err);
  }
}

export function requireAuth(req, _res, next) {
  if (!req.user) return next(new HttpError(401, 'Sign in required'));
  return next();
}

export function requireCapability(fn, message = 'Not allowed for your role') {
  return (req, _res, next) => {
    if (!req.user) return next(new HttpError(401, 'Sign in required'));
    if (!fn(req.user)) return next(new HttpError(403, message));
    return next();
  };
}

/** Wrap an async route handler so rejections reach the error middleware. */
export function wrap(fn) {
  return (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);
}
