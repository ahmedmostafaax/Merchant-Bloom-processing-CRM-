// Break-glass: clear an account's MFA from the server when no owner can sign in.
// Usage: node scripts/mfa-reset.js owner@example.com
import { pool, one } from '../server/db.js';

const email = String(process.argv[2] || '').trim().toLowerCase();
if (!email) {
  console.error('Usage: node scripts/mfa-reset.js <email>');
  process.exit(1);
}
const user = await one('select id, email from users where lower(email) = $1', [email]);
if (!user) {
  console.error(`No user with email ${email}`);
  process.exit(1);
}
await one(
  `update users set mfa_enabled = false, mfa_secret = null, mfa_last_counter = null,
          session_epoch = session_epoch + 1 where id = $1`,
  [user.id],
);
await one(
  `insert into audit_log (actor_email, actor_role, action, entity_type, entity_id, note)
   values ('break-glass','SYSTEM','user.mfa_reset','user',$1,'cleared from the server with scripts/mfa-reset.js')`,
  [user.id],
);
console.log(`MFA cleared for ${email}. Sign in with the password and enrol again.`);
await pool.end();
