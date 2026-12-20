import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { assertSeedAllowed } from '../scripts/seed.js';
import { closePool } from './helpers.js';

const ROOT = path.resolve(import.meta.dirname, '..');

test('the demo seed refuses to invent a password', async (t) => {
  t.after(closePool);

  await t.test('no SEED_PASSWORD means no seed', () => {
    assert.throws(() => assertSeedAllowed({}), /SEED_PASSWORD must be set/);
    assert.throws(() => assertSeedAllowed({ SEED_PASSWORD: '   ' }), /SEED_PASSWORD must be set/);
  });

  await t.test('a short password is refused like any other account', () => {
    assert.throws(() => assertSeedAllowed({ SEED_PASSWORD: 'short' }), /at least 12 characters/);
  });

  await t.test('a production database needs the seed asked for twice', () => {
    assert.throws(
      () => assertSeedAllowed({ NODE_ENV: 'production', SEED_PASSWORD: 'demo-password-1234' }),
      /Refusing to seed in production/,
    );
    assert.equal(
      assertSeedAllowed({ NODE_ENV: 'production', SEED_PASSWORD: 'demo-password-1234', SEED_ALLOW_IN_PRODUCTION: 'true' }),
      'demo-password-1234',
    );
  });

  await t.test('a local run with a password is allowed', () => {
    assert.equal(assertSeedAllowed({ NODE_ENV: 'development', SEED_PASSWORD: 'demo-password-1234' }), 'demo-password-1234');
  });

  await t.test('the example environment ships no seed password', () => {
    const line = fs.readFileSync(path.join(ROOT, '.env.example'), 'utf8')
      .split('\n').find((l) => l.startsWith('SEED_PASSWORD='));
    assert.ok(line, 'SEED_PASSWORD is documented in .env.example');
    assert.equal(line.split('=')[1].trim(), '', 'SEED_PASSWORD ships empty, never with a value');
  });
});

test('the seed command stops before it reaches the database', () => {
  // Both refusals happen before any connection is opened, so this needs no database at all.
  const run = (env) => {
    try {
      execFileSync(process.execPath, ['scripts/seed.js'], {
        cwd: ROOT,
        env: { ...process.env, ...env },
        encoding: 'utf8',
        stdio: 'pipe',
        timeout: 30000,
      });
      return { code: 0, out: '' };
    } catch (err) {
      return { code: err.status, out: `${err.stdout || ''}${err.stderr || ''}` };
    }
  };

  const missing = run({ SEED_PASSWORD: '', NODE_ENV: 'development' });
  assert.notEqual(missing.code, 0, 'no password: the process exits non-zero');
  assert.match(missing.out, /SEED_PASSWORD must be set/);

  const production = run({ SEED_PASSWORD: 'demo-password-1234', NODE_ENV: 'production', SEED_ALLOW_IN_PRODUCTION: '' });
  assert.notEqual(production.code, 0, 'production without the second key: the process exits non-zero');
  assert.match(production.out, /Refusing to seed in production/);
});
