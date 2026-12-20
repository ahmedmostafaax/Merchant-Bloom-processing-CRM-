// Pre-deploy check for database TLS.
//
// Run this with the deployment's own environment before the server is switched over:
//
//   NODE_ENV=production DATABASE_URL='postgres://...' node scripts/check-db-tls.js
//
// It connects exactly the way server/db.js will, reports whether the connection was encrypted and
// whether the certificate was verified, and names the fix when verification fails. Nothing is
// written; the check is a single SELECT.

import pg from 'pg';
import { sslConfig } from '../server/lib/pg-tls.js';

const url = String(process.env.DATABASE_URL || '');
if (!url) {
  console.error('DATABASE_URL is required.');
  process.exit(2);
}

let ssl;
try {
  ssl = sslConfig();
} catch (err) {
  console.error(`configuration: ${err.message}`);
  process.exit(2);
}

const client = new pg.Client({ connectionString: url, ssl, connectionTimeoutMillis: 15000 });

try {
  await client.connect();
  const { rows } = await client.query(
    `select s.ssl, s.version, current_database() as db, version() as server
       from pg_stat_ssl s where s.pid = pg_backend_pid()`,
  );
  const row = rows[0] || {};
  const report = {
    encrypted: row.ssl === true,
    verified: Boolean(ssl && ssl.rejectUnauthorized === true),
    ca: ssl && ssl.ca ? 'supplied (PGSSL_CA or PGSSL_CA_BASE64)' : 'node default roots',
    database: row.db || null,
    server: row.version ? String(row.server || '').split(' ').slice(0, 2).join(' ') : null,
  };
  console.log(JSON.stringify(report, null, 2));
  if (!report.encrypted) {
    console.log('warning: this connection is not encrypted. Set PGSSL_CA* if the server has TLS, or keep PGSSL=off knowingly.');
  }
  await client.end();
  process.exit(0);
} catch (err) {
  const code = err.code || '';
  const message = String(err.message || err);
  console.error(`connection failed: ${code ? `${code} ` : ''}${message}`);
  if (/self[- ]signed|unable to verify|self_signed_cert|UNABLE_TO_VERIFY/i.test(message)) {
    console.error('The certificate chain is not trusted by Node. Get the provider\'s CA certificate and set PGSSL_CA_BASE64 (base64 of the PEM) or PGSSL_CA (a file path), then run this again.');
  } else if (/does not support ssl|no pg_hba|server does not support/i.test(message)) {
    console.error('The server does not accept TLS. For a local cluster that is expected: set PGSSL=off locally only.');
  } else if (/timeout|ETIMEDOUT|ENOTFOUND|ECONNREFUSED/i.test(message)) {
    console.error('The host could not be reached. Check the host and port in DATABASE_URL and that this machine may reach it.');
  }
  process.exit(1);
}
