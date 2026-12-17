// @ts-check
import { switchboardHome, findProjectRoot, openHome, openProject } from './store.js';
import { createAdapters, ALIASES } from '../adapters/index.js';
import { runRelay, DEFAULT_RELAY } from '../core/relay.js';
import { headCommit, workingTreeChanges } from './git.js';
import { availability } from '../core/adapter.js';
import { evaluateBudget, parseLimit } from '../core/budget.js';
import { eligibility } from '../core/router.js';
import { PROVIDERS, providerFacts } from '../core/catalog.js';
import { PROVIDER_IDS } from '../adapters/index.js';
import { findExecutable } from './process.js';
import { UserError } from './errors.js';

/** @typedef {import('../core/budget.js').Connection} Connection */
/** @typedef {import('../core/adapter.js').Availability} Availability */
/** @typedef {import('../core/relay.js').StepSpec} StepSpec */
/** @typedef {import('../core/relay.js').RelayEvent} RelayEvent */
/** @typedef {import('../core/relay.js').RunRecord} RunRecord */

/**
 * Everything a command or the local UI needs, opened once.
 * @param {{ cwd: string, env?: NodeJS.ProcessEnv }} opts
 */
export function openApp({ cwd, env = process.env }) {
  const root = findProjectRoot(cwd, env);
  const project = root ? openProject(root) : null;
  const home = openHome(switchboardHome(env));
  const adapters = createAdapters({ env });
  return { cwd, root, project, home, adapters, env };
}

/** @typedef {ReturnType<typeof openApp>} App */

/**
 * @param {App} app
 */
export function requireProject(app) {
  if (!app.project || !app.root) {
    throw new UserError('No switchboard here yet. Run `switchboard init` in your project folder first.');
  }
  return { project: app.project, root: app.root };
}

export { UserError };

/**
 * Check every connection in parallel. Free: only local CLI commands, no model calls.
 * @param {App} app
 * @param {Connection[]} connections
 * @returns {Promise<Record<string, Availability>>}
 */
export async function checkAll(app, connections) {
  const pairs = await Promise.all(
    connections.map(async (c) => {
      const adapter = app.adapters[c.provider];
      if (!adapter) return [c.id, availability({ installed: false, problems: [`no adapter for "${c.provider}"`] })];
      try {
        return [c.id, await adapter.check(c)];
      } catch (err) {
        return [c.id, availability({ problems: [`check failed: ${/** @type {Error} */ (err).message}`] })];
      }
    }),
  );
  return Object.fromEntries(pairs);
}

/**
 * Resolve what someone typed ("claude", "codex-free", "auto") to a connection id.
 * @param {string} token
 * @param {Connection[]} connections
 */
export function resolveAgent(token, connections) {
  if (!token || token === 'auto') return 'auto';
  if (connections.some((c) => c.id === token)) return token;
  const provider = ALIASES[token.toLowerCase()];
  const byProvider = provider ? connections.find((c) => c.provider === provider) : undefined;
  if (byProvider) return byProvider.id;
  throw new UserError(`No connected agent called "${token}". Connected: ${connections.map((c) => c.id).join(', ') || 'none'}`);
}

/**
 * "plan:claude,build:codex,review" → steps
 * @param {string} spec
 * @param {Connection[]} connections
 * @returns {StepSpec[]}
 */
export function parseSteps(spec, connections) {
  return spec
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean)
    .map((part) => {
      const [role, agent] = part.split(':').map((x) => x.trim());
      if (!/^[a-z][a-z0-9-]*$/i.test(role)) throw new UserError(`Bad step "${part}". Use role or role:agent, e.g. plan:claude`);
      return { role: role.toLowerCase(), agent: resolveAgent(agent ?? 'auto', connections) };
    });
}

/**
 * @param {App} app
 * @param {{ pipeline?: string, steps?: string }} opts
 * @param {Connection[]} connections
 * @returns {Promise<StepSpec[]>}
 */
export async function chooseSteps(app, opts, connections) {
  const { project } = requireProject(app);
  if (opts.steps) return parseSteps(opts.steps, connections);
  const name = opts.pipeline ?? 'relay';
  const steps = await project.loadPipeline(name);
  if (steps) {
    return steps.map((s) => ({ ...s, agent: resolveAgent(s.agent ?? 'auto', connections) }));
  }
  if (opts.pipeline) throw new UserError(`No pipeline "${opts.pipeline}" in .switchboard/pipelines/`);
  return DEFAULT_RELAY;
}

/**
 * Run a relay with everything wired: ledger in ~/.switchboard, runs saved in the
 * project, git changes attached to handoffs.
 * @param {App} app
 * @param {{ task: string, steps: StepSpec[], dryRun?: boolean, signal?: AbortSignal, onEvent?: (e: RelayEvent) => void, maxBudgetUsd?: number, timeoutMs?: number, kind?: string, excludeProviders?: string[] }} opts
 * @returns {Promise<RunRecord>}
 */
