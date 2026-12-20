import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

const ROOT = path.resolve(import.meta.dirname, '..');
const read = (p) => fs.readFileSync(path.join(ROOT, p), 'utf8');

test('the documented runtime is the one the package asks for', () => {
  const pkg = JSON.parse(read('package.json'));
  const major = /(\d+)/.exec(pkg.engines.node)[1];
  const readme = read('README.md');
  assert.match(readme, new RegExp(`Node\\.js ${major}`), `README states Node ${major}, the version engines requires`);
  assert.match(readme, /npm run migrate/, 'the setup steps include the migrate step');
});

test('the dev server applies the migrations before it listens', () => {
  const dev = read('server/dev.js');
  assert.match(dev, /await migrate\(\{ silent: true \}\)/, 'dev.js runs the migrations');
  assert.ok(dev.indexOf('await migrate(') < dev.indexOf('.listen('), 'migrations run before the listener opens');
});

test('a route module keeps its imports at the top', () => {
  for (const file of fs.readdirSync(path.join(ROOT, 'server/routes'))) {
    if (!file.endsWith('.js')) continue;
    const lines = read(`server/routes/${file}`).split('\n');
    const firstStatement = lines.findIndex((l) => /^(function|const|let|var|async function|export default|router\.)/.test(l));
    const lastImport = lines.reduce((acc, l, i) => (/^import /.test(l) ? i : acc), -1);
    if (firstStatement === -1 || lastImport === -1) continue;
    assert.ok(lastImport < firstStatement, `server/routes/${file}: an import appears after the first statement`);
  }
});
