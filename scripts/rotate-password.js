// Rotate one account's password, for an operator who has the database URL but no shell on the server
// (a laptop against the managed database, or a Render shell).
//
//   NEW_PASSWORD='choose-one-here' node scripts/rotate-password.js owner@merchantbloom.test
//
// The password comes from the environment, never from the command line, so it does not land in shell
// history or in a process list. Every session for the account is revoked at the same time: the token
// carries a session epoch and bumping it signs every device out.

import { one, pool } from '../server/db.js';
import { hashPassword } from '../server/auth.js';

const email = String(process.argv[2] || '').trim().toLowerCase();
const password = String(process.env.NEW_PASSWORD || '');

if (!email) {
  console.error('usage: NEW_PASSWORD=... node scripts/rotate-password.js <email>');
  process.exit(2);
}
if (password.length < 12) {
  console.error('NEW_PASSWORD must be at least 12 characters, the same rule every account gets.');
  process.exit(2);
}

const user = await one('select id, email, role from users where lower(email) = $1', [email]);
if (!user) {
  console.error(`no account for ${email}`);
  await pool.end();
  process.exit(1);
}

await one('update users set password_hash = $1, session_epoch = session_epoch + 1 where id = $2 returning id', [
  hashPassword(password),
  user.id,
]);

// The password is never printed: whoever ran this already has it.
console.log(JSON.stringify({ rotated: user.email, role: user.role, at: new Date().toISOString(), sessions_revoked: true }));
await pool.end();
