import test from 'node:test';
import assert from 'node:assert/strict';
import { parseMoneyToCents, centsToDecimalString, formatUsd, applyPct } from '../server/lib/money.js';

test('money parsing and formatting stay exact', () => {
  assert.equal(parseMoneyToCents('100.10'), 10010);
  assert.equal(parseMoneyToCents('-3.25'), -325);
  assert.equal(parseMoneyToCents('$1,250.5'), 125050);
  assert.equal(centsToDecimalString(-325), '-3.25');
  assert.equal(formatUsd(-123456), '-$1,234.56');
});

test('a percentage of a negative amount rounds the way the positive one does', () => {
  // Before: BigInt division truncated toward zero, so every negative half-cent went the wrong way.
  assert.equal(applyPct(-1005, 50), -503, 'half a cent away from zero, not toward it');
  assert.equal(applyPct(1005, 50), 503);
  assert.equal(applyPct(-1004, 50), -502);
  assert.equal(applyPct(-105, 10), -11);
  assert.equal(applyPct(-101, 10), -10);
  assert.equal(applyPct(-1, 50), -1);

  // Symmetry is the invariant a partner split depends on: the same rule both ways, to the cent.
  for (const cents of [1, 99, 100, 1001, 1005, 2324000, -1, -99, -100, -1001, -1005, -2324000]) {
    for (const pct of [0.5, 7.25, 10, 30, 33.3333, 40]) {
      // `|| 0` drops the negative-zero artifact: BigInt has no -0, so only the sign of a real
      // difference is being compared here.
      assert.equal(applyPct(-cents, pct) || 0, -applyPct(cents, pct) || 0, `${cents} at ${pct}%`);
    }
  }

  // A house share plus a partner share still equals the gross, on a negative line too.
  const gross = -23240;
  assert.equal(applyPct(gross, 40) + applyPct(gross, 60), gross);
});