export async function startRun(app, opts) {
  const { project, root } = requireProject(app);
  const all = await app.home.loadConnections();
  if (all.length === 0) throw new UserError('No agents connected yet. Try `switchboard connect claude`, or `switchboard demo` to see it work with mock agents.');
  const connections = opts.excludeProviders?.length ? all.filter((c) => !opts.excludeProviders?.includes(c.provider)) : all;
  const [memory, skills] = await Promise.all([project.loadMemory(), project.loadSkills()]);
  const steps = opts.steps.map((s) => ({
    ...s,
    ...(opts.maxBudgetUsd !== undefined && s.maxBudgetUsd === undefined ? { maxBudgetUsd: opts.maxBudgetUsd } : {}),
    ...(opts.timeoutMs && !s.timeoutMs ? { timeoutMs: opts.timeoutMs } : {}),
  }));
  let saving = Promise.resolve();
  const release = opts.dryRun ? async () => {} : await app.home.registerActive({ kind: opts.kind ?? 'relay', task: opts.task });
  try {
    const run = await runRelay({
      task: opts.task,
      steps,
      connections,
      adapters: app.adapters,
      ledger: { entries: () => app.home.readLedger(), append: (e) => app.home.appendLedger(e) },
      memory,
      skills,
      cwd: root,
      dryRun: opts.dryRun,
      signal: opts.signal,
      beforeEdit: () => headCommit(root),
      enrichHandoff: ({ base }) => workingTreeChanges(root, base),
      onEvent: (e) => {
        // Keep the saved run current so `switchboard report` and the UI see progress.
        if (!opts.dryRun && (e.type === 'run:start' || e.type === 'step:end' || e.type === 'step:start')) {
          const snapshot = JSON.parse(JSON.stringify(e.run));
          saving = saving.then(() => project.saveRun(snapshot)).catch(() => {});
        }
        opts.onEvent?.(e);
      },
    });
    await saving;
    if (!opts.dryRun) await project.saveRun(run);
    return run;
  } finally {
    await release();
  }
}

/**
 * Every connection with its live check, budget and whether it can take work.
 * @param {App} app
 */
export async function agentRows(app) {
  const connections = await app.home.loadConnections();
  const [avail, ledger] = await Promise.all([checkAll(app, connections), app.home.readLedger()]);
  const now = Date.now();
  return connections.map((conn) => {
    const a = avail[conn.id];
    const b = evaluateBudget(conn, ledger, now);
    const e = eligibility(conn, a, b, conn.roles[0] ?? 'plan');
    return { connection: conn, availability: a, budget: b, ready: e.eligible, reasons: e.reasons };
  });
}

/** @typedef {Awaited<ReturnType<typeof agentRows>>[number]} AgentRow */

/**
 * Agent CLIs on PATH that aren't connected yet. Looks only; runs nothing.
 * @param {App} app
 * @param {Connection[]} connections
 */
export async function detectInstalled(app, connections) {
  const have = new Set(connections.map((x) => x.provider));
  const found = [];
  for (const p of PROVIDERS) {
    if (have.has(p.id) || p.binaries.length === 0) continue;
    for (const b of p.binaries) {
      if (await findExecutable(b, app.env)) {
        found.push({ provider: p.id, binary: b, alias: p.id === 'claude-code' ? 'claude' : p.id });
        break;
      }
    }
  }
  return found;
}

/**
 * What `switchboard` with no arguments shows, as data.
 * @param {App} app
 */
export async function statusSnapshot(app) {
  const rows = await agentRows(app);
  const [found, memory, skills, last] = await Promise.all([
    detectInstalled(app, rows.map((r) => r.connection)),
    app.project ? app.project.loadMemory() : Promise.resolve([]),
    app.project ? app.project.loadSkills() : Promise.resolve([]),
    app.project ? app.project.loadRun('last') : Promise.resolve(null),
  ]);
  return {
    project: app.root,
    connections: rows,
    detected: found,
    memory: memory.length,
    skills: skills.length,
    lastRun: last ? { id: last.id, status: last.status, task: last.task, totals: last.totals, steps: last.steps.length } : null,
  };
}

/**
 * @typedef {object} ConnectOptions
 * @property {string} [id]
 * @property {string} [label]
 * @property {string} [billing]          free | subscription | api-key
 * @property {boolean} [confirmBilling]
 * @property {string} [plan]
 * @property {string[] | null} [limits]  specs like "runs:20/24h"; null or ["none"] clears
 * @property {string[]} [roles]
 * @property {string} [model]
 * @property {boolean} [allowPaid]
 * @property {string} [command]
 * @property {boolean} [enabled]
 */

/**
 * Add or update a connection. Never signs in and never stores credentials:
 * it records what the user told switchboard plus what the CLI reports about itself.
 * @param {App} app
 * @param {string} name   agent alias, provider id or existing connection id
 * @param {ConnectOptions} [opts]
 */
