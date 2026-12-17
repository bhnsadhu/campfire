import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { request } from 'node:http';
import { mkdtemp, rm, mkdir, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openApp } from '../src/node/app.js';
import { openProject, openHome } from '../src/node/store.js';
import { createUiServer } from '../src/node/server.js';
import { demoCrew } from '../src/core/mock-adapter.js';

const TOKEN = 'test-token-for-switchboard';
/** @type {string} */
let dir;
/** @type {ReturnType<typeof createUiServer>} */
let ui;
/** @type {number} */
let port;

before(async () => {
  dir = await mkdtemp(join(tmpdir(), 'switchboard-server-'));
  const projectDir = join(dir, 'project');
  const uiDir = join(dir, 'ui');
  await mkdir(projectDir, { recursive: true });
  await mkdir(uiDir, { recursive: true });
  await writeFile(join(uiDir, 'index.html'), '<!doctype html><title>ui</title>');
  await writeFile(join(dir, 'secret.txt'), 'outside the ui folder');
  await openProject(projectDir).init();
  const home = join(dir, 'home');
  await openHome(home).saveConnections(demoCrew({ delayMs: 120 }));
  const app = openApp({ cwd: projectDir, env: { ...process.env, SWITCHBOARD_HOME: home } });
  ui = createUiServer(app, { token: TOKEN, uiDir });
  port = await ui.listen(0);
});

after(async () => {
  await ui.close();
  await rm(dir, { recursive: true, force: true });
});

/**
 * @param {string} method
 * @param {string} path
 * @param {{ headers?: Record<string, string>, body?: unknown, auth?: boolean }} [o]
 * @returns {Promise<{ status: number, headers: import('node:http').IncomingHttpHeaders, text: string, json: any }>}
 */
function call(method, path, o = {}) {
  const headers = { host: `127.0.0.1:${port}`, ...(o.auth === false ? {} : { authorization: `Bearer ${TOKEN}` }), ...(o.headers ?? {}) };
  const payload = o.body === undefined ? undefined : typeof o.body === 'string' ? o.body : JSON.stringify(o.body);
  if (payload !== undefined && !Object.keys(headers).some((k) => k.toLowerCase() === 'content-type')) headers['content-type'] = 'application/json';
  return new Promise((resolve, reject) => {
    const req = request({ host: '127.0.0.1', port, method, path, headers }, (res) => {
      let text = '';
      res.setEncoding('utf8');
      res.on('data', (d) => (text += d));
      res.on('end', () => {
        let json = null;
        try {
          json = JSON.parse(text);
        } catch {}
        resolve({ status: res.statusCode ?? 0, headers: res.headers, text, json });
      });
    });
    req.on('error', reject);
    if (payload !== undefined) req.write(payload);
    req.end();
  });
}

/**
 * Collect server-sent events until `stop` returns true.
 * @param {(event: string, data: any) => boolean} stop
 */
function listen(stop) {
  return new Promise((resolve, reject) => {
    /** @type {{ event: string, data: any }[]} */
    const seen = [];
    const req = request({ host: '127.0.0.1', port, path: '/api/events', headers: { host: `127.0.0.1:${port}`, authorization: `Bearer ${TOKEN}` } }, (res) => {
      let buf = '';
      res.setEncoding('utf8');
      res.on('data', (d) => {
        buf += d;
        let i;
        while ((i = buf.indexOf('\n\n')) >= 0) {
          const frame = buf.slice(0, i);
          buf = buf.slice(i + 2);
          const event = /^event: (.+)$/m.exec(frame)?.[1];
          const data = /^data: (.+)$/m.exec(frame)?.[1];
          if (!event || !data) continue;
          const parsed = JSON.parse(data);
          seen.push({ event, data: parsed });
          if (stop(event, parsed)) {
            req.destroy();
            resolve(seen);
          }
        }
      });
    });
    req.on('error', (err) => (/** @type {any} */ (err).code === 'ECONNRESET' ? undefined : reject(err)));
    req.end();
  });
}

