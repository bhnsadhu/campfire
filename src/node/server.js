// @ts-check
// The local dashboard server behind `switchboard ui`.
//
// It only ever listens on 127.0.0.1 and treats every request as hostile until
// proven otherwise: the Host header must name this server (stops DNS
// rebinding), every API call needs the per-launch session token (from the link
// the terminal prints), and changes need a same-origin JSON request (stops
// cross-site forms). It sends no CORS headers, so other sites can't read it.
import { createServer } from 'node:http';
import { randomBytes, timingSafeEqual } from 'node:crypto';
import { readFile, stat } from 'node:fs/promises';
import { extname, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawn } from 'node:child_process';
import {
  openApp,
  requireProject,
  chooseSteps,
  startRun,
  UserError,
  agentRows,
  statusSnapshot,
  connectAgent,
  disconnectAgent,
  listRuns,
  stepsEdit,
} from './app.js';
import { openProject, assertProjectFolder } from './store.js';
import { syncContextFiles, syncSkillFolders } from './sync.js';
import { usageSummary } from '../core/report.js';
import { suggest } from '../core/catalog.js';
import { DEFAULT_RELAY } from '../core/relay.js';

/** @typedef {import('./app.js').App} App */
/** @typedef {import('../core/relay.js').RelayEvent} RelayEvent */
/** @typedef {import('../core/relay.js').RunRecord} RunRecord */
/** @typedef {import('node:http').IncomingMessage} Req */
/** @typedef {import('node:http').ServerResponse} Res */

export const DEFAULT_PORT = 4949;
const MAX_BODY = 1_000_000;
const MAX_TASK = 20_000;
const CHECK_TTL_MS = 15_000;

const MIME = /** @type {Record<string, string>} */ ({
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.json': 'application/json; charset=utf-8',
  '.woff2': 'font/woff2',
  '.txt': 'text/plain; charset=utf-8',
});

const CSP = [
  "default-src 'self'",
  "img-src 'self' data:",
  "style-src 'self' 'unsafe-inline'",
  "script-src 'self'",
  "connect-src 'self'",
  "font-src 'self'",
  "frame-ancestors 'none'",
  "base-uri 'none'",
  "form-action 'none'",
].join('; ');

class HttpError extends Error {
  /** @param {number} status @param {string} message @param {Record<string, unknown>} [extra] */
  constructor(status, message, extra) {
    super(message);
    this.status = status;
    this.extra = extra;
  }
}

/**
 * Agent checks run local CLI commands (`claude auth status`, `codex login status`).
 * A dashboard that refreshes shouldn't spawn them on every request.
 * @param {App['adapters']} adapters
 */
function cacheChecks(adapters) {
  /** @type {Map<string, { at: number, value: Promise<any> }>} */
  const cache = new Map();
  /** @type {App['adapters']} */
  const wrapped = {};
  for (const [id, adapter] of Object.entries(adapters)) {
    const proxy = Object.create(adapter);
    proxy.check = (/** @type {any} */ conn) => {
      const key = `${id}:${JSON.stringify(conn)}`;
      const hit = cache.get(key);
      if (hit && Date.now() - hit.at < CHECK_TTL_MS) return hit.value;
      const value = adapter.check(conn);
      cache.set(key, { at: Date.now(), value });
      value.catch(() => cache.delete(key));
      return value;
    };
    wrapped[id] = proxy;
  }
  return { adapters: wrapped, clear: () => cache.clear() };
}

/**
 * A run as the dashboard needs it while it's live: full replies stay on disk.
 * @param {RunRecord} run
 */
function compactRun(run) {
  return {
    ...run,
    steps: run.steps.map((s) => ({ ...s, output: '', outputChars: s.output.length })),
  };
}

/** @param {string} a @param {string} b */
function sameSecret(a, b) {
  const x = Buffer.from(a);
  const y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
}

/** @param {string | undefined} header */
function cookies(header) {
  /** @type {Record<string, string>} */
  const out = {};
  for (const part of (header ?? '').split(';')) {
    const i = part.indexOf('=');
    if (i > 0) out[part.slice(0, i).trim()] = part.slice(i + 1).trim();
  }
  return out;
}

/**
 * @param {Req} req
 * @returns {Promise<any>}
 */
