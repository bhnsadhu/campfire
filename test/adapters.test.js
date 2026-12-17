import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, delimiter } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createAdapters } from '../src/adapters/index.js';
import * as claude from '../src/adapters/claude-code.js';
import * as codex from '../src/adapters/codex.js';
import * as gemini from '../src/adapters/gemini.js';
import * as cursor from '../src/adapters/cursor.js';
import { runRelay } from '../src/core/relay.js';
import { processError } from '../src/adapters/common.js';

const BIN = fileURLToPath(new URL('./fixtures/bin/', import.meta.url));

/** @returns {import('../src/core/budget.js').Connection} */
function conn(provider, over = {}) {
  return { id: `${provider}-1`, provider, label: provider, billing: 'subscription', limits: [], allowPaid: false, enabled: true, roles: [], ...over };
}

async function setup(extraEnv = {}) {
  const dir = await mkdtemp(join(tmpdir(), 'switchboard-adapters-'));
  const log = join(dir, 'calls.jsonl');
  const env = { PATH: `${BIN}${delimiter}${process.env.PATH}`, HOME: dir, FAKE_LOG: log, ...extraEnv };
  const adapters = createAdapters({ env });
  const calls = async () =>
    (await readFile(log, 'utf8').catch(() => ''))
      .split('\n')
      .filter(Boolean)
      .map((l) => JSON.parse(l));
  return { dir, env, adapters, calls, cleanup: () => rm(dir, { recursive: true, force: true }) };
}

const req = (connection, over = {}) => ({
  prompt: '# Switchboard relay: step 1 of 1 (plan)\n\nDo it',
  cwd: process.cwd(),
  permissions: /** @type {'read-only'|'edit'} */ ('read-only'),
  connection,
  timeoutMs: 20_000,
  ...over,
});

test('claude: check reads auth status but keeps no email', async () => {
  const s = await setup();
  try {
    const a = await s.adapters['claude-code'].check(conn('claude-code'));
    assert.equal(a.installed, true);
    assert.equal(a.version, '2.1.185');
    assert.equal(a.signedIn, 'yes');
    assert.equal(a.detectedBilling, 'subscription');
    assert.equal(a.plan, 'pro');
    assert.doesNotMatch(JSON.stringify(a), /person@example\.com/);
  } finally {
    await s.cleanup();
  }
});

test('claude: ANTHROPIC_API_KEY is removed so -p cannot silently bill the API', async () => {
  const s = await setup({ ANTHROPIC_API_KEY: 'sk-ant-' + 'z'.repeat(30) });
  try {
    const c = conn('claude-code');
    const a = await s.adapters['claude-code'].check(c);
    assert.equal(a.detectedBilling, 'subscription', 'auth status ran without the key');
    assert.match(a.notes.join(' '), /removes ANTHROPIC_API_KEY/);
    const r = await s.adapters['claude-code'].run(req(c));
    assert.equal(r.ok, true);
    assert.match(r.warnings.join(' '), /stays on your plan/);
    const calls = await s.calls();
    assert.ok(calls.length >= 3);
    assert.ok(calls.every((call) => call.env.ANTHROPIC_API_KEY === 'unset'));

    // A paid connection the user explicitly allowed keeps the key.
    const paid = conn('claude-code', { billing: 'api-key', allowPaid: true });
    const pa = await s.adapters['claude-code'].check(paid);
    assert.equal(pa.detectedBilling, 'api-key');
  } finally {
    await s.cleanup();
  }
});

test('every agent switchboard starts is marked, so switchboard tools inside it cannot start more agents', async () => {
  const s = await setup();
  try {
    await s.adapters['claude-code'].run(req(conn('claude-code')));
    await s.adapters.codex.run(req(conn('codex')));
    const runs = (await s.calls()).filter((x) => x.argv.includes('-p') || x.argv.includes('exec'));
    assert.ok(runs.length >= 2);
    for (const r of runs) assert.equal(r.env.SWITCHBOARD_AGENT, 'set', r.name);
  } finally {
    await s.cleanup();
  }
});

