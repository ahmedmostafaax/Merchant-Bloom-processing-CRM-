import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import path from 'node:path';
import { freshDb, seedDemo, startApp, client, closePool } from './helpers.js';

const ROOT = path.resolve(import.meta.dirname, '..');

test('an operator can rotate one account password without a shell on the server', async (t) => {
  await freshDb();
  await seedDemo();
  const app = await startApp();
  t.after(async () => { await app.close(); await closePool(); });

  const before = client(app.baseUrl);
  assert.equal((await before.login('editor@merchantbloom.test', 'Bloom-Demo-2026!')).status, 200);

  const out = execFileSync(process.execPath, ['scripts/rotate-password.js', 'editor@merchantbloom.test'], {
    cwd: ROOT,
    env: { ...process.env, NEW_PASSWORD: 'a-brand-new-password-1' },
    encoding: 'utf8',
    timeout: 30000,
  });
  const report = JSON.parse(out.trim().split('\n').pop());
  assert.equal(report.rotated, 'editor@merchantbloom.test');
  assert.equal(report.sessions_revoked, true);
  assert.ok(!out.includes('a-brand-new-password-1'), 'the password is never printed');

  const after = client(app.baseUrl);
  assert.equal((await after.login('editor@merchantbloom.test', 'Bloom-Demo-2026!')).status, 401, 'the old password is dead');
  assert.equal((await after.login('editor@merchantbloom.test', 'a-brand-new-password-1')).status, 200, 'the new one works');

  await t.test('a short password is refused', () => {
    assert.throws(
      () => execFileSync(process.execPath, ['scripts/rotate-password.js', 'editor@merchantbloom.test'], {
        cwd: ROOT, env: { ...process.env, NEW_PASSWORD: 'short' }, encoding: 'utf8', stdio: 'pipe', timeout: 30000,
      }),
      /at least 12 characters/,
    );
  });
});
