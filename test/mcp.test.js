import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtemp, rm, mkdir, writeFile, readdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { openApp } from '../src/node/app.js';
import { openProject, openHome } from '../src/node/store.js';
import { createMcpHandler, callerProvider, PROTOCOL_VERSIONS, TOOLS } from '../src/node/mcp.js';
import { demoCrew } from '../src/core/mock-adapter.js';

const CLI = fileURLToPath(new URL('../src/cli.js', import.meta.url));
/** @type {string} */
let dir;
/** @type {string} */
let projectDir;
/** @type {string} */
let home;

before(async () => {
  dir = await mkdtemp(join(tmpdir(), 'switchboard-mcp-'));
  projectDir = join(dir, 'project');
  home = join(dir, 'home');
  await mkdir(projectDir, { recursive: true });
  const project = openProject(projectDir);
  await project.init();
  await project.saveMemory({ title: 'Stack', body: 'Node 24, zero dependencies.', tags: ['build'] });
  await project.saveMemory({ title: 'Codex only', body: 'Use the workspace-write sandbox.', tags: [], agents: ['codex'] });
  await project.saveSkill({ name: 'test-first', description: 'Write the failing test first', body: '1. Reproduce.\n2. Fix.' });
  const crew = demoCrew();
  crew.push({ id: 'sage', provider: 'mock', label: 'Sage (mock helper)', billing: 'free', limits: [], allowPaid: false, enabled: true, roles: [], options: { usage: 'full', delayMs: 0 } });
  await openHome(home).saveConnections(crew);
});

after(async () => {
  await rm(dir, { recursive: true, force: true });
});

/**
 * @param {{ client?: string, env?: NodeJS.ProcessEnv, notify?: (m: any) => void }} [o]
 */
