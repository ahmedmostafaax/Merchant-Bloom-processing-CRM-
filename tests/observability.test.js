import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { freshDb, seedDemo, startApp, client, closePool } from './helpers.js';
import { log, safePath } from '../server/lib/log.js';
import { notifyError, errorHookConfigured } from '../server/lib/alerts.js';
import { BUILD } from '../server/lib/build-info.js';

test('the log line is one JSON object and carries no secrets', async (t) => {
  const lines = [];
  const original = process.stdout.write.bind(process.stdout);
  const capture = (chunk) => { lines.push(String(chunk)); return true; };

  await t.test('a field named like a secret is redacted', () => {
    const before = process.env.LOG_LEVEL;
    process.stdout.write = capture;
    try {
      process.env.LOG_LEVEL = 'info'; // the test environment defaults to warn
      log('info', 'sign in', { request_id: 'abc', password: 'hunter2', session_token: 'xyz', email: 'a@b.test' });
    } finally {
      process.env.LOG_LEVEL = before;
      process.stdout.write = original;
    }
    const parsed = JSON.parse(lines[0]);
    assert.equal(parsed.msg, 'sign in');
    assert.equal(parsed.request_id, 'abc');
    assert.equal(parsed.email, 'a@b.test');
    assert.equal(parsed.password, '[redacted]');
    assert.equal(parsed.session_token, '[redacted]');
  });

  await t.test('a portal token never reaches the log', () => {
    assert.equal(safePath('/portal/01c585a71764cd76507545fc09afbf004b66'), '/portal/:token');
    assert.equal(safePath('/api/accounts?token=abc'), '/api/accounts');
    assert.equal(safePath('/api/accounts/dd97ac1d-cf11-4e82-9d0f-96a802a94231'), '/api/accounts/:id');
    assert.equal(safePath('/api/imports'), '/api/imports');
  });

  await t.test('the log level can silence info', () => {
    process.stdout.write = capture;
    const before = process.env.LOG_LEVEL;
    try {
      process.env.LOG_LEVEL = 'warn';
      const count = lines.length;
      log('info', 'should not appear');
      assert.equal(lines.length, count);
    } finally {
      process.env.LOG_LEVEL = before;
      process.stdout.write = original;
    }
  });
});

test('the error hook is inert until it is configured, and posts when it is', async (t) => {
  await t.test('unset means no request at all', async () => {
    assert.equal(errorHookConfigured({}), false);
    const r = await notifyError({ message: 'x' }, {});
    assert.equal(r.sent, false);
    assert.match(r.reason, /not configured/);
  });

  await t.test('a configured hook receives one JSON POST', async () => {
    const received = [];
    const server = http.createServer((req, res) => {
      let body = '';
      req.on('data', (c) => { body += c; });
      req.on('end', () => { received.push({ body: JSON.parse(body), type: req.headers['content-type'] }); res.writeHead(200); res.end('ok'); });
    });
    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    const port = server.address().port;
    try {
      const r = await notifyError(
        { service: 'merchant-bloom', version: '0.1.0', commit: 'abc', environment: 'test', request_id: 'rid-1', status: 500, method: 'GET', path: '/api/x', message: 'boom' },
        { ERROR_WEBHOOK_URL: `http://127.0.0.1:${port}/hook` },
      );
      assert.equal(r.sent, true);
      assert.equal(received.length, 1);
      assert.equal(received[0].type, 'application/json');
      assert.equal(received[0].body.request_id, 'rid-1');
      assert.equal(received[0].body.status, 500);
      assert.match(received[0].body.text, /boom/);
    } finally {
      server.close();
    }
  });

  await t.test('an endpoint that is down does not throw', async () => {
    const r = await notifyError({ message: 'x' }, { ERROR_WEBHOOK_URL: 'http://127.0.0.1:1/hook' });
    assert.equal(r.sent, false);
    assert.ok(r.reason);
  });
});

test('the health endpoint reports the build and the database', async (t) => {
  await freshDb();
  await seedDemo();
  const app = await startApp();
  t.after(async () => { await app.close(); await closePool(); });

  const res = await fetch(`${app.baseUrl}/healthz`, { headers: { 'x-request-id': 'health-check-1' } });
  const body = await res.json();
  assert.equal(res.status, 200);
  assert.equal(body.ok, true);
  assert.equal(body.version, BUILD.version);
  assert.ok(body.commit, 'a commit is reported, even if it is "unknown"');
  assert.equal(body.db.ok, true);
  assert.ok(typeof body.db.ms === 'number');
  assert.equal(body.request_id, 'health-check-1', 'the caller\'s request id is echoed');
  assert.equal(res.headers.get('x-request-id'), 'health-check-1');

  await t.test('an error response carries the request id', async () => {
    const api = client(app.baseUrl);
    const denied = await api.call('/api/accounts', { headers: { 'x-request-id': 'trace-1234' } });
    assert.equal(denied.status, 401);
    assert.equal(denied.json.request_id, 'trace-1234');
  });

  await t.test('a caller cannot forge a log field through the header', async () => {
    const res2 = await fetch(`${app.baseUrl}/healthz`, { headers: { 'x-request-id': 'bad id with spaces' } });
    const body2 = await res2.json();
    assert.notEqual(body2.request_id, 'bad id with spaces');
    assert.match(body2.request_id, /^[0-9a-f-]{36}$/);
  });
});
