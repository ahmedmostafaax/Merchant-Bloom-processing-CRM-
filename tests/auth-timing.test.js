import test from 'node:test';
import assert from 'node:assert/strict';
import { freshDb, seedDemo, startApp, client, dbQuery, closePool } from './helpers.js';

const median = (xs) => {
  const sorted = [...xs].sort((a, b) => a - b);
  return sorted[Math.floor(sorted.length / 2)];
};

test('an email that does not exist costs the same as one that does', async (t) => {
  await freshDb();
  await seedDemo();
  const app = await startApp();
  t.after(async () => { await app.close(); await closePool(); });
  const api = client(app.baseUrl);

  async function timeFailedLogin(email) {
    // Clear the counters so neither side is rate limited and both do the same database work.
    await dbQuery('delete from login_attempts');
    const started = process.hrtime.bigint();
    const res = await api.call('/api/auth/login', { method: 'POST', body: { email, password: 'definitely-not-the-password' } });
    const ms = Number(process.hrtime.bigint() - started) / 1e6;
    assert.equal(res.status, 401, `${email} is rejected the same way`);
    assert.equal(res.json.error, 'Email or password is incorrect');
    return ms;
  }

  const known = [];
  const unknown = [];
  for (let i = 0; i < 7; i += 1) {
    known.push(await timeFailedLogin('owner@merchantbloom.test'));
    unknown.push(await timeFailedLogin('nobody-at-all@merchantbloom.test'));
  }

  // The first call in each batch pays for a cold connection; compare the rest.
  const k = median(known.slice(1));
  const u = median(unknown.slice(1));

  assert.ok(u > 10, `an unknown email still spends the hash time (median ${u.toFixed(1)} ms)`);
  assert.ok(u < k * 3, `unknown (${u.toFixed(1)} ms) and known (${k.toFixed(1)} ms) are within 3x`);
});
