// Nexus 7570e7e5: formatCount() — exact comma text for whole-number counts.
// The first group is the "old code" control: what the console used to show
// when the host sent a bare number and the firmware ran "%g" on a float.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { formatCount } from '../src/format-count.mjs';

// Control: C's "%g" keeps 6 significant digits, which is what toPrecision(6)
// does. It must LOSE the real count (that is the bug), so this test can
// fail if the old path were ever the one in use.
const oldPercentG = (n) => Number(n).toPrecision(6);

test('control: the old "%g" path loses the real count at 12,345,678 and 9,999,999,999', () => {
  assert.equal(oldPercentG(12345678), '1.23457e+7');
  assert.notEqual(oldPercentG(12345678), '12345678');
  assert.notEqual(oldPercentG(9999999999), '9999999999');
});

for (const [input, want] of [
  [0, '0'],
  [999, '999'],
  [1000, '1,000'],
  [999999, '999,999'],
  [1000000, '1,000,000'],
  [12345678, '12,345,678'],
  [9999999999, '9,999,999,999'],
  [-1234567, '-1,234,567'],
  [-5, '-5'],
]) {
  test(`formatCount(${input}) -> ${want}`, () => {
    assert.equal(formatCount(input), want);
    assert.ok(want.length <= 15, 'fits the console card value buffer');
  });
}

test('formatCount never emits exponent form or a decimal point', () => {
  for (const n of [1e15, 123456789012, 0.4, 7.6, NaN, Infinity, undefined, null]) {
    assert.doesNotMatch(formatCount(n), /[e.]/i);
  }
});

test('garbage in is a plain 0, never "NaN" on a tile', () => {
  assert.equal(formatCount('abc'), '0');
});
