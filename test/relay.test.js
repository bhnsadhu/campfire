import { test } from 'node:test';
import assert from 'node:assert/strict';
import { runRelay, DEFAULT_RELAY, normalizeStep } from '../src/core/relay.js';
import { createMockAdapter, demoCrew } from '../src/core/mock-adapter.js';
import { renderRun, renderUsage, usageSummary } from '../src/core/report.js';
import { suggest } from '../src/core/catalog.js';
import { makeUsage } from '../src/core/usage.js';
import { known } from '../src/core/measure.js';

function memLedger() {
  /** @type {import('../src/core/budget.js').LedgerEntry[]} */
  const entries = [];
  return { entries: () => entries, append: (e) => void entries.push(e), all: entries };
}

const base = () => ({
  task: 'Add a dark mode toggle to settings',
  adapters: { mock: createMockAdapter() },
  memory: [{ id: 'stack', title: 'Stack', body: 'Vanilla JS, no deps.', tags: [], agents: [] }],
  skills: [{ name: 'test-first', description: 'Write the failing test first', body: '...' }],
  cwd: '/tmp/project',
});

test('normalizeStep fills safe defaults', () => {
  assert.deepEqual(
    { ...normalizeStep({ role: 'build' }, 1), context: undefined },
    { role: 'build', id: '2-build', agent: 'auto', permissions: 'edit', context: undefined, fallback: 'free' },
  );
  assert.equal(normalizeStep({ role: 'review', agent: 'x' }, 0).permissions, 'read-only');
  assert.equal(normalizeStep({ role: 'review', agent: 'x' }, 0).fallback, 'none');
});

test('plan → build → review relay hands off between three mock agents', async () => {
  const ledger = memLedger();
  /** @type {string[]} */
  const events = [];
  const run = await runRelay({ ...base(), steps: DEFAULT_RELAY, connections: demoCrew(), ledger, onEvent: (e) => events.push(e.type) });
  assert.equal(run.status, 'completed');
  assert.deepEqual(run.steps.map((s) => s.connectionId), ['alpha', 'bravo', 'charlie']);
  assert.deepEqual(run.steps.map((s) => s.status), ['ok', 'ok', 'ok']);
  // Each step after the first got the previous handoff, first in its context.
  assert.equal(run.steps[0].context?.manifest[0].kind, 'memory');
  assert.equal(run.steps[1].context?.manifest[0].kind, 'handoff');
  assert.match(run.steps[1].output, /Picked up the handoff from alpha/);
  assert.equal(run.steps[1].handoff?.derived, false);
  assert.equal(ledger.all.length, 3);
  assert.deepEqual(events.filter((e) => e.startsWith('run')), ['run:start', 'run:end']);
  // Free plan: billed is a declared $0 for every step.
  assert.equal(run.totals?.billedUsd.complete, true);
  assert.equal(run.totals?.billedUsd.value, 0);
});

test('totals stay honest when an agent reports nothing', async () => {
  const crew = demoCrew();
  const run = await runRelay({
    ...base(),
    steps: [{ role: 'plan', agent: 'alpha' }, { role: 'review', agent: 'charlie' }],
    connections: crew,
    ledger: memLedger(),
  });
  assert.equal(run.status, 'completed');
  const t = run.totals;
  assert.ok(t);
  assert.equal(t.inputTokens.complete, false);
  assert.equal(t.inputTokens.unknownCount, 1);
  const text = renderRun(run);
  assert.match(text, /unknown/);
  assert.match(text, /≥ /);
  assert.match(text, /were not reported by an agent/);
});

test('a paid account is never used, and the run says why', async () => {
  const paid = { ...demoCrew()[0], id: 'paid', billing: /** @type {const} */ ('api-key') };
  const run = await runRelay({ ...base(), steps: [{ role: 'plan', agent: 'paid' }], connections: [paid], ledger: memLedger() });
  assert.equal(run.status, 'blocked');
  assert.equal(run.steps[0].status, 'blocked');
  assert.match(run.steps[0].error?.message ?? '', /paid usage is off/);
});

