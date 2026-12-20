import fs from 'node:fs';

/**
 * TLS to Postgres.
 *
 * The local cluster is plain TCP; a managed database in production is verified against a real
 * certificate chain, so an unsigned certificate or a certificate for another hostname fails the
 * connection instead of being accepted silently.
 *
 * A provider that signs with its own authority needs that authority's certificate:
 *   PGSSL_CA_BASE64  the PEM certificate, base64-encoded (one line, easy to paste into a dashboard)
 *   PGSSL_CA         a path to the PEM file (local work, or a mounted secret)
 * With neither, Node's bundled root store is used. That covers the public authorities the managed
 * providers use, which is why the common case needs no extra configuration.
 *
 * PGSSL=off turns TLS off entirely. It is for a local cluster without TLS, never for a deployment
 * that carries real data.
 */
export function readCa(env = process.env) {
  const inline = String(env.PGSSL_CA_BASE64 || '').trim();
  if (inline) {
    const pem = Buffer.from(inline, 'base64').toString('utf8');
    if (!pem.includes('BEGIN CERTIFICATE')) {
      throw new Error('PGSSL_CA_BASE64 does not decode to a PEM certificate: expected base64 of a -----BEGIN CERTIFICATE----- block');
    }
    return pem;
  }
  const file = String(env.PGSSL_CA || '').trim();
  if (file) {
    const pem = fs.readFileSync(file, 'utf8');
    if (!pem.includes('BEGIN CERTIFICATE')) throw new Error(`PGSSL_CA (${file}) does not contain a PEM certificate`);
    return pem;
  }
  return null;
}

/** The `ssl` option for a pg Pool or Client, decided in one place from the environment. */
export function sslConfig(env = process.env) {
  if (env.PGSSL === 'off') return false;
  if (env.NODE_ENV !== 'production') return false;
  const ca = readCa(env);
  return ca ? { rejectUnauthorized: true, ca } : { rejectUnauthorized: true };
}
