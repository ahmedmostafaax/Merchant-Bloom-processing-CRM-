import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import net from 'node:net';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { getPayoutProvider, simulatedProvider } from '../server/adapters/payouts/index.js';
import { getStorage, localStore } from '../server/adapters/storage/index.js';
import { s3Store } from '../server/adapters/storage/s3.js';
import { getMailer, noopMailer, smtpMailer } from '../server/adapters/email/index.js';

const listen = (server) => new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(server.address().port)));

test('the payout provider interface', async (t) => {
  await t.test('the simulated provider is the default and says so', async () => {
    assert.equal(getPayoutProvider({}).name, 'simulated');
    const r = await simulatedProvider.release({ month: '2026-11', partnerId: 'p-1', amountCents: 6096, idempotencyKey: 'p-1:2026-11' });
    assert.equal(r.simulated, true);
    assert.equal(r.status, 'released');
    assert.match(r.reference, /^SIM-2026-11-[0-9a-f]{12}$/);
  });

  await t.test('a retry returns the same reference', async () => {
    const a = await simulatedProvider.release({ month: '2026-11', partnerId: 'p-1', amountCents: 6096, idempotencyKey: 'p-1:2026-11' });
    const b = await simulatedProvider.release({ month: '2026-11', partnerId: 'p-1', amountCents: 6096, idempotencyKey: 'p-1:2026-11' });
    assert.equal(a.reference, b.reference);
  });

  await t.test('an unimplemented provider stops the boot instead of pretending', () => {
    assert.throws(() => getPayoutProvider({ PAYOUT_PROVIDER: 'stripe' }), /not implemented/);
  });
});

test('the storage interface', async (t) => {
  await t.test('local disk reads a file and returns null for a missing one', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mb-doc-'));
    fs.writeFileSync(path.join(dir, 'statement.txt'), 'hello');
    const store = localStore({ DOC_ROOT: dir });
    assert.equal((await store.get('statement.txt')).body, 'hello');
    assert.equal(await store.get('nope.txt'), null);
    // A crafted key cannot walk out of the root.
    assert.equal(await store.get('../etc/passwd'), null);
    fs.rmSync(dir, { recursive: true, force: true });
  });

  await t.test('the default driver is local', () => {
    assert.equal(getStorage({}).name, 'local');
  });

  await t.test('s3 without credentials is inert: no request, no error', async () => {
    let called = false;
    const store = s3Store({ STORAGE_DRIVER: 's3' }, { fetchImpl: async () => { called = true; } });
    assert.equal(store.configured(), false);
    assert.equal(await store.get('statement.txt'), null);
    assert.equal(called, false, 'nothing is sent to a bucket that is not configured');
  });

  await t.test('s3 with credentials signs a GET and returns the body', async () => {
    const seen = [];
    const server = http.createServer((req, res) => {
      seen.push({ url: req.url, headers: req.headers });
      res.writeHead(200, { 'content-type': 'text/plain' });
      res.end('from the bucket');
    });
    const port = await listen(server);
    try {
      const store = s3Store(
        {
          S3_BUCKET: 'mb-docs', S3_REGION: 'eu-west-1', S3_ACCESS_KEY_ID: 'AKIDEXAMPLE',
          S3_SECRET_ACCESS_KEY: 'secret', S3_ENDPOINT: `http://127.0.0.1:${port}`,
        },
        { now: () => new Date('2026-12-20T12:00:00Z') },
      );
      assert.equal(store.configured(), true);
      const got = await store.get('statements/2026-11.txt');
      assert.equal(got.body, 'from the bucket');
      assert.equal(seen.length, 1);
      assert.equal(seen[0].url, '/statements/2026-11.txt');
      assert.match(seen[0].headers.authorization, /^AWS4-HMAC-SHA256 Credential=AKIDEXAMPLE\/20261220\/eu-west-1\/s3\/aws4_request, SignedHeaders=host;x-amz-content-sha256;x-amz-date, Signature=[0-9a-f]{64}$/);
      assert.equal(seen[0].headers['x-amz-date'], '20261220T120000Z');
      assert.equal(seen[0].headers['x-amz-content-sha256'], 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855');
      // Same inputs, same signature: the signing is deterministic.
      const again = await store.get('statements/2026-11.txt');
      assert.equal(seen[1].headers.authorization, seen[0].headers.authorization);
      assert.equal(again.body, 'from the bucket');
    } finally {
      server.close();
    }
  });

  await t.test('a missing object is null, not a crash', async () => {
    const server = http.createServer((_req, res) => { res.writeHead(404); res.end('nope'); });
    const port = await listen(server);
    try {
      const store = s3Store({ S3_BUCKET: 'b', S3_ACCESS_KEY_ID: 'k', S3_SECRET_ACCESS_KEY: 's', S3_ENDPOINT: `http://127.0.0.1:${port}` });
      assert.equal(await store.get('gone.txt'), null);
    } finally {
      server.close();
    }
  });
});

