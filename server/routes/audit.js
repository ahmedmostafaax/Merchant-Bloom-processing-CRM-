import express from 'express';
import { many } from '../db.js';
import { requireAuth, requireCapability, wrap } from '../http.js';
import { can } from '../rbac.js';

const router = express.Router();

router.get('/', requireAuth, requireCapability(can.viewAudit, 'Only the owner can read the audit log'), wrap(async (req, res) => {
  const limit = Math.min(Number(req.query.limit) || 100, 500);
  const params = [limit];
  let filter = '';
  if (req.query.action) {
    params.push(`${req.query.action}%`);
    filter = `where action like $${params.length}`;
  }
  const rows = await many(
    `select id, at, actor_email, actor_role, action, entity_type, entity_id, before, after, ip, note
       from audit_log ${filter} order by id desc limit $1`,
    params,
  );
  res.json({ entries: rows });
}));

export default router;
