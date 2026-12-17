import { test } from 'node:test';
import assert from 'node:assert/strict';
import { evaluateBudget, parseLimit, formatLimit, headroom } from '../src/core/budget.js';
import { routeStep, eligibility } from '../src/core/router.js';
import { availability } from '../src/core/adapter.js';
import { known } from '../src/core/measure.js';
import { makeUsage, emptyUsage } from '../src/core/usage.js';

const NOW = Date.parse('2026-12-17T12:00:00Z');
const hoursAgo = (h) => new Date(NOW - h * 3600_000).toISOString();

/** @returns {import('../src/core/budget.js').Connection} */
function conn(over = {}) {
  return { id: 'c1', provider: 'mock', label: 'C1', billing: 'free', limits: [], allowPaid: false, enabled: true, roles: [], ...over };
}

/** @returns {import('../src/core/budget.js').LedgerEntry} */
function entry(over = {}) {
  return {
    ts: hoursAgo(1),
    runId: 'r',
    stepId: 's',
    connectionId: 'c1',
    provider: 'mock',
    billing: 'free',
    outcome: 'ok',
    usage: makeUsage({ inputTokens: known(1000, 'reported'), outputTokens: known(500, 'reported'), costUsd: known(0.01, 'estimated') }),
    ...over,
  };
}

test('parseLimit and formatLimit round-trip', () => {
  assert.deepEqual(parseLimit('runs:20/24h'), { metric: 'runs', max: 20, windowHours: 24 });
  assert.deepEqual(parseLimit('tokens:200000/5h'), { metric: 'tokens', max: 200000, windowHours: 5 });
  assert.deepEqual(parseLimit('cost:2/30d'), { metric: 'costUsd', max: 2, windowHours: 720 });
  assert.equal(formatLimit(parseLimit('runs:10/1w')), 'runs:10/1w');
  assert.throws(() => parseLimit('lots'));
});

test('paid and unknown-billing accounts are blocked unless paid usage is allowed', () => {
  assert.equal(evaluateBudget(conn({ billing: 'api-key' }), [], NOW).state, 'blocked');
  assert.equal(evaluateBudget(conn({ billing: 'unknown' }), [], NOW).state, 'blocked');
  assert.equal(evaluateBudget(conn({ billing: 'api-key', allowPaid: true }), [], NOW).state, 'ok');
  assert.equal(evaluateBudget(conn({ billing: 'subscription' }), [], NOW).state, 'ok');
});

test('limits count only the rolling window', () => {
  const c = conn({ limits: [{ metric: 'runs', max: 2, windowHours: 24 }] });
  const ledger = [entry({ ts: hoursAgo(30) }), entry({ ts: hoursAgo(2) })];
  const s = evaluateBudget(c, ledger, NOW);
  assert.equal(s.state, 'ok');
  assert.equal(s.limits[0].remaining, 1);
  assert.equal(headroom(s), 0.5);
  assert.equal(evaluateBudget(c, [...ledger, entry()], NOW).state, 'blocked');
});

test('unknown usage makes a token limit unknown, not ok', () => {
  const c = conn({ limits: [{ metric: 'tokens', max: 10_000, windowHours: 5 }] });
  const s = evaluateBudget(c, [entry(), entry({ usage: emptyUsage() })], NOW);
  assert.equal(s.state, 'unknown');
  assert.equal(s.limits[0].remaining, null);
  assert.equal(headroom(s), null);
});

test('known usage past a limit blocks even when other runs are unknown', () => {
  const c = conn({ limits: [{ metric: 'tokens', max: 1000, windowHours: 5 }] });
  const s = evaluateBudget(c, [entry(), entry({ usage: emptyUsage() })], NOW);
  assert.equal(s.state, 'blocked');
});

