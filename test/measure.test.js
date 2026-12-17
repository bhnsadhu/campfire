import { test } from 'node:test';
import assert from 'node:assert/strict';
import { known, unknown, fromMaybe, sumMeasured, addMeasured, formatMeasured, formatTotal } from '../src/core/measure.js';
import { emptyUsage, makeUsage, totalUsage, tokensOf } from '../src/core/usage.js';

test('known rejects non-finite numbers', () => {
  assert.throws(() => known(Number.NaN, 'reported'));
  assert.throws(() => known(Infinity, 'reported'));
  assert.deepEqual(known(3, 'counted'), { known: true, value: 3, source: 'counted' });
});

test('fromMaybe keeps malformed values unknown instead of zero', () => {
  assert.equal(fromMaybe(undefined, 'reported', 'missing').known, false);
  assert.equal(fromMaybe('12', 'reported', 'missing').known, false);
  assert.equal(fromMaybe(-1, 'reported', 'missing').known, false);
  assert.deepEqual(fromMaybe(0, 'reported', 'missing'), known(0, 'reported'));
});

test('sumMeasured never treats unknown as zero', () => {
  const t = sumMeasured([known(10, 'reported'), unknown('not reported'), known(5, 'reported')]);
  assert.equal(t.value, 15);
  assert.equal(t.complete, false);
  assert.equal(t.unknownCount, 1);
  assert.equal(formatTotal(t, 'tokens'), '≥ 15');
});

test('a total is only as strong as its weakest source', () => {
  const t = sumMeasured([known(1, 'reported'), known(0.5, 'estimated')]);
  assert.equal(t.source, 'estimated');
  assert.equal(formatTotal(t, 'usd'), '~$1.50');
});

test('all-unknown totals print unknown, empty totals print zero', () => {
  assert.equal(formatTotal(sumMeasured([unknown('x'), unknown('y')]), 'tokens'), 'unknown');
  assert.equal(formatTotal(sumMeasured([]), 'usd'), '$0');
});

test('addMeasured propagates unknown', () => {
  assert.equal(addMeasured(known(1, 'reported'), unknown('n/a')).known, false);
  assert.deepEqual(addMeasured(known(1, 'reported'), known(2, 'estimated')), known(3, 'estimated'));
});

test('formatMeasured marks estimates', () => {
  assert.equal(formatMeasured(known(0.0042, 'estimated'), 'usd'), '~$0.0042');
  assert.equal(formatMeasured(known(1234, 'reported'), 'tokens'), '1,234');
  assert.equal(formatMeasured(known(65_000, 'counted'), 'ms'), '1m 5s');
  assert.equal(formatMeasured(unknown('x'), 'usd'), 'unknown');
});

test('usage helpers fill gaps with explicit unknowns', () => {
  const u = makeUsage({ inputTokens: known(100, 'reported') }, 'agent does not say');
  assert.equal(u.outputTokens.known, false);
  assert.equal(/** @type {any} */ (u.outputTokens).reason, 'agent does not say');
  assert.equal(tokensOf(u).known, false);
  const t = totalUsage([u, emptyUsage()]);
  assert.equal(t.inputTokens.value, 100);
  assert.equal(t.inputTokens.complete, false);
  assert.deepEqual(tokensOf(makeUsage({ inputTokens: known(1, 'reported'), outputTokens: known(2, 'reported') })), known(3, 'reported'));
});
