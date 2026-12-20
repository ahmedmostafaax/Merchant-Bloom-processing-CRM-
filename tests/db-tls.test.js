import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { sslConfig, readCa } from '../server/lib/pg-tls.js';

const ROOT = path.resolve(import.meta.dirname, '..');
const PEM = '-----BEGIN CERTIFICATE-----\nMIIBfake\n-----END CERTIFICATE-----\n';

test('database TLS in production is verified', async (t) => {
  await t.test('the certificate is checked, not waved through', () => {
    const ssl = sslConfig({ NODE_ENV: 'production' });
    assert.equal(ssl.rejectUnauthorized, true);
    assert.equal(ssl.ca, undefined, 'no CA supplied: Node\'s bundled roots are used');
  });

  await t.test('a private authority can be supplied inline', () => {
    const ssl = sslConfig({ NODE_ENV: 'production', PGSSL_CA_BASE64: Buffer.from(PEM).toString('base64') });
    assert.equal(ssl.rejectUnauthorized, true);
    assert.equal(ssl.ca, PEM);
  });

  await t.test('a private authority can be supplied as a file', () => {
    const file = path.join(os.tmpdir(), `mb-ca-${process.pid}.pem`);
    fs.writeFileSync(file, PEM);
    try {
      assert.equal(sslConfig({ NODE_ENV: 'production', PGSSL_CA: file }).ca, PEM);
      assert.equal(readCa({ PGSSL_CA: file }), PEM);
    } finally {
      fs.unlinkSync(file);
    }
  });

  await t.test('a value that is not a certificate is refused at boot, not at the first query', () => {
    assert.throws(() => sslConfig({ NODE_ENV: 'production', PGSSL_CA_BASE64: Buffer.from('not a cert').toString('base64') }), /does not decode to a PEM certificate/);
    assert.throws(() => sslConfig({ NODE_ENV: 'production', PGSSL_CA: '/nonexistent/ca.pem' }), /ENOENT|no such file/i);
  });

  await t.test('local work stays plain TCP, and PGSSL=off is still honoured', () => {
    assert.equal(sslConfig({ NODE_ENV: 'development' }), false);
    assert.equal(sslConfig({ NODE_ENV: 'test' }), false);
    assert.equal(sslConfig({ NODE_ENV: 'production', PGSSL: 'off' }), false);
  });

  await t.test('the pool cannot quietly go back to accepting any certificate', () => {
    const source = fs.readFileSync(path.join(ROOT, 'server/db.js'), 'utf8');
    assert.ok(!/rejectUnauthorized\s*:\s*false/.test(source), 'server/db.js must not disable certificate verification');
    assert.match(source, /ssl:\s*sslConfig\(\)/, 'the pool takes its ssl option from the one place that decides it');
  });
});