async function readJson(req) {
  const type = String(req.headers['content-type'] ?? '');
  if (!type.toLowerCase().startsWith('application/json')) throw new HttpError(415, 'Send JSON (Content-Type: application/json).');
  let size = 0;
  const chunks = [];
  for await (const chunk of req) {
    size += chunk.length;
    if (size > MAX_BODY) throw new HttpError(413, 'Request too large.');
    chunks.push(chunk);
  }
  if (size === 0) return {};
  try {
    const data = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    if (!data || typeof data !== 'object' || Array.isArray(data)) throw new Error('not an object');
    return data;
  } catch {
    throw new HttpError(400, 'Body must be a JSON object.');
  }
}

/** @param {unknown} v @param {string} name @param {number} [max] */
function optString(v, name, max = 2000) {
  if (v === undefined || v === null || v === '') return undefined;
  if (typeof v !== 'string') throw new HttpError(400, `${name} must be a string.`);
  if (v.length > max) throw new HttpError(400, `${name} is too long.`);
  return v;
}

/** @param {unknown} v @param {string} name */
function optStrings(v, name) {
  if (v === undefined || v === null) return undefined;
  if (typeof v === 'string') return v.split(',').map((x) => x.trim()).filter(Boolean);
  if (!Array.isArray(v) || v.some((x) => typeof x !== 'string' || x.length > 200)) throw new HttpError(400, `${name} must be a list of strings.`);
  return /** @type {string[]} */ (v);
}

/** @param {unknown} v @param {string} name */
function optBool(v, name) {
  if (v === undefined || v === null) return undefined;
  if (typeof v !== 'boolean') throw new HttpError(400, `${name} must be true or false.`);
  return v;
}

/** @param {unknown} v @param {string} name @param {number} min @param {number} max */
function optNumber(v, name, min, max) {
  if (v === undefined || v === null) return undefined;
  if (typeof v !== 'number' || !Number.isFinite(v) || v < min || v > max) throw new HttpError(400, `${name} must be a number from ${min} to ${max}.`);
  return v;
}

/**
 * @param {App} initialApp
 * @param {{ token?: string, uiDir?: string, log?: (line: string) => void }} [opts]
 */