test('out of credits: auto steps move to the next free agent, visibly', async () => {
  const [alpha, bravo] = demoCrew();
  const broke = { ...alpha, id: 'broke', roles: ['*'], options: { fail: 'quota' } };
  const ledger = memLedger();
  const run = await runRelay({ ...base(), steps: [{ role: 'build' }], connections: [broke, { ...bravo }], ledger });
  assert.equal(run.status, 'completed');
  const s = run.steps[0];
  assert.deepEqual(s.attempts.map((a) => [a.connectionId, a.outcome]), [['broke', 'quota'], ['bravo', 'ok']]);
  assert.match(s.routing, /→/);
  // The quota hit is in the ledger, so the next run skips that agent until it resets.
  assert.equal(ledger.all[0].outcome, 'quota');
  assert.ok(ledger.all[0].resetsAt);
  const next = await runRelay({ ...base(), steps: [{ role: 'build' }], connections: [broke, { ...bravo }], ledger });
  assert.deepEqual(next.steps[0].attempts.map((a) => a.connectionId), ['bravo']);
});

test('pinned agent that runs out of credits fails the run instead of rerouting', async () => {
  const [alpha] = demoCrew();
  const broke = { ...alpha, id: 'broke', roles: ['*'], options: { fail: 'quota' } };
  const run = await runRelay({ ...base(), steps: [{ role: 'build', agent: 'broke' }, { role: 'review' }], connections: [broke, ...demoCrew()], ledger: memLedger() });
  assert.equal(run.status, 'failed');
  assert.equal(run.steps[0].error?.kind, 'quota');
  assert.equal(run.steps[1].status, 'skipped');
});

test('dry run routes and builds context without calling any agent', async () => {
  let calls = 0;
  const mock = createMockAdapter();
  const counting = { ...mock, run: async (r) => (calls++, mock.run(r)) };
  const ledger = memLedger();
  const run = await runRelay({ ...base(), adapters: { mock: counting }, steps: DEFAULT_RELAY, connections: demoCrew(), ledger, dryRun: true });
  assert.equal(run.status, 'planned');
  assert.equal(calls, 0);
  assert.equal(ledger.all.length, 0);
  assert.ok(run.steps.every((s) => s.status === 'planned' && s.promptChars > 0));
  assert.match(renderRun(run), /dry run: no agent was called/);
});

test('cancelling stops the relay', async () => {
  const controller = new AbortController();
  const crew = demoCrew({ delayMs: 50 });
  const promise = runRelay({ ...base(), steps: DEFAULT_RELAY, connections: crew, ledger: memLedger(), signal: controller.signal });
  setTimeout(() => controller.abort(), 10);
  const run = await promise;
  assert.equal(run.status, 'cancelled');
  assert.equal(run.steps[0].error?.kind, 'cancelled');
});

test('unknown provider and crashing adapters are reported, not thrown', async () => {
  const ghost = { ...demoCrew()[0], id: 'ghost', provider: 'nope', roles: ['*'] };
  const r1 = await runRelay({ ...base(), steps: [{ role: 'plan', agent: 'ghost' }], connections: [ghost], ledger: memLedger() });
  assert.equal(r1.status, 'blocked');
  assert.match(r1.steps[0].routing, /no adapter/);

  const boom = { id: 'mock', name: 'boom', check: createMockAdapter().check, run: async () => { throw new Error('kaboom'); } };
  const r2 = await runRelay({ ...base(), adapters: { mock: boom }, steps: [{ role: 'plan', agent: 'alpha' }], connections: demoCrew(), ledger: memLedger() });
  assert.equal(r2.status, 'failed');
  assert.equal(r2.steps[0].error?.message, 'kaboom');
});

