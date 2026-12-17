// @ts-check
import { campfireHome, findProjectRoot, openHome, openProject } from './store.js';
import { createAdapters, ALIASES } from '../adapters/index.js';
import { runRelay, DEFAULT_RELAY } from '../core/relay.js';
import { workingTreeChanges } from './git.js';
import { availability } from '../core/adapter.js';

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
  const root = findProjectRoot(cwd);
  const project = root ? openProject(root) : null;
  const home = openHome(campfireHome(env));
  const adapters = createAdapters({ env });
  return { cwd, root, project, home, adapters, env };
}

/** @typedef {ReturnType<typeof openApp>} App */

/**
 * @param {App} app
 */
export function requireProject(app) {
  if (!app.project || !app.root) {
    throw new UserError('No campfire here yet. Run `campfire init` in your project folder first.');
  }
  return { project: app.project, root: app.root };
}

export class UserError extends Error {
  /** @param {string} message @param {number} [code] */
  constructor(message, code = 2) {
    super(message);
    this.name = 'UserError';
    this.exitCode = code;
  }
}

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
  if (opts.pipeline) throw new UserError(`No pipeline "${opts.pipeline}" in .campfire/pipelines/`);
  return DEFAULT_RELAY;
}

/**
 * Run a relay with everything wired: ledger in ~/.campfire, runs saved in the
 * project, git changes attached to handoffs.
 * @param {App} app
 * @param {{ task: string, steps: StepSpec[], dryRun?: boolean, signal?: AbortSignal, onEvent?: (e: RelayEvent) => void, maxBudgetUsd?: number, timeoutMs?: number }} opts
 * @returns {Promise<RunRecord>}
 */
export async function startRun(app, opts) {
  const { project, root } = requireProject(app);
  const connections = await app.home.loadConnections();
  if (connections.length === 0) throw new UserError('No agents connected yet. Try `campfire connect claude`, or `campfire demo` to see it work with mock agents.');
  const [memory, skills] = await Promise.all([project.loadMemory(), project.loadSkills()]);
  const steps = opts.steps.map((s) => ({
    ...s,
    ...(opts.maxBudgetUsd && !s.maxBudgetUsd ? { maxBudgetUsd: opts.maxBudgetUsd } : {}),
    ...(opts.timeoutMs && !s.timeoutMs ? { timeoutMs: opts.timeoutMs } : {}),
  }));
  let saving = Promise.resolve();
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
    enrichHandoff: () => workingTreeChanges(root),
    onEvent: (e) => {
      // Keep the saved run current so `campfire report` and the UI see progress.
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
}
