import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';

const ROOT = path.resolve(import.meta.dirname, '..');

const SKIP = /(^|\/)(node_modules|\.git|\.next|backups|pgdata)(\/|$)/;

/** Every file the project ships: git's file list in a checkout, a directory walk in a zip (which has
 *  no .git), so the check runs for the client too. */
function tracked() {
  let files = null;
  try {
    files = execFileSync('git', ['ls-files'], { cwd: ROOT, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).split('\n');
  } catch {
    files = null;
  }
  if (!files) {
    files = [];
    const walk = (dir, prefix) => {
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
        if (SKIP.test(rel)) continue;
        if (entry.isDirectory()) walk(path.join(dir, entry.name), rel);
        else files.push(rel);
      }
    };
    walk(ROOT, '');
  }
  return files.filter(Boolean).filter((f) => !SKIP.test(f)).filter((f) => !/package-lock\.json$/.test(f));
}

// Shapes a real generated secret has. Deliberately narrow so ordinary text and ids do not trip it.
const SHAPES = [
  { name: 'base64 32-byte key (VAULT_KEY)', re: /(?<![A-Za-z0-9+/])[A-Za-z0-9+/]{43}=(?![A-Za-z0-9+/])/ },
  { name: 'hex 32-byte key', re: /(?<![0-9a-f])[0-9a-f]{64}(?![0-9a-f])/ },
  { name: 'base64 48-byte secret', re: /(?<![A-Za-z0-9+/])[A-Za-z0-9+/]{63}=(?![A-Za-z0-9+/])/ },
];
// Test fixtures and documentation placeholders are not secrets.
const ALLOWED = [
  'bWVyY2hhbnQtYmxvb20tdGVzdC1rZXktMzJieXRlcyE=', // tests/helpers.js fixture
  'test-secret-0123456789abcdef',                    // tests/helpers.js fixture
];
const PLACEHOLDER = /(example|change-?me|placeholder|replace|your[-_]|xxx|\$\{|<|\.\.\.|seed|demo)/i;

function shapeOf(line) {
  let text = line;
  for (const allowed of ALLOWED) text = text.split(allowed).join('');
  for (const shape of SHAPES) if (shape.re.test(text)) return shape.name;
  return null;
}

test('secrets are never committed', async (t) => {
  await t.test('the environment file is ignored and not tracked', () => {
    assert.ok(fs.readFileSync(path.join(ROOT, '.gitignore'), 'utf8').split('\n').map((l) => l.trim()).includes('.env'),
      '.env is in .gitignore');
    assert.ok(!fs.existsSync(path.join(ROOT, '.env')), 'no .env file in the tree');
    assert.ok(!tracked().includes('.env'), '.env is not among the shipped files');
    assert.ok(tracked().includes('.env.example'), 'the example file is');
    const example = fs.readFileSync(path.join(ROOT, '.env.example'), 'utf8');
    for (const key of ['SESSION_SECRET', 'SIGNATURE_WEBHOOK_SECRET', 'VAULT_KEY']) {
      const line = example.split('\n').find((l) => l.startsWith(`${key}=`));
      assert.ok(line, `${key} is documented in .env.example`);
      assert.equal(line.split('=')[1].trim(), '', `${key} ships empty, never with a value`);
    }
  });

  await t.test('no tracked file carries a value shaped like a generated secret', () => {
    const hits = [];
    for (const file of tracked()) {
      const full = path.join(ROOT, file);
      let text;
      try { text = fs.readFileSync(full, 'utf8'); } catch { continue; } // binaries and links
      if (text.includes('\u0000')) continue;
      text.split('\n').forEach((line, i) => {
        if (line.length > 400) return;
        const shape = shapeOf(line);
        if (shape && !PLACEHOLDER.test(line)) hits.push(`${file}:${i + 1} (${shape})`);
      });
    }
    assert.deepEqual(hits, [], `a committed value looks like a real secret:\n${hits.join('\n')}`);
  });
});