test('the email interface', async (t) => {
  await t.test('the default transport is a no-op that says why', async () => {
    assert.equal(getMailer({}).name, 'noop');
    const r = await noopMailer().send({ to: 'a@b.test', subject: 's', text: 't' });
    assert.equal(r.sent, false);
    assert.match(r.reason, /no email transport/);
  });

  await t.test('smtp without a host is inert', async () => {
    const mailer = smtpMailer({ EMAIL_DRIVER: 'smtp' });
    assert.equal(mailer.configured(), false);
    assert.equal((await mailer.send({ to: 'a@b.test', subject: 's', text: 't' })).sent, false);
  });

  await t.test('smtp speaks enough of the protocol for a message to land', async () => {
    const transcript = [];
    let data = '';
    const server = net.createServer((socket) => {
      socket.setEncoding('utf8');
      socket.write('220 fake.example ESMTP\r\n');
      let buffer = '';
      let inData = false;
      socket.on('data', (chunk) => {
        buffer += chunk;
        let idx;
        while ((idx = buffer.indexOf('\r\n')) !== -1) {
          const line = buffer.slice(0, idx);
          buffer = buffer.slice(idx + 2);
          if (inData) {
            if (line === '.') { inData = false; transcript.push('DATA-END'); socket.write('250 queued\r\n'); } else { data += `${line}\n`; }
            continue;
          }
          transcript.push(line);
          if (line.startsWith('EHLO')) socket.write('250-fake.example\r\n250 AUTH PLAIN\r\n');
          else if (line.startsWith('AUTH PLAIN')) socket.write('235 ok\r\n');
          else if (line.startsWith('MAIL FROM')) socket.write('250 ok\r\n');
          else if (line.startsWith('RCPT TO')) socket.write('250 ok\r\n');
          else if (line === 'DATA') { inData = true; socket.write('354 go ahead\r\n'); }
          else if (line === 'QUIT') { socket.write('221 bye\r\n'); socket.end(); }
          else socket.write('250 ok\r\n');
        }
      });
    });
    const port = await listen(server);
    try {
      const mailer = smtpMailer({
        EMAIL_DRIVER: 'smtp', SMTP_HOST: '127.0.0.1', SMTP_PORT: String(port),
        SMTP_USER: 'mailer@merchantbloom.test', SMTP_PASSWORD: 'not-a-real-password', SMTP_FROM: 'mailer@merchantbloom.test',
      });
      assert.equal(mailer.configured(), true);
      const result = await mailer.send({ to: 'merchant@example.test', subject: 'Your statements link', text: 'Here it is.\n.dot line' });
      assert.equal(result.sent, true, JSON.stringify(result));
      assert.match(result.message_id, /^<.+@merchant-bloom>$/);
      assert.ok(transcript.some((l) => l.startsWith('MAIL FROM:<mailer@merchantbloom.test>')));
      assert.ok(transcript.some((l) => l.startsWith('RCPT TO:<merchant@example.test>')));
      assert.match(data, /Subject: Your statements link/);
      assert.match(data, /^\.\.dot line$/m, 'a leading dot is stuffed so it cannot end the message early');
    } finally {
      server.close();
    }
  });
});
