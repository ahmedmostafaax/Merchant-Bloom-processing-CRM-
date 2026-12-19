import { one } from './db.js';

/** Append an audit record. Never throws into the request path. */
export async function logAudit(req, action, entityType = null, entityId = null, extra = {}) {
  const user = req.user || {};
  const before = extra.before === undefined ? null : JSON.stringify(extra.before);
  const after = extra.after === undefined ? null : JSON.stringify(extra.after);
  try {
    await one(
      `insert into audit_log (actor_user_id, actor_email, actor_role, action, entity_type, entity_id, before, after, ip, user_agent, note)
       values ($1,$2,$3,$4,$5,$6,$7::jsonb,$8::jsonb,$9,$10,$11) returning id`,
      [user.id || null, user.email || null, user.role || null, action, entityType, entityId === null ? null : String(entityId),
        before, after, req.clientIp || req.ip || null, req.headers['user-agent'] || null, extra.note || null],
    );
  } catch (err) {
    console.error('audit failed', action, err.message);
  }
}