test('a quota error blocks until it resets, or for the cooldown', () => {
  const c = conn();
  const resets = new Date(NOW + 2 * 3600_000).toISOString();
  const withReset = evaluateBudget(c, [entry({ outcome: 'quota', resetsAt: resets })], NOW);
  assert.equal(withReset.state, 'blocked');
  assert.equal(withReset.blockedUntil, resets);
  assert.equal(evaluateBudget(c, [entry({ outcome: 'quota', ts: hoursAgo(0.5) })], NOW).state, 'blocked');
  assert.equal(evaluateBudget(c, [entry({ outcome: 'quota', ts: hoursAgo(2) })], NOW).state, 'ok');
});

test('a CLI that would bill pay-as-you-go is never used for a free connection', () => {
  const c = conn({ billing: 'subscription', provider: 'claude-code' });
  const a = availability({ installed: true, signedIn: 'yes', detectedBilling: 'api-key' });
  const ok = evaluateBudget(c, [], NOW);
  const e = eligibility(c, a, ok, 'build');
  assert.equal(e.eligible, false);
  assert.match(e.reasons.join(' '), /never switches to paid usage silently/);
});

test('unverifiable billing needs the user to confirm it', () => {
  const c = conn({ billing: 'free', provider: 'codex' });
  const a = availability({ installed: true, signedIn: 'unknown', detectedBilling: 'unknown' });
  const b = evaluateBudget(c, [], NOW);
  assert.equal(eligibility(c, a, b, 'plan').eligible, false);
  assert.equal(eligibility({ ...c, billingConfirmed: true }, a, b, 'plan').eligible, true);
});

test('router prefers free, then headroom, and explains itself', () => {
  const free = conn({ id: 'free', limits: [{ metric: 'runs', max: 10, windowHours: 24 }] });
  const sub = conn({ id: 'sub', billing: 'subscription' });
  const ok = availability({ installed: true, signedIn: 'yes', detectedBilling: 'free' });
  const subOk = availability({ installed: true, signedIn: 'yes', detectedBilling: 'subscription' });
  const route = routeStep({
    step: { agent: 'auto', role: 'build', fallback: 'free' },
    connections: [sub, free],
    availability: { free: ok, sub: subOk },
    budgets: { free: evaluateBudget(free, [], NOW), sub: evaluateBudget(sub, [], NOW) },
  });
  assert.equal(route.connection?.id, 'free');
  assert.match(route.summary, /free plan/);
});

test('pinned agent without fallback blocks instead of rerouting', () => {
  const a = conn({ id: 'a', billing: 'api-key' });
  const b = conn({ id: 'b' });
  const avail = { a: availability({ installed: true, signedIn: 'yes', detectedBilling: 'api-key' }), b: availability({ installed: true, signedIn: 'yes', detectedBilling: 'free' }) };
  const budgets = { a: evaluateBudget(a, [], NOW), b: evaluateBudget(b, [], NOW) };
  const pinned = routeStep({ step: { agent: 'a', role: 'plan', fallback: 'none' }, connections: [a, b], availability: avail, budgets });
  assert.equal(pinned.connection, null);
  assert.match(pinned.summary, /paid usage is off/);

  const withFallback = routeStep({ step: { agent: 'a', role: 'plan', fallback: 'free' }, connections: [a, b], availability: avail, budgets });
  assert.equal(withFallback.connection?.id, 'b');
  assert.match(withFallback.summary, /b instead of a/);
});

test('fallback never picks a paid account even when paid usage is on', () => {
  const pinned = conn({ id: 'p', limits: [{ metric: 'runs', max: 0, windowHours: 24 }] });
  const paid = conn({ id: 'paid', billing: 'api-key', allowPaid: true });
  const avail = {
    p: availability({ installed: true, signedIn: 'yes', detectedBilling: 'free' }),
    paid: availability({ installed: true, signedIn: 'yes', detectedBilling: 'api-key' }),
  };
  const budgets = { p: evaluateBudget(pinned, [], NOW), paid: evaluateBudget(paid, [], NOW) };
  const route = routeStep({ step: { agent: 'p', role: 'build', fallback: 'free' }, connections: [pinned, paid], availability: avail, budgets });
  assert.equal(route.connection, null);
});