test('claude: run parses tokens from modelUsage, cost as an estimate', async () => {
  const s = await setup();
  try {
    const r = await s.adapters['claude-code'].run(req(conn('claude-code'), { maxBudgetUsd: 0.5, model: 'sonnet' }));
    assert.equal(r.ok, true);
    assert.equal(r.sessionId, 'sess-123');
    assert.match(r.text, /## Handoff/);
    assert.deepEqual(r.usage.inputTokens, { known: true, value: 215, source: 'reported' });
    assert.deepEqual(r.usage.outputTokens, { known: true, value: 170, source: 'reported' });
    assert.deepEqual(r.usage.cachedInputTokens, { known: true, value: 3000, source: 'reported' });
    assert.deepEqual(r.usage.costUsd, { known: true, value: 0.0123, source: 'estimated' });
    assert.match(r.usage.notes.join(' '), /not your bill/);
    assert.match(r.warnings.join(' '), /denied/);
    const call = (await s.calls()).find((c) => c.argv.includes('-p'));
    assert.deepEqual(call.argv.slice(0, 3), ['-p', '--output-format', 'json']);
    assert.ok(!call.argv.some((a) => a.includes('Switchboard relay')), 'prompt goes over stdin, not the command line');
    assert.ok(call.argv.includes('--max-budget-usd'));
    assert.ok(call.argv.includes('--disallowedTools'));
  } finally {
    await s.cleanup();
  }
});

test('claude: usage limit, budget cap and garbage output are classified', async () => {
  for (const [mode, kind] of [['quota', 'quota'], ['budget', 'failed'], ['garbage', 'failed']]) {
    const s = await setup({ FAKE_MODE: mode });
    try {
      const r = await s.adapters['claude-code'].run(req(conn('claude-code'), mode === 'budget' ? { maxBudgetUsd: 0.5 } : {}));
      assert.equal(r.ok, false, mode);
      assert.equal(r.error?.kind, kind, mode);
      if (mode === 'budget') assert.match(r.error?.message ?? '', /stopped at this step's \$0\.50 cap \(--max-budget-usd\) after about \$0\.21 at list price\. On a plan this is usage, not a bill\. Raise the cap/);
    } finally {
      await s.cleanup();
    }
  }
});

test('claude: signed out and not installed', async () => {
  const s = await setup({ FAKE_CLAUDE_AUTH: JSON.stringify({ loggedIn: false, authMethod: 'none' }) });
  try {
    const a = await s.adapters['claude-code'].check(conn('claude-code'));
    assert.equal(a.signedIn, 'no');
    assert.match(a.problems[0], /claude auth login/);
  } finally {
    await s.cleanup();
  }
  const empty = createAdapters({ env: { PATH: '/nonexistent' } });
  const a = await empty['claude-code'].check(conn('claude-code'));
  assert.equal(a.installed, false);
  assert.match(a.problems[0], /never installs/);
  const r = await empty['claude-code'].run(req(conn('claude-code')));
  assert.equal(r.error?.kind, 'not-installed');
});

test('claude: parseAuthStatus maps every documented authMethod', () => {
  const m = (method, plan) => claude.parseAuthStatus(JSON.stringify({ loggedIn: method !== 'none', authMethod: method, subscriptionType: plan }), 0, 'subscription');
  assert.equal(m('claude.ai', 'max').billing, 'subscription');
  assert.equal(m('oauth_token').billing, 'subscription');
  assert.equal(m('api_key').billing, 'api-key');
  assert.equal(m('api_key_helper').billing, 'api-key');
  assert.equal(m('third_party').billing, 'api-key');
  assert.equal(m('none').signedIn, 'no');
  assert.equal(claude.parseAuthStatus('error: unknown command', 2, 'free').signedIn, 'unknown');
});

test('claude: edit steps accept edits, read-only steps cannot write', () => {
  const edit = claude.buildArgs(req(conn('claude-code'), { permissions: 'edit' }));
  assert.ok(edit.includes('acceptEdits'));
  assert.ok(!edit.includes('--disallowedTools'));
  const ro = claude.buildArgs(req(conn('claude-code')));
  assert.equal(ro[ro.indexOf('--disallowedTools') + 1], 'Edit,Write,NotebookEdit');
});

test('codex: JSONL events become text, tokens and a thread id; cost stays unknown', async () => {
  const s = await setup({ OPENAI_API_KEY: 'sk-proj-' + 'q'.repeat(30) });
  try {
    const c = conn('codex', { billing: 'free' });
    const a = await s.adapters.codex.check(c);
    assert.equal(a.signedIn, 'yes');
    assert.equal(a.detectedBilling, 'free');
    const r = await s.adapters.codex.run(req(c, { permissions: 'edit' }));
    assert.equal(r.ok, true);
    assert.equal(r.sessionId, 'thread-abc');
    assert.match(r.text, /Built it/);
    assert.deepEqual(r.usage.inputTokens, { known: true, value: 315, source: 'reported' });
    assert.deepEqual(r.usage.cachedInputTokens, { known: true, value: 24448, source: 'reported' });
    assert.deepEqual(r.usage.outputTokens, { known: true, value: 122, source: 'reported' }, 'reasoning tokens are already inside output_tokens');
    assert.equal(r.usage.costUsd.known, false);
    const calls = await s.calls();
    assert.ok(calls.every((call) => call.env.OPENAI_API_KEY === 'unset'));
    const exec = calls.find((call) => call.argv[0] === 'exec');
    assert.deepEqual(exec.argv.slice(0, 4), ['exec', '--json', '--sandbox', 'workspace-write']);
    assert.equal(exec.argv.at(-1), '-', 'prompt goes over stdin');
    assert.ok(!exec.argv.some((a) => a.includes('Switchboard relay')), 'prompt is not on the command line');
  } finally {
    await s.cleanup();
  }
});

test('codex: quota and signed-out states', async () => {
  const q = await setup({ FAKE_MODE: 'quota' });
  try {
    const r = await q.adapters.codex.run(req(conn('codex')));
    assert.equal(r.error?.kind, 'quota');
  } finally {
    await q.cleanup();
  }
  const out = await setup({ FAKE_MODE: 'signed-out' });
  try {
    const a = await out.adapters.codex.check(conn('codex'));
    assert.equal(a.signedIn, 'no');
  } finally {
    await out.cleanup();
  }
  assert.equal(codex.parseLoginStatus('API key configured - sk-proj-***ABCD', 0, 'free').billing, 'api-key');
  assert.equal(codex.parseLoginStatus('Logged in using Amazon Bedrock API key', 0, 'free').billing, 'api-key');
  assert.equal(codex.parseLoginStatus('Logged in using personal access token', 0, 'free').billing, 'unknown');
  assert.equal(codex.parseLoginStatus('something new', 0, 'free').billing, 'unknown');
  const key = await setup({ FAKE_MODE: 'api-key' });
  try {
    const a = await key.adapters.codex.check(conn('codex', { billing: 'free' }));
    assert.equal(a.detectedBilling, 'api-key');
    assert.doesNotMatch(JSON.stringify(a), /ABCD/, 'masked key is never kept');
  } finally {
    await key.cleanup();
  }
  const noGit = await setup({ FAKE_MODE: 'no-git' });
  try {
    const r = await noGit.adapters.codex.run(req(conn('codex')));
    assert.match(r.error?.message ?? '', /git repository/);
  } finally {
    await noGit.cleanup();
  }
});

test('gemini: stats tokens are read when present and unknown when not', async () => {
  const s = await setup();
  try {
    const a = await s.adapters.gemini.check(conn('gemini'));
    assert.equal(a.installed, true);
    assert.equal(a.detectedBilling, 'unknown');
    const r = await s.adapters.gemini.run(req(conn('gemini')));
    assert.equal(r.ok, true);
    assert.deepEqual(r.usage.inputTokens, { known: true, value: 1000, source: 'reported' });
    assert.deepEqual(r.usage.outputTokens, { known: true, value: 350, source: 'reported' });
    assert.match(r.warnings.join(' '), /read-only is not verified/);
  } finally {
    await s.cleanup();
  }
  const bare = gemini.parseOutput(JSON.stringify({ response: 'hi', stats: {} }));
  assert.equal(bare.usage.inputTokens.known, false);
  for (const [mode, kind, msg] of [['turn-limit', 'failed', /turn limit/], ['quota', 'quota', /RESOURCE_EXHAUSTED/]]) {
    const s2 = await setup({ FAKE_MODE: mode });
    try {
      const r = await s2.adapters.gemini.run(req(conn('gemini')));
      assert.equal(r.error?.kind, kind);
      assert.match(r.error?.message ?? '', msg);
    } finally {
      await s2.cleanup();
    }
  }
});

test('cursor/grok: defensive parsing with and without usage, plain text fallback', async () => {
  for (const [mode, hasUsage] of [['ok', true], ['no-usage', false], ['plain', false]]) {
    const s = await setup({ FAKE_MODE: mode });
    try {
      const c = conn('cursor');
      const a = await s.adapters.cursor.check(c);
      assert.match(a.notes[0], /using `grok`/);
      const r = await s.adapters.cursor.run(req(c, { permissions: 'edit' }));
      assert.equal(r.ok, true, mode);
      assert.match(r.text, /## Handoff/);
      assert.equal(r.usage.inputTokens.known, hasUsage, mode);
      assert.match(r.warnings.join(' '), /always-approve/);
      const call = (await s.calls()).find((x) => x.argv.includes('-p'));
      assert.equal(call.argv[0], '--no-auto-update');
      assert.ok(call.argv.includes('--always-approve'));
    } finally {
      await s.cleanup();
    }
  }
  assert.deepEqual(cursor.buildArgs(req(conn('cursor')), 'cursor-agent').slice(-2), ['--output-format', 'json']);
});

test('a real-adapter relay: Claude plans, Codex builds, Gemini reviews (fake CLIs)', async () => {
  const s = await setup();
  try {
    const connections = [
      conn('claude-code', { id: 'claude-pro', roles: ['plan'] }),
      conn('codex', { id: 'codex-free', billing: 'free', roles: ['build'] }),
      conn('gemini', { id: 'gemini', billing: 'free', billingConfirmed: true, roles: ['review'] }),
    ];
    /** @type {any[]} */
    const ledger = [];
    const run = await runRelay({
      task: 'Add input validation',
      steps: [{ role: 'plan' }, { role: 'build' }, { role: 'review' }],
      connections,
      adapters: s.adapters,
      ledger: { entries: () => ledger, append: (e) => void ledger.push(e) },
      memory: [],
      skills: [],
      cwd: s.dir,
    });
    assert.equal(run.status, 'completed', JSON.stringify(run.steps.map((x) => x.routing)));
    assert.deepEqual(run.steps.map((x) => x.connectionId), ['claude-pro', 'codex-free', 'gemini']);
    assert.match(run.steps[1].context?.manifest[0].title ?? '', /claude-pro/);
    assert.equal(run.totals?.costUsd.complete, false, 'Codex and Gemini report no cost');
    assert.equal(ledger.length, 3);
  } finally {
    await s.cleanup();
  }
});

test('an unconfirmed Gemini connection is skipped with a clear reason', async () => {
  const s = await setup();
  try {
    const run = await runRelay({
      task: 't',
      steps: [{ role: 'review', agent: 'gemini' }],
      connections: [conn('gemini', { id: 'gemini', billing: 'free' })],
      adapters: s.adapters,
      ledger: { entries: () => [], append: () => {} },
      memory: [],
      skills: [],
      cwd: s.dir,
    });
    assert.equal(run.status, 'blocked');
    assert.match(run.steps[0].error?.message ?? '', /confirm-billing/);
  } finally {
    await s.cleanup();
  }
});

test('claude: hitting the turn limit is a plain failure, even when the answer mentions limits', async () => {
  const s = await setup({ FAKE_MODE: 'max-turns' });
  try {
    const r = await s.adapters['claude-code'].run(req(conn('claude-code')));
    assert.equal(r.ok, false);
    assert.equal(r.error?.kind, 'failed');
    assert.match(r.error?.message ?? '', /turn limit/);
  } finally {
    await s.cleanup();
  }
});

test('quota and sign-in errors come from the CLI, never from the model output', () => {
  const p = { code: 1, stdout: JSON.stringify({ type: 'item', text: 'We hit a rate limit here; please log in to the admin page first.' }), stderr: '', timedOut: false, cancelled: false, truncated: false, spawnError: null };
  assert.equal(processError(p, 'Codex', '').kind, 'failed');
  assert.equal(processError({ ...p, stderr: 'Error: rate limit exceeded, try again later' }, 'Codex', '').kind, 'quota');
  assert.equal(processError(p, 'Codex', 'usage limit reached').kind, 'quota');
});

test('gemini: token fields it did not report stay unknown, not 0', () => {
  const only = gemini.parseOutput(JSON.stringify({ response: 'ok', stats: { models: { 'gemini-x': { tokens: { prompt: 5000 } } } } }));
  assert.deepEqual(only.usage.inputTokens, { known: true, value: 5000, source: 'reported' });
  assert.equal(only.usage.outputTokens.known, false);
  assert.equal(only.usage.cachedInputTokens.known, false);
  const full = gemini.parseOutput(JSON.stringify({ response: 'ok', stats: { models: { a: { tokens: { prompt: 900, cached: 400, candidates: 50, thoughts: 25 } } } } }));
  assert.equal(full.usage.inputTokens.value, 500);
  assert.equal(full.usage.cachedInputTokens.value, 400);
  assert.equal(full.usage.outputTokens.value, 75);
  // Two models, one without cache numbers: the cached total is not fully known.
  const mixed = gemini.parseOutput(JSON.stringify({ response: 'ok', stats: { models: { a: { tokens: { prompt: 10, cached: 5, candidates: 1 } }, b: { tokens: { prompt: 20, candidates: 2 } } } } }));
  assert.equal(mixed.usage.cachedInputTokens.known, false);
  assert.equal(mixed.usage.outputTokens.value, 3);
});