export function createUiServer(initialApp, opts = {}) {
  const token = opts.token ?? randomBytes(24).toString('base64url');
  const uiDir = resolve(opts.uiDir ?? fileURLToPath(new URL('../../ui/', import.meta.url)));
  const coreDir = resolve(fileURLToPath(new URL('../core/', import.meta.url)));
  const log = opts.log ?? (() => {});
  const checks = cacheChecks(initialApp.adapters);
  /** @type {App} */
  let app = { ...initialApp, adapters: checks.adapters };
  /** @type {Set<Res>} */
  const clients = new Set();
  /** @type {{ id: string | null, controller: AbortController, done: Promise<unknown> } | null} */
  let active = null;
  /** @type {Set<string>} */
  let allowedHosts = new Set();
  // Cookies are shared across ports on one host, so each dashboard gets its own name.
  let cookieName = 'switchboard_session';

  /**
   * @param {string} event
   * @param {unknown} data
   */
  const broadcast = (event, data) => {
    const frame = `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
    for (const res of clients) res.write(frame);
  };

  /** @param {RelayEvent} e */
  const relayEvent = (e) => {
    if (e.type === 'step:output') {
      broadcast('step:output', { runId: e.run.id, stepId: e.step?.id, chunk: e.chunk });
      return;
    }
    broadcast(e.type, { runId: e.run.id, stepId: e.step?.id ?? null, run: compactRun(e.run) });
  };

  /**
   * @param {Res} res
   * @param {number} status
   * @param {unknown} body
   */
  const sendJson = (res, status, body) => {
    res.writeHead(status, {
      'content-type': 'application/json; charset=utf-8',
      'cache-control': 'no-store',
      'x-content-type-options': 'nosniff',
    });
    res.end(JSON.stringify(body));
  };

  /** @param {Res} res @param {number} status @param {string} html */
  const sendHtml = (res, status, html) => {
    res.writeHead(status, {
      'content-type': 'text/html; charset=utf-8',
      'cache-control': 'no-store',
      'content-security-policy': CSP,
      'x-content-type-options': 'nosniff',
      'x-frame-options': 'DENY',
      'referrer-policy': 'no-referrer',
    });
    res.end(html);
  };

  /** @param {Req} req */
  const authed = (req) => {
    const bearer = /^Bearer (.+)$/.exec(String(req.headers.authorization ?? ''))?.[1];
    const cookie = cookies(req.headers.cookie)[cookieName];
    return [bearer, cookie].some((t) => typeof t === 'string' && sameSecret(t, token));
  };

  /** @param {Req} req */
  const sameOrigin = (req) => {
    const origin = req.headers.origin;
    if (origin && !allowedHosts.has(origin.replace(/^http:\/\//, ''))) return false;
    const site = req.headers['sec-fetch-site'];
    if (site && site !== 'same-origin' && site !== 'none') return false;
    return true;
  };

  /**
   * @param {Res} res
   * @param {string} root
   * @param {string} rel
   */
  const sendFile = async (res, root, rel) => {
    let path;
    try {
      path = resolve(root, `.${decodeURIComponent(rel)}`);
    } catch {
      throw new HttpError(400, 'Bad path.');
    }
    if (path !== root && !path.startsWith(root + sep)) throw new HttpError(404, 'Not found.');
    const type = MIME[extname(path).toLowerCase()];
    if (!type) throw new HttpError(404, 'Not found.');
    const info = await stat(path).catch(() => null);
    if (!info?.isFile()) throw new HttpError(404, 'Not found.');
    const headers = /** @type {Record<string, string>} */ ({ 'content-type': type, 'cache-control': 'no-cache', 'x-content-type-options': 'nosniff' });
    if (type.startsWith('text/html')) Object.assign(headers, { 'content-security-policy': CSP, 'x-frame-options': 'DENY', 'referrer-policy': 'no-referrer' });
    res.writeHead(200, headers);
    res.end(await readFile(path));
  };

  /** @param {Req} req @param {Res} res @param {URL} url */
  const api = async (req, res, url) => {
    const method = req.method ?? 'GET';
    let parts;
    try {
      parts = url.pathname.split('/').filter(Boolean).slice(1).map((p) => decodeURIComponent(p));
    } catch {
      throw new HttpError(400, 'Bad path.');
    }
    const [resource, id, action] = parts;
    if (method !== 'GET' && method !== 'HEAD' && !sameOrigin(req)) throw new HttpError(403, 'Cross-site request refused.');

    if (resource === 'events' && method === 'GET') {
      res.writeHead(200, {
        'content-type': 'text/event-stream; charset=utf-8',
        'cache-control': 'no-store',
        connection: 'keep-alive',
        'x-content-type-options': 'nosniff',
      });
      res.write(`retry: 2000\nevent: hello\ndata: ${JSON.stringify({ activeRun: active?.id ?? null })}\n\n`);
      clients.add(res);
      const beat = setInterval(() => res.write(': keep-alive\n\n'), 15_000);
      req.on('close', () => {
        clearInterval(beat);
        clients.delete(res);
      });
      return;
    }

    if (resource === 'status' && method === 'GET') return sendJson(res, 200, { ...(await statusSnapshot(app)), activeRun: active?.id ?? null });

    if (resource === 'init' && method === 'POST') {
      assertProjectFolder(app.cwd, app.env);
      const project = openProject(app.cwd);
      const { created } = await project.init();
      if (!(await project.loadPipeline('relay'))) await project.savePipeline('relay', DEFAULT_RELAY);
      app = { ...openApp({ cwd: app.cwd, env: app.env }), adapters: checks.adapters };
      return sendJson(res, created ? 201 : 200, { root: app.root, created });
    }

    if (resource === 'agents') {
      if (method === 'GET' && !id) return sendJson(res, 200, await agentRows(app));
      if (method === 'POST' && !id) {
        const body = await readJson(req);
        const name = optString(body.name, 'name', 60);
        if (!name) throw new HttpError(400, 'Say which agent: name is claude, codex, gemini, cursor or an existing id.');
        if ('command' in body) throw new HttpError(400, 'Custom binaries can only be set from the terminal: switchboard connect --command.');
        checks.clear();
        const result = await connectAgent(app, name, {
          id: optString(body.id, 'id', 40),
          label: optString(body.label, 'label', 80),
          billing: optString(body.billing, 'billing', 20),
          confirmBilling: optBool(body.confirmBilling, 'confirmBilling'),
          plan: optString(body.plan, 'plan', 40),
          limits: body.limits === null ? null : optStrings(body.limits, 'limits'),
          roles: optStrings(body.roles, 'roles'),
          model: optString(body.model, 'model', 80),
          allowPaid: optBool(body.allowPaid, 'allowPaid'),
          enabled: optBool(body.enabled, 'enabled'),
        });
        checks.clear();
        const { facts, ...rest } = result;
        return sendJson(res, result.isNew ? 201 : 200, rest);
      }
      if (method === 'DELETE' && id) {
        const result = await disconnectAgent(app, id);
        checks.clear();
        return sendJson(res, 200, result);
      }
    }

    if (resource === 'runs') {
      if (method === 'GET' && !id) return sendJson(res, 200, await listRuns(app));
      if (method === 'GET' && id) {
        const { project } = requireProject(app);
        const run = await project.loadRun(id);
        if (!run) throw new HttpError(404, `No run "${id}".`);
        return sendJson(res, 200, run);
      }
      if (method === 'POST' && id && action === 'cancel') {
        if (!active || active.id !== id) throw new HttpError(409, 'That run is not running.');
        active.controller.abort();
        return sendJson(res, 202, { cancelling: id });
      }
      if (method === 'POST' && !id) return startRunFromApi(req, res);
    }

    if (resource === 'usage' && method === 'GET') {
      const hours = Math.min(24 * 30, Math.max(1, Math.round(Number(url.searchParams.get('hours') ?? 24)) || 24));
      const [connections, ledger] = await Promise.all([app.home.loadConnections(), app.home.readLedger()]);
      return sendJson(res, 200, { hours, ...usageSummary(connections, ledger, Date.now(), hours) });
    }

    if (resource === 'memory') {
      const { project } = requireProject(app);
      if (method === 'GET' && !id) return sendJson(res, 200, await project.loadMemory());
      if (method === 'POST' && !id) {
        const body = await readJson(req);
        const title = optString(body.title, 'title', 200);
        const text = optString(body.body, 'body', 50_000);
        if (!title || !text) throw new HttpError(400, 'Memory needs a title and some text.');
        const entry = await project.saveMemory({ title, body: text, tags: optStrings(body.tags, 'tags') ?? [], agents: optStrings(body.agents, 'agents') ?? [] });
        return sendJson(res, 201, entry);
      }
      if (method === 'DELETE' && id) {
        if (!(await project.deleteMemory(id))) throw new HttpError(404, `No memory "${id}".`);
        return sendJson(res, 200, { removed: id });
      }
    }

    if (resource === 'skills') {
      const { project } = requireProject(app);
      if (method === 'GET' && !id) return sendJson(res, 200, await project.loadSkills());
      if (method === 'POST' && !id) {
        const body = await readJson(req);
        const name = optString(body.name, 'name', 80);
        const description = optString(body.description, 'description', 1000);
        if (!name || !description) throw new HttpError(400, 'A skill needs a name and a one-line description.');
        const saved = await project.saveSkill({ name, description, body: optString(body.body, 'body', 100_000) ?? '' });
        return sendJson(res, 201, { name: saved });
      }
      if (method === 'DELETE' && id) {
        if (!(await project.deleteSkill(id))) throw new HttpError(404, `No skill "${id}".`);
        return sendJson(res, 200, { removed: id });
      }
    }

    if (resource === 'sync' && (method === 'GET' || method === 'POST')) {
      const { project, root } = requireProject(app);
      const body = method === 'POST' ? await readJson(req) : {};
      const targets = optStrings(method === 'POST' ? body.targets : url.searchParams.get('targets') ?? undefined, 'targets') ?? ['agents', 'claude'];
      const [memory, skills] = await Promise.all([project.loadMemory(), project.loadSkills()]);
      const write = method === 'POST' && body.write === true;
      const files = await syncContextFiles({ root, memory, skills, targets, write, connections: await app.home.loadConnections() });
      return sendJson(res, 200, { files, skills: await syncSkillFolders({ root, skills, targets, write }) });
    }

    if (resource === 'suggest' && method === 'GET') return sendJson(res, 200, suggest(await app.home.loadConnections()));

    throw new HttpError(404, 'Not found.');
  };

  /** @param {Req} req @param {Res} res */
  const startRunFromApi = async (req, res) => {
    const body = await readJson(req);
    const task = optString(body.task, 'task', MAX_TASK)?.trim();
    if (!task) throw new HttpError(400, 'Describe the task for your agents.');
    if (active) throw new HttpError(409, 'A relay is already running. Wait for it or cancel it first.', { activeRun: active.id });
    const dryRun = optBool(body.dryRun, 'dryRun') ?? false;
    // Claim the slot before any await, so two quick requests can't both start.
    const controller = new AbortController();
    const current = { id: /** @type {string | null} */ (null), controller, done: /** @type {Promise<unknown>} */ (Promise.resolve()) };
    if (!dryRun) active = current;
    const release = () => {
      if (active === current) active = null;
    };
    /** @type {Parameters<typeof startRun>[1]} */
    let options;
    try {
      const connections = await app.home.loadConnections();
      const steps = await chooseSteps(app, { pipeline: optString(body.pipeline, 'pipeline', 80), steps: optString(body.steps, 'steps', 500) }, connections);
      if (!dryRun && stepsEdit(steps) && body.confirmEdits !== true) {
        throw new HttpError(409, `Agents will edit files in ${app.root}. Confirm to start.`, { code: 'confirm-edits', root: app.root });
      }
      options = {
        task,
        steps,
        dryRun,
        maxBudgetUsd: optNumber(body.maxBudgetUsd, 'maxBudgetUsd', 0.01, 1000),
        timeoutMs: optNumber(body.timeoutMs, 'timeoutMs', 1000, 6 * 3_600_000),
      };
    } catch (err) {
      release();
      throw err;
    }
    if (dryRun) return sendJson(res, 200, await startRun(app, options));

    /** @type {(id: string) => void} */
    let onStarted = () => {};
    const started = new Promise((resolveStart) => (onStarted = resolveStart));
    /** @type {RelayEvent | null} */
    let ended = null;
    current.done = startRun(app, {
      ...options,
      signal: controller.signal,
      onEvent: (e) => {
        if (e.type === 'run:start') {
          current.id = e.run.id;
          onStarted(e.run.id);
        }
        // run:end goes out once the run is saved and the next one can start.
        if (e.type === 'run:end') ended = e;
        else relayEvent(e);
      },
    }).then(
      (run) => {
        onStarted(run.id);
        release();
        relayEvent(ended ?? { type: 'run:end', run });
      },
      (err) => {
        onStarted('');
        release();
        broadcast('run:error', { runId: current.id, message: err instanceof UserError ? err.message : 'The relay stopped on an unexpected error.' });
        if (!(err instanceof UserError)) log(`relay error: ${err?.stack ?? err}`);
        throw err;
      },
    );
    const failure = current.done.then(
      () => null,
      (/** @type {unknown} */ err) => err,
    );
    const runId = await started;
    if (!runId) {
      const err = await failure;
      throw err instanceof Error ? err : new Error(String(err));
    }
    return sendJson(res, 202, { id: runId });
  };

  /** @param {Req} req @param {Res} res */
  const handle = async (req, res) => {
    const host = String(req.headers.host ?? '');
    if (!allowedHosts.has(host)) throw new HttpError(421, 'Wrong host. Open the link switchboard printed in your terminal.');
    const url = new URL(req.url ?? '/', `http://${host}`);

    if (url.pathname === '/' && url.searchParams.has('t')) {
      const given = url.searchParams.get('t') ?? '';
      if (!sameSecret(given, token)) throw new HttpError(401, 'That link has expired. Run `switchboard ui` again and use the new link.');
      res.writeHead(303, {
        location: '/',
        'set-cookie': `${cookieName}=${token}; HttpOnly; SameSite=Strict; Path=/`,
        'cache-control': 'no-store',
        'referrer-policy': 'no-referrer',
      });
      res.end();
      return;
    }

    if (!authed(req)) {
      if (url.pathname.startsWith('/api/')) throw new HttpError(401, 'Not signed in to this dashboard. Use the link from `switchboard ui`.');
      return sendHtml(res, 401, '<!doctype html><meta charset="utf-8"><title>switchboard</title><p>Open the dashboard with the link <code>switchboard ui</code> printed in your terminal.</p>');
    }

    if (url.pathname.startsWith('/api/')) return api(req, res, url);
    if (req.method !== 'GET' && req.method !== 'HEAD') throw new HttpError(405, 'Method not allowed.');
    if (url.pathname.startsWith('/core/')) return sendFile(res, coreDir, url.pathname.slice('/core'.length));
    const rel = url.pathname === '/' ? '/index.html' : url.pathname;
    try {
      return await sendFile(res, uiDir, rel);
    } catch (err) {
      if (rel === '/index.html' && err instanceof HttpError && err.status === 404) {
        return sendHtml(res, 200, '<!doctype html><meta charset="utf-8"><title>switchboard</title><p>The switchboard dashboard is not built yet. The local API is running at <code>/api/status</code>.</p>');
      }
      throw err;
    }
  };

  const server = createServer((req, res) => {
    handle(req, res).catch((err) => {
      if (res.headersSent) return void res.end();
      if (err instanceof HttpError) return sendJson(res, err.status, { error: err.message, ...(err.extra ?? {}) });
      if (err instanceof UserError) return sendJson(res, 400, { error: err.message });
      if (err?.name === 'SecretDetectedError') return sendJson(res, 422, { error: err.message });
      log(`unexpected error: ${err?.stack ?? err}`);
      return sendJson(res, 500, { error: 'switchboard hit an unexpected error. Details are in the terminal.' });
    });
  });

  return {
    server,
    token,
    /** @param {number} [port] */
    listen(port = DEFAULT_PORT) {
      return new Promise((resolveListen, rejectListen) => {
        server.once('error', rejectListen);
        server.listen(port, '127.0.0.1', () => {
          server.off('error', rejectListen);
          const address = server.address();
          const actual = typeof address === 'object' && address ? address.port : port;
          allowedHosts = new Set([`127.0.0.1:${actual}`, `localhost:${actual}`]);
          cookieName = `switchboard_session_${actual}`;
          resolveListen(actual);
        });
      });
    },
    async close() {
      active?.controller.abort();
      await active?.done.catch(() => {});
      for (const res of clients) res.end();
      clients.clear();
      await new Promise((r) => server.close(() => r(undefined)));
    },
    get activeRun() {
      return active?.id ?? null;
    },
  };
}