async function session(o = {}) {
  const env = { ...process.env, SWITCHBOARD_HOME: home, ...(o.env ?? {}) };
  delete env.SWITCHBOARD_AGENT;
  Object.assign(env, o.env ?? {});
  const app = openApp({ cwd: projectDir, env });
  const mcp = createMcpHandler({ app, env, notify: o.notify, version: '9.9.9' });
  let id = 0;
  /** @param {string} method @param {object} [params] */
  const call = async (method, params = {}) => /** @type {any} */ (await mcp.handle({ jsonrpc: '2.0', id: ++id, method, params }));
  await call('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: o.client ?? 'test-client', version: '1' } });
  /** @param {string} name @param {object} [args] @param {object} [meta] */
  const tool = async (name, args = {}, meta) => {
    const r = await call('tools/call', { name, arguments: args, ...(meta ? { _meta: meta } : {}) });
    return { text: r.result?.content?.[0]?.text ?? '', isError: r.result?.isError, raw: r };
  };
  return { mcp, call, tool };
}

test('initialize negotiates a version it supports and names itself', async () => {
  const app = openApp({ cwd: projectDir, env: { ...process.env, SWITCHBOARD_HOME: home } });
  const mcp = createMcpHandler({ app, version: '1.2.3' });
  const ok = /** @type {any} */ (await mcp.handle({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-03-26', clientInfo: { name: 'claude-code' } } }));
  assert.equal(ok.result.protocolVersion, '2025-03-26');
  assert.equal(ok.result.serverInfo.name, 'switchboard');
  assert.equal(ok.result.serverInfo.version, '1.2.3');
  assert.ok(ok.result.capabilities.tools);
  const future = /** @type {any} */ (await mcp.handle({ jsonrpc: '2.0', id: 2, method: 'initialize', params: { protocolVersion: '2099-01-01' } }));
  assert.equal(future.result.protocolVersion, PROTOCOL_VERSIONS[0]);
  assert.equal(await mcp.handle({ jsonrpc: '2.0', method: 'notifications/initialized' }), null);
});

test('newer clients probing server/discover get method-not-found and fall back', async () => {
  const { call } = await session();
  const r = await call('server/discover');
  assert.equal(r.error.code, -32601);
});

test('lists every tool with a schema; unknown tools are protocol errors', async () => {
  const { call } = await session();
  const r = await call('tools/list');
  assert.deepEqual(r.result.tools.map((/** @type {any} */ t) => t.name), TOOLS.map((t) => t.name));
  for (const t of r.result.tools) assert.equal(t.inputSchema.type, 'object');
  const bad = await call('tools/call', { name: 'nope', arguments: {} });
  assert.equal(bad.error.code, -32602);
});

test('callers are recognised from their client name', () => {
  assert.equal(callerProvider('claude-code'), 'claude-code');
  assert.equal(callerProvider('codex-mcp-client'), 'codex');
  assert.equal(callerProvider('gemini-cli-mcp-client'), 'gemini');
  assert.equal(callerProvider('something-else'), null);
});

test('memory respects per-agent scoping', async () => {
  const asCodex = await session({ client: 'codex-mcp-client' });
  const codexView = await asCodex.tool('switchboard_memory');
  assert.match(codexView.text, /Stack/);
  assert.match(codexView.text, /Codex only/);
  const asClaude = await session({ client: 'claude-code' });
  const claudeView = await asClaude.tool('switchboard_memory');
  assert.match(claudeView.text, /Stack/);
  assert.doesNotMatch(claudeView.text, /Codex only/);
  const tagged = await asClaude.tool('switchboard_memory', { tags: ['nothing'] });
  assert.match(tagged.text, /No shared memory matches/);
});

test('remember saves notes and refuses credentials', async () => {
  const { tool } = await session();
  const saved = await tool('switchboard_remember', { title: 'Package manager', body: 'npm, no lockfile changes without asking.' });
  assert.equal(saved.isError, false);
  assert.match((await tool('switchboard_memory', { query: 'lockfile' })).text, /Package manager/);
  const secret = await tool('switchboard_remember', { title: 'Key', body: `ANTHROPIC_API_KEY=sk-ant-api03-${'x'.repeat(40)}` });
  assert.equal(secret.isError, true);
  const missing = await tool('switchboard_remember', { title: 'No body' });
  assert.equal(missing.isError, true);
});

test('skills list and read', async () => {
  const { tool } = await session();
  assert.match((await tool('switchboard_skills')).text, /test-first: Write the failing test first/);
  assert.match((await tool('switchboard_skills', { name: 'test-first' })).text, /Reproduce/);
  assert.equal((await tool('switchboard_skills', { name: 'missing' })).isError, true);
});

test('ask gets a read-only answer from another agent, with usage and progress', async () => {
  /** @type {any[]} */
  const notes = [];
  const { tool } = await session({ notify: (m) => notes.push(m) });
  const r = await tool('switchboard_ask', { question: 'Is the footer accessible?', role: 'review' }, { progressToken: 'p1' });
  assert.equal(r.isError, false, r.text);
  assert.match(r.text, /^charlie answered/);
  assert.match(r.text, /switchboard: .*Saved as run/);
  assert.ok(notes.some((n) => n.method === 'notifications/progress' && n.params.progressToken === 'p1'));
  const run = await openProject(projectDir).loadRun('last');
  assert.equal(run?.steps[0].permissions, 'read-only');
  assert.equal((await openHome(home).listActive()).length, 0, 'the ask unregisters when done');
});

test('ask names the agent it wants and reports when nobody can answer', async () => {
  const { tool } = await session();
  const r = await tool('switchboard_ask', { question: 'Quick plan?', agent: 'sage', role: 'plan' });
  assert.match(r.text, /^sage answered/);
  const nobody = await tool('switchboard_ask', { question: 'Hi', agent: 'not-connected' });
  assert.equal(nobody.isError, true);
  assert.match(nobody.text, /No connected agent called/);
});

test('a cancel that arrives right away stops the ask before any agent starts', async () => {
  const app = openApp({ cwd: projectDir, env: { ...process.env, SWITCHBOARD_HOME: home } });
  const mcp = createMcpHandler({ app, env: { SWITCHBOARD_HOME: home } });
  await mcp.handle({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', clientInfo: { name: 'claude-code' } } });
  const pending = mcp.handle({ jsonrpc: '2.0', id: 7, method: 'tools/call', params: { name: 'switchboard_ask', arguments: { question: 'Review?', role: 'review' } } });
  await mcp.handle({ jsonrpc: '2.0', method: 'notifications/cancelled', params: { requestId: 7 } });
  const r = /** @type {any} */ (await pending);
  assert.equal(r.result.isError, true);
  assert.match(r.result.content[0].text, /Cancel/i);
});

test('ask refuses to start agents from inside a switchboard-started agent', async () => {
  const { tool } = await session({ env: { SWITCHBOARD_AGENT: '1' } });
  const r = await tool('switchboard_ask', { question: 'loop?' });
  assert.equal(r.isError, true);
  assert.match(r.text, /loop/);
  assert.equal((await tool('switchboard_memory')).isError, false, 'reading memory still works');
});

test('ask waits while a relay is running', async () => {
  const release = await openHome(home).registerActive({ kind: 'relay', task: 'Build the footer' });
  try {
    const { tool } = await session();
    const r = await tool('switchboard_ask', { question: 'Review?' });
    assert.equal(r.isError, true);
    assert.match(r.text, /Build the footer/);
  } finally {
    await release();
  }
});

test('a relay left behind by a crashed process does not block asks', async () => {
  await mkdir(join(home, 'active'), { recursive: true });
  await writeFile(join(home, 'active', '999999-stale.json'), JSON.stringify({ pid: 2 ** 22 + 12345, kind: 'relay', task: 'old', startedAt: '2026-01-01T00:00:00Z' }));
  assert.deepEqual(await openHome(home).listActive(), []);
  assert.deepEqual(await readdir(join(home, 'active')), []);
});

test('switchboard mcp speaks newline-delimited JSON-RPC on stdout only', async () => {
  const env = { ...process.env, SWITCHBOARD_HOME: home, NO_COLOR: '1' };
  delete env.SWITCHBOARD_AGENT;
  const child = spawn(process.execPath, [CLI, 'mcp'], { cwd: projectDir, env, stdio: ['pipe', 'pipe', 'pipe'] });
  let stdout = '';
  child.stdout.on('data', (d) => (stdout += d));
  const send = (/** @type {object} */ m) => child.stdin.write(`${JSON.stringify(m)}\n`);
  send({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'claude-code', version: 'test' } } });
  send({ jsonrpc: '2.0', method: 'notifications/initialized' });
  send({ jsonrpc: '2.0', id: 2, method: 'tools/list' });
  send({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'switchboard_memory', arguments: {} } });
  child.stdin.write('not json\n');
  await new Promise((r) => setTimeout(r, 600));
  child.stdin.end();
  const code = await new Promise((r) => child.on('close', r));
  assert.equal(code, 0);
  const lines = stdout.trim().split('\n');
  const messages = lines.map((l) => JSON.parse(l));
  assert.equal(messages.find((m) => m.id === 1)?.result.serverInfo.name, 'switchboard');
  assert.ok(messages.find((m) => m.id === 2)?.result.tools.length >= 6);
  assert.match(messages.find((m) => m.id === 3)?.result.content[0].text, /Stack/);
  assert.equal(messages.find((m) => m.id === null)?.error.code, -32700);
});