export async function connectAgent(app, name, opts = {}) {
  const provider = ALIASES[name.toLowerCase()] ?? (PROVIDER_IDS.includes(name) ? name : null);
  const connections = await app.home.loadConnections();
  const existingById = connections.find((x) => x.id === name);
  const resolvedProvider = provider ?? existingById?.provider;
  if (!resolvedProvider) throw new UserError(`Unknown agent "${name}". Try claude, codex, gemini, cursor or mock.`);
  const id = opts.id ?? existingById?.id ?? connections.find((x) => x.provider === resolvedProvider)?.id ?? (resolvedProvider === 'claude-code' ? 'claude' : resolvedProvider);
  if (!/^[a-z0-9][a-z0-9._-]{0,39}$/i.test(id)) throw new UserError(`Bad id "${id}". Use letters, numbers, dots and dashes.`);
  const facts = providerFacts(resolvedProvider);
  const previous = connections.find((x) => x.id === id);
  if (previous && previous.provider !== resolvedProvider) throw new UserError(`"${id}" is already a ${previous.provider} connection. Pick another --id.`);

  /** @type {Connection} */
  const conn = previous
    ? { ...previous }
    : {
        id,
        provider: resolvedProvider,
        label: facts?.name ?? (resolvedProvider === 'mock' ? 'Mock agent' : resolvedProvider),
        billing: resolvedProvider === 'mock' ? 'free' : 'unknown',
        limits: [],
        allowPaid: false,
        enabled: true,
        roles: [],
      };
  if (opts.billing !== undefined) {
    if (!['free', 'subscription', 'api-key'].includes(opts.billing)) throw new UserError('Billing must be free, subscription or api-key.');
    conn.billing = /** @type {Connection['billing']} */ (opts.billing);
    if (conn.billing !== 'api-key') conn.allowPaid = false;
  }
  if (opts.allowPaid !== undefined) {
    if (opts.allowPaid && conn.billing !== 'api-key') throw new UserError('Paid use (--allow-paid) only applies to --billing api-key connections.');
    conn.allowPaid = opts.allowPaid;
  }
  if (opts.confirmBilling) conn.billingConfirmed = true;
  if (opts.label) conn.label = opts.label;
  if (opts.plan) conn.plan = opts.plan;
  if (opts.model) conn.model = opts.model;
  if (opts.roles) conn.roles = opts.roles;
  if (opts.command) conn.options = { ...(conn.options ?? {}), command: opts.command };
  if (opts.enabled !== undefined) conn.enabled = opts.enabled;
  if (opts.limits !== undefined) conn.limits = !opts.limits || opts.limits.includes('none') ? [] : opts.limits.map(parseLimit);

  const adapter = app.adapters[conn.provider];
  if (!adapter) throw new UserError(`Switchboard has no adapter for "${conn.provider}" any more. Remove it with \`switchboard disconnect ${conn.id}\`.`);
  const a = await adapter.check(conn);
  // What the CLI reports fills in billing for new or unknown connections only;
  // a billing the user chose is kept (and a costlier CLI report blocks routing).
  if (opts.billing === undefined && a.detectedBilling !== 'unknown' && (!previous || conn.billing === 'unknown')) conn.billing = a.detectedBilling;
  if (conn.billing !== 'api-key') conn.allowPaid = false;
  if (!opts.label && a.plan && conn.label === facts?.name) conn.label = `${facts.name} (${a.plan})`;

  await app.home.saveConnections([...connections.filter((x) => x.id !== conn.id), conn]);
  const ledger = await app.home.readLedger();
  const e = eligibility(conn, a, evaluateBudget(conn, ledger, Date.now()), conn.roles[0] ?? 'plan');
  return { connection: conn, availability: a, ready: e.eligible, reasons: e.reasons, isNew: !previous, facts };
}

/**
 * @param {App} app
 * @param {string} id
 */
export async function disconnectAgent(app, id) {
  const connections = await app.home.loadConnections();
  if (!connections.some((x) => x.id === id)) throw new UserError(`No connection "${id}".`);
  await app.home.saveConnections(connections.filter((x) => x.id !== id));
  return { removed: id };
}

/**
 * Most recent runs first, as short summaries.
 * @param {App} app
 * @param {number} [limit]
 */
export async function listRuns(app, limit = 20) {
  const { project } = requireProject(app);
  const ids = (await project.listRunIds()).slice(0, limit);
  const records = (await Promise.all(ids.map((id) => project.loadRun(id)))).filter((x) => x !== null);
  return records.map((r) => ({ id: r.id, status: r.status, task: r.task, steps: r.steps.length, startedAt: r.startedAt, finishedAt: r.finishedAt, totals: r.totals }));
}

/**
 * Does this relay let any agent edit files?
 * @param {StepSpec[]} steps
 */
export function stepsEdit(steps) {
  return steps.some((s) => (s.permissions ?? (s.role === 'build' || s.role === 'fix' ? 'edit' : 'read-only')) === 'edit');
}
