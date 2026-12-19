import crypto from 'node:crypto';

// Identity, tax and bank files are encrypted before they ever reach the database.
// The key never lives in the repository: VAULT_KEY is a base64 32-byte key set in the host env.

function key() {
  const raw = process.env.VAULT_KEY || '';
  const buf = Buffer.from(raw, 'base64');
  if (buf.length !== 32) {
    throw new Error('VAULT_KEY must be a base64-encoded 32-byte key (openssl rand -base64 32)');
  }
  return buf;
}

export function encryptBuffer(plain) {
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', key(), iv);
  const ciphertext = Buffer.concat([cipher.update(plain), cipher.final()]);
  return { iv, tag: cipher.getAuthTag(), ciphertext, sha256: crypto.createHash('sha256').update(plain).digest('hex') };
}

export function decryptBuffer({ iv, tag, ciphertext }) {
  const decipher = crypto.createDecipheriv('aes-256-gcm', key(), iv);
  decipher.setAuthTag(tag);
  return Buffer.concat([decipher.update(ciphertext), decipher.final()]);
}
