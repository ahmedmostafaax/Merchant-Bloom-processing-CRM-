#!/usr/bin/env node
// Re-encrypt every stored secure document under a new VAULT_KEY.
//
//   VAULT_KEY_OLD=<current> VAULT_KEY=<new> DATABASE_URL=postgres://... node scripts/rotate-vault-key.js
//
// The old key must stay in the environment until this finishes and a document has been opened once.
// A document that opens with neither key stops the run before anything is written, so a wrong old key
// cannot destroy data. Re-running is safe: rows already under the new key are left alone.
import { pool, one, many } from '../server/db.js';
import { encryptBuffer, decryptBuffer } from '../server/domain/securestore.js';

const oldKey = process.env.VAULT_KEY_OLD;
const newKey = process.env.VAULT_KEY;
if (!oldKey || !newKey) {
  console.error('Set VAULT_KEY_OLD (the key in use now) and VAULT_KEY (the key to move to).');
  process.exit(1);
}
if (oldKey === newKey) {
  console.error('VAULT_KEY_OLD and VAULT_KEY are the same value; nothing to rotate.');
  process.exit(1);
}

function withKey(key, fn) {
  process.env.VAULT_KEY = key;
  return fn();
}

const rows = await many('select id, name, iv, tag, ciphertext from secure_documents order by id');
console.log(`${rows.length} document(s) found`);

let moved = 0;
let already = 0;
for (const row of rows) {
  let plain;
  let needsRotation = false;
  try {
    plain = withKey(newKey, () => decryptBuffer(row));
  } catch {
    try {
      plain = withKey(oldKey, () => decryptBuffer(row));
      needsRotation = true;
    } catch {
      console.error(`Document ${row.id} (${row.name}) opens with neither key. Nothing was written for it.`);
      process.env.VAULT_KEY = newKey;
      await pool.end();
      process.exit(1);
    }
  }
  if (!needsRotation) { already += 1; continue; }
  const enc = withKey(newKey, () => encryptBuffer(plain));
  await one(
    'update secure_documents set iv = $2, tag = $3, ciphertext = $4, sha256 = $5 where id = $1',
    [row.id, enc.iv, enc.tag, enc.ciphertext, enc.sha256],
  );
  moved += 1;
}

process.env.VAULT_KEY = newKey;
console.log(`Rotated ${moved} document(s); ${already} were already under the new key.`);
console.log('Keep VAULT_KEY_OLD in the password manager until a pre-rotation backup can no longer be restored.');
await pool.end();