test('only answers requests addressed to itself (DNS rebinding)', async () => {
  const r = await call('GET', '/api/status', { headers: { host: `evil.example:${port}` } });
  assert.equal(r.status, 421);
});

test('the API needs the session token', async () => {
  assert.equal((await call('GET', '/api/status', { auth: false })).status, 401);
  assert.equal((await call('GET', '/api/status', { headers: { authorization: 'Bearer nope' } })).status, 401);
  const r = await call('GET', '/api/status');
  assert.equal(r.status, 200);
  assert.deepEqual(r.json.connections.map((/** @type {any} */ x) => x.connection.id), ['alpha', 'bravo', 'charlie']);
  assert.equal(r.headers['access-control-allow-origin'], undefined);
});

test('the terminal link trades the token for a strict, http-only cookie', async () => {
  assert.equal((await call('GET', '/?t=wrong', { auth: false })).status, 401);
  const r = await call('GET', `/?t=${TOKEN}`, { auth: false });
  assert.equal(r.status, 303);
  const cookie = String(r.headers['set-cookie']);
  assert.match(cookie, new RegExp(`^switchboard_session_${port}=`), 'one cookie per dashboard port');
  assert.match(cookie, /HttpOnly/);
  assert.match(cookie, /SameSite=Strict/);
  const viaCookie = await call('GET', '/api/status', { auth: false, headers: { cookie: cookie.split(';')[0] } });
  assert.equal(viaCookie.status, 200);
  const page = await call('GET', '/', { auth: false, headers: { cookie: cookie.split(';')[0] } });
  assert.equal(page.status, 200);
  assert.match(String(page.headers['content-security-policy']), /frame-ancestors 'none'/);
});

test('changes from other sites are refused', async () => {
  const body = { title: 'x', body: 'y' };
  assert.equal((await call('POST', '/api/memory', { body, headers: { origin: 'http://evil.example' } })).status, 403);
  assert.equal((await call('POST', '/api/memory', { body, headers: { 'sec-fetch-site': 'cross-site' } })).status, 403);
  assert.equal((await call('POST', '/api/memory', { body: 'title=x', headers: { 'content-type': 'application/x-www-form-urlencoded' } })).status, 415);
});

test('memory: add, list, refuse secrets, remove', async () => {
  const added = await call('POST', '/api/memory', { body: { title: 'Stack', body: 'Node 24, no deps', tags: ['build'] }, headers: { origin: `http://127.0.0.1:${port}` } });
  assert.equal(added.status, 201);
  const list = await call('GET', '/api/memory');
  assert.ok(list.json.some((/** @type {any} */ m) => m.id === added.json.id));
  const secret = await call('POST', '/api/memory', { body: { title: 'Keys', body: `OPENAI_API_KEY=sk-proj-${'a'.repeat(40)}` } });
  assert.equal(secret.status, 422);
  assert.equal((await call('DELETE', `/api/memory/${added.json.id}`)).status, 200);
  assert.equal((await call('DELETE', `/api/memory/${added.json.id}`)).status, 404);
});

test('connecting from the dashboard keeps the same safety rules', async () => {
  const ok = await call('POST', '/api/agents', { body: { name: 'mock', id: 'delta', billing: 'free' } });
  assert.equal(ok.status, 201);
  assert.equal(ok.json.connection.id, 'delta');
  assert.equal((await call('POST', '/api/agents', { body: { name: 'mock', id: 'delta', allowPaid: true } })).status, 400);
  assert.equal((await call('POST', '/api/agents', { body: { name: 'claude', command: '/tmp/anything' } })).status, 400);
  assert.equal((await call('DELETE', '/api/agents/delta')).status, 200);
});

test('runs: edit steps need confirmation, dry runs plan without calling agents', async () => {
  const unconfirmed = await call('POST', '/api/runs', { body: { task: 'Add a footer' } });
  assert.equal(unconfirmed.status, 409);
  assert.equal(unconfirmed.json.code, 'confirm-edits');
  const dry = await call('POST', '/api/runs', { body: { task: 'Add a footer', dryRun: true } });
  assert.equal(dry.status, 200);
  assert.equal(dry.json.status, 'planned');
  assert.ok(dry.json.steps.every((/** @type {any} */ s) => s.status === 'planned'));
});