test('an auto step that moves on after a quota error never picks a paid account', () => {
  const tried = conn({ id: 'tried' });
  const paid = conn({ id: 'paid', billing: 'api-key', allowPaid: true });
  const sub = conn({ id: 'sub', billing: 'subscription' });
  const avail = {
    tried: availability({ installed: true, signedIn: 'yes', detectedBilling: 'free' }),
    paid: availability({ installed: true, signedIn: 'yes', detectedBilling: 'api-key' }),
    sub: availability({ installed: true, signedIn: 'yes', detectedBilling: 'subscription' }),
  };
  const budgets = { tried: evaluateBudget(tried, [], NOW), paid: evaluateBudget(paid, [], NOW), sub: evaluateBudget(sub, [], NOW) };
  const step = { agent: 'auto', role: 'build', fallback: /** @type {const} */ ('free') };
  // First try: paid use was allowed for this account, so it may be picked.
  assert.equal(routeStep({ step, connections: [paid], availability: avail, budgets }).connection?.id, 'paid');
  // After a quota error it is a fallback, and fallbacks stay on free or plan accounts.
  const retry = routeStep({ step, connections: [tried, paid, sub], availability: avail, budgets, exclude: new Set(['tried']) });
  assert.equal(retry.connection?.id, 'sub');
  const none = routeStep({ step, connections: [tried, paid], availability: avail, budgets, exclude: new Set(['tried']) });
  assert.equal(none.connection, null);
  assert.match(none.summary, /fallback only uses free or subscription/);
});

test('a review goes to a different agent than the one that built, within the same billing tier', () => {
  const a = conn({ id: 'a', billing: 'subscription' });
  const b = conn({ id: 'b', billing: 'subscription' });
  const ok = availability({ installed: true, signedIn: 'yes', detectedBilling: 'subscription' });
  const input = { connections: [a, b], availability: { a: ok, b: ok }, budgets: { a: evaluateBudget(a, [], NOW), b: evaluateBudget(b, [], NOW) } };
  const step = (role) => ({ agent: 'auto', role, fallback: /** @type {const} */ ('free') });

  // Equal agents share the run: plan on a, build on b, review back on a.
  assert.equal(routeStep({ ...input, step: step('plan') }).connection?.id, 'a');
  const afterPlan = [{ connectionId: 'a', role: 'plan', edited: false }];
  assert.equal(routeStep({ ...input, step: step('build'), history: afterPlan }).connection?.id, 'b');
  const afterBuild = [...afterPlan, { connectionId: 'b', role: 'build', edited: true }];
  const review = routeStep({ ...input, step: step('review'), history: afterBuild });
  assert.equal(review.connection?.id, 'a');
  assert.match(review.summary, /second opinion on b's change/);

  // Even if a did both earlier steps, the builder is still the last pick for review.
  const aDidAll = [{ connectionId: 'a', role: 'plan', edited: false }, { connectionId: 'a', role: 'build', edited: true }];
  assert.equal(routeStep({ ...input, step: step('review'), history: aDidAll }).connection?.id, 'b');
});

test('a second opinion never costs a higher billing tier', () => {
  const free = conn({ id: 'free' });
  const sub = conn({ id: 'sub', billing: 'subscription' });
  const avail = {
    free: availability({ installed: true, signedIn: 'yes', detectedBilling: 'free' }),
    sub: availability({ installed: true, signedIn: 'yes', detectedBilling: 'subscription' }),
  };
  const budgets = { free: evaluateBudget(free, [], NOW), sub: evaluateBudget(sub, [], NOW) };
  const route = routeStep({
    step: { agent: 'auto', role: 'review', fallback: 'free' },
    connections: [sub, free],
    availability: avail,
    budgets,
    history: [{ connectionId: 'free', role: 'build', edited: true }],
  });
  assert.equal(route.connection?.id, 'free');
  assert.match(route.summary, /reviewing its own change/);
});