test('usage summary shows budget state per agent', async () => {
  const ledger = memLedger();
  const crew = demoCrew();
  await runRelay({ ...base(), steps: DEFAULT_RELAY, connections: crew, ledger });
  const text = renderUsage(usageSummary(crew, ledger.all, Date.now()));
  assert.match(text, /alpha\s+free plan\s+1/);
  assert.match(text, /runs:50\/1d/);
  assert.match(text, /charlie.*ready/);
});

test('suggestions skip connected providers and put free tiers first', () => {
  const s = suggest([{ provider: 'claude-code' }]);
  assert.ok(!s.some((p) => p.id === 'claude-code'));
  assert.equal(s[0].freeTier.status, 'limited');
});

test('a cancelled attempt is still in the ledger', async () => {
  const controller = new AbortController();
  const ledger = memLedger();
  const promise = runRelay({ ...base(), steps: [{ role: 'build' }], connections: demoCrew({ delayMs: 50 }), ledger, signal: controller.signal });
  setTimeout(() => controller.abort(), 10);
  const run = await promise;
  assert.equal(run.status, 'cancelled');
  assert.deepEqual(ledger.all.map((e) => e.outcome), ['cancelled']);
  assert.equal(run.steps[0].attempts[0].outcome, 'cancelled');
});

test('usage from an attempt that hit a quota still counts in the run totals', async () => {
  const mock = createMockAdapter();
  const partial = {
    ...mock,
    run: async (r) => {
      if (r.connection.id !== 'broke') return mock.run(r);
      return {
        ok: false,
        text: '',
        usage: makeUsage({ inputTokens: known(700, 'reported'), outputTokens: known(30, 'reported') }),
        error: { kind: 'quota', message: 'usage limit reached' },
        sessionId: null,
        warnings: [],
      };
    },
  };
  const [alpha, bravo] = demoCrew();
  const broke = { ...alpha, id: 'broke', roles: ['*'] };
  const run = await runRelay({ ...base(), adapters: { mock: partial }, steps: [{ role: 'build' }], connections: [broke, bravo], ledger: memLedger() });
  assert.equal(run.status, 'completed');
  const [first, second] = run.steps[0].attempts;
  assert.equal(first.usage?.inputTokens.value, 700);
  assert.ok(second.usage?.inputTokens.known);
  assert.equal(run.steps[0].usage, second.usage, "the step shows its last attempt's usage");
  assert.equal(run.totals?.inputTokens.value, 700 + (second.usage?.inputTokens.value ?? 0));
  assert.equal(run.totals?.inputTokens.complete, true);
});

test('two equal plan agents share the default relay, and the report says "plan" for billing', async () => {
  const plan = (id) => ({ id, provider: 'mock', label: id, billing: /** @type {const} */ ('subscription'), limits: [], allowPaid: false, enabled: true, roles: [], options: { usage: 'full' } });
  const run = await runRelay({ ...base(), steps: DEFAULT_RELAY, connections: [plan('claude'), plan('codex')], ledger: memLedger() });
  assert.equal(run.status, 'completed');
  assert.deepEqual(run.steps.map((s) => s.connectionId), ['claude', 'codex', 'claude']);
  assert.match(run.steps[2].routing, /second opinion on codex's change/);
  const report = renderRun(run);
  assert.match(report, /total.*\bplan\b/);
  assert.doesNotMatch(report, /value\(s\) were not reported/);
});

test('an edit step gets the commit it started from, for the handoff diff', async () => {
  /** @type {(string | null)[]} */
  const bases = [];
  let calls = 0;
  const run = await runRelay({
    ...base(),
    steps: DEFAULT_RELAY,
    connections: demoCrew(),
    ledger: memLedger(),
    beforeEdit: async () => `base-${++calls}`,
    enrichHandoff: async ({ base: b }) => {
      bases.push(b);
      return 'changed files here';
    },
  });
  assert.equal(run.status, 'completed');
  // Only the build step edits, so only it is snapshotted and enriched.
  assert.deepEqual(bases, ['base-1']);
  assert.match(run.steps[1].handoff?.summary ?? '', /What changed \(checked by switchboard\)[\s\S]*changed files here/);
});