test('runs stream progress and finish with usage', async () => {
  const events = listen((event) => event === 'run:end');
  await new Promise((r) => setTimeout(r, 50));
  const started = await call('POST', '/api/runs', { body: { task: 'Add a footer', confirmEdits: true } });
  assert.equal(started.status, 202);
  const busy = await call('POST', '/api/runs', { body: { task: 'Another', confirmEdits: true } });
  assert.equal(busy.status, 409);
  const seen = await events;
  const types = seen.map((e) => e.event);
  assert.ok(types.includes('hello'));
  assert.ok(types.includes('step:start'));
  assert.ok(types.includes('step:end'));
  const end = seen.find((e) => e.event === 'run:end');
  assert.equal(end?.data.runId, started.json.id);
  assert.equal(end?.data.run.status, 'completed');
  assert.ok(end?.data.run.steps.every((/** @type {any} */ s) => s.output === ''), 'live events leave full replies on disk');
  await new Promise((r) => setTimeout(r, 30));
  const saved = await call('GET', `/api/runs/${started.json.id}`);
  assert.equal(saved.status, 200);
  assert.equal(saved.json.status, 'completed');
  assert.ok(saved.json.steps[0].output.length > 0);
  const runs = await call('GET', '/api/runs');
  assert.equal(runs.json[0].id, started.json.id);
});

test('a running relay can be cancelled', async () => {
  const events = listen((event) => event === 'run:end');
  await new Promise((r) => setTimeout(r, 50));
  const started = await call('POST', '/api/runs', { body: { task: 'Long task', confirmEdits: true } });
  assert.equal(started.status, 202);
  assert.equal((await call('POST', `/api/runs/${started.json.id}/cancel`)).status, 202);
  const seen = await events;
  assert.equal(seen.find((e) => e.event === 'run:end')?.data.run.status, 'cancelled');
  assert.equal((await call('POST', `/api/runs/${started.json.id}/cancel`)).status, 409);
});

test('static files stay inside their folders', async () => {
  assert.equal((await call('GET', '/')).status, 200);
  assert.equal((await call('GET', '/..%2fsecret.txt')).status, 404);
  assert.equal((await call('GET', '/%2e%2e/secret.txt')).status, 404);
  const core = await call('GET', '/core/measure.js');
  assert.equal(core.status, 200);
  assert.match(String(core.headers['content-type']), /javascript/);
  assert.equal((await call('GET', '/core/../node/store.js')).status, 404);
});

test('two quick run requests start exactly one relay', async () => {
  const [a, b] = await Promise.all([
    call('POST', '/api/runs', { body: { task: 'One', confirmEdits: true } }),
    call('POST', '/api/runs', { body: { task: 'Two', confirmEdits: true } }),
  ]);
  assert.deepEqual([a.status, b.status].sort(), [202, 409]);
  const id = (a.status === 202 ? a : b).json.id;
  const done = listen((event, data) => event === 'run:end' && data.runId === id);
  await call('POST', `/api/runs/${id}/cancel`);
  await done;
});

test('bad names and targets are 400s, not crashes', async () => {
  assert.equal((await call('GET', '/api/runs/a%20b')).status, 400);
  assert.equal((await call('DELETE', '/api/memory/%E0')).status, 400);
  assert.equal((await call('GET', '/api/sync?targets=nope')).status, 400);
});

test('usage and suggestions are available to the dashboard', async () => {
  const usage = await call('GET', '/api/usage?hours=5');
  assert.equal(usage.status, 200);
  assert.equal(usage.json.hours, 5);
  const suggestions = await call('GET', '/api/suggest');
  assert.equal(suggestions.status, 200);
  assert.ok(Array.isArray(suggestions.json));
});
