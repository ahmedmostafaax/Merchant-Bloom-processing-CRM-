// Boot-time configuration checks. A pilot that ships a guessable session secret or an unusable vault
// key is worse than one that refuses to start, so the check runs wherever configuration is read:
// importing the app module at all is enough, which covers every entry point and every harness.

const EXAMPLE_SECRETS = new Set([
  'change-me-to-a-long-random-string',
  'change-me',
  'changeme',
  'secret',
  'dev-secret',
  'test-secret-0123456789abcdef',
]);

const PLACEHOLDER = /change[_-]?me|example|placeholder|your[_-]?secret|replace[_-]?me|^secret$|^password$/i;

const ENVIRONMENTS = new Set(['production', 'development', 'test']);

/**
 * The environment this process is running as. Anything unset or unrecognised counts as production,
 * so a forgotten NODE_ENV can only ever make the checks stricter, never weaker.
 */
export function environment(env = process.env) {
  const raw = String(env.NODE_ENV || '').trim().toLowerCase();
  return ENVIRONMENTS.has(raw) ? raw : 'production';
}

export function isProduction(env = process.env) {
  return environment(env) === 'production';
}

/**
 * The serving entry point refuses to guess. The Secure cookie flag, the secret checks and TLS to the
 * database all key off NODE_ENV, so a deployment that forgets to set it stops here with a message
 * that names the variable instead of quietly running with the production protections switched off.
 */
export function assertEnvironment(env = process.env) {
  const raw = String(env.NODE_ENV || '').trim().toLowerCase();
  if (!ENVIRONMENTS.has(raw)) {
    const seen = env.NODE_ENV === undefined ? 'nothing' : `"${env.NODE_ENV}"`;
    throw new Error(`NODE_ENV must be production, development or test (got ${seen}). Refusing to start: Secure cookies, the secret checks and database TLS all key off it.`);
  }
  return raw;
}

/**
 * Production needs 32+ bytes with real variety. Length alone is not enough: 32 "a"s is not a secret.
 * Development and test only need something present, so local work stays easy.
 */
export function assertStrongSecret(env = process.env) {
  const secret = String(env.SESSION_SECRET || '');
  const production = isProduction(env);
  if (!secret) {
    throw new Error('SESSION_SECRET must be set. Generate one with: openssl rand -base64 48');
  }
  if (!production) return { ok: true, strength: 'development' };

  if (EXAMPLE_SECRETS.has(secret) || PLACEHOLDER.test(secret)) {
    throw new Error('SESSION_SECRET is the example value from .env.example. Replace it with a real random secret: openssl rand -base64 48');
  }
  if (Buffer.byteLength(secret, 'utf8') < 32) {
    throw new Error('SESSION_SECRET must be at least 32 bytes in production. Generate one with: openssl rand -base64 48');
  }
  if (new Set(secret).size < 12) {
    throw new Error('SESSION_SECRET does not look random enough: it repeats too few distinct characters. Generate one with: openssl rand -base64 48');
  }
  return { ok: true, strength: 'production' };
}

/**
 * The vault key encrypts identity, tax and bank files. In production it must be present and be
 * exactly 32 bytes of base64, otherwise the first vault write would fail at the worst moment.
 */
export function assertVaultKey(env = process.env) {
  const key = String(env.VAULT_KEY || '');
  const production = isProduction(env);
  if (!key) {
    if (!production) return { ok: true, strength: 'absent' };
    throw new Error('VAULT_KEY must be set in production. Generate one with: openssl rand -base64 32');
  }
  let bytes = 0;
  try {
    bytes = Buffer.from(key, 'base64').length;
  } catch {
    bytes = 0;
  }
  const looksBase64 = /^[A-Za-z0-9+/]+={0,2}$/.test(key.trim());
  if (!looksBase64 || bytes !== 32) {
    throw new Error('VAULT_KEY must be base64 of exactly 32 bytes. Generate one with: openssl rand -base64 32');
  }
  return { ok: true, strength: 'valid' };
}

export function assertConfig(env = process.env) {
  assertEnvironment(env);
  assertStrongSecret(env);
  assertVaultKey(env);
  return { ok: true };
}