/** @param {string} url */
function openBrowser(url) {
  const [cmd, args] =
    process.platform === 'darwin' ? ['open', [url]] : process.platform === 'win32' ? ['explorer.exe', [url]] : ['xdg-open', [url]];
  try {
    const child = spawn(cmd, args, { stdio: 'ignore', detached: true });
    child.on('error', () => {});
    child.unref();
  } catch {
    // The link is printed either way.
  }
}

/**
 * `switchboard ui`: serve the dashboard until Ctrl-C.
 * @param {App} app
 * @param {{ port?: number, open?: boolean }} [opts]
 */
export async function startServer(app, opts = {}) {
  const ui = createUiServer(app, { log: (line) => process.stderr.write(`${line}\n`) });
  let port = opts.port ?? DEFAULT_PORT;
  for (let attempt = 0; ; attempt++) {
    try {
      port = await ui.listen(port);
      break;
    } catch (err) {
      if (/** @type {NodeJS.ErrnoException} */ (err).code !== 'EADDRINUSE' || opts.port || attempt >= 10) throw err;
      port += 1;
    }
  }
  const link = `http://127.0.0.1:${port}/?t=${ui.token}`;
  process.stdout.write(`switchboard dashboard: ${link}\n`);
  process.stdout.write('Only this computer can reach it, and the link works until you stop it with Ctrl-C.\n');
  if (opts.open !== false) openBrowser(link);
  await new Promise((resolveStop) => {
    process.once('SIGINT', async () => {
      process.stdout.write('\nStopping the dashboard…\n');
      await ui.close();
      resolveStop(undefined);
    });
  });
}
