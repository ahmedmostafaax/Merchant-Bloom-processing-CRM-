import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { assertEnvironment, environment, isProduction } from '../server/config.js';
import { sessionCookie } from '../server/auth.js';

const ROOT = path.resolve(import.meta.dirname, '..');

test('NODE_ENV has to be explicit', async (t) => {
  await t.test('an unset or unknown value stops the server', () => {
    assert.throws(() => assertEnvironment({}), /NODE_ENV must be production, development or test/);
    assert.throws(() => assertEnvironment({ NODE_ENV: '' }), /NODE_ENV must be/);
    assert.throws(() => assertEnvironment({ NODE_ENV: 'prod' }), /NODE_ENV must be/);
    assert.throws(() => assertEnvironment({ NODE_ENV: 'staging' }), /NODE_ENV must be/);
  });

  await t.test('the three real environments pass through', () => {
    assert.equal(assertEnvironment({ NODE_ENV: 'production' }), 'production');
    assert.equal(assertEnvironment({ NODE_ENV: 'development' }), 'development');
    assert.equal(assertEnvironment({ NODE_ENV: 'test' }), 'test');
  });

  await t.test('anything unrecognised is treated as production, never as development', () => {
    assert.equal(environment({}), 'production');
    assert.equal(environment({ NODE_ENV: 'staging' }), 'production');
    assert.equal(isProduction({ NODE_ENV: 'staging' }), true);
    assert.equal(isProduction({ NODE_ENV: 'development' }), false);
  });

  await t.test('the Secure cookie flag follows the environment', () => {
    const before = process.env.NODE_ENV;
    try {
      process.env.NODE_ENV = 'production';
      assert.match(sessionCookie('token'), /; Secure/);
      process.env.NODE_ENV = 'development';
      assert.ok(!/; Secure/.test(sessionCookie('token')));
    } finally {
      process.env.NODE_ENV = before;
    }
  });
});

test('the server process refuses to boot without NODE_ENV', () => {
  // Nothing is started and no database is touched: the environment check runs before the migration.
  let result;
  try {
    execFileSync(process.execPath, ['server/index.js'], {
      cwd: ROOT,
      env: { ...process.env, NODE_ENV: '', PORT: '0' },
      encoding: 'utf8',
      stdio: 'pipe',
      timeout: 30000,
    });
    result = { code: 0, out: '' };
  } catch (err) {
    result = { code: err.status, out: `${err.stdout || ''}${err.stderr || ''}` };
  }
  assert.notEqual(result.code, 0, 'the process exits non-zero');
  assert.match(result.out, /NODE_ENV must be production, development or test/);
});
