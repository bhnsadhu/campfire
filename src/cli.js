#!/usr/bin/env node
// @ts-check
import { parseArgs } from 'node:util';
import { readFile, mkdtemp, rm, mkdir, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve, basename } from 'node:path';
import { createInterface } from 'node:readline/promises';
import { openApp, requireProject, checkAll, chooseSteps, startRun, UserError } from './node/app.js';
import { openProject, openHome, campfireHome } from './node/store.js';
import { findExecutable } from './node/process.js';
import { syncContextFiles, TARGETS } from './node/sync.js';
import { palette, supportsColor, FLAME, pad, truncate, indent } from './node/term.js';
import { ALIASES, PROVIDER_IDS } from './adapters/index.js';
import { PAID_ENV as CLAUDE_PAID } from './adapters/claude-code.js';
import { PAID_ENV as CODEX_PAID } from './adapters/codex.js';
import { PAID_ENV as GEMINI_PAID } from './adapters/gemini.js';
import { PAID_ENV as CURSOR_PAID } from './adapters/cursor.js';
import { evaluateBudget, parseLimit, formatLimit } from './core/budget.js';
import { eligibility } from './core/router.js';
import { renderRun, renderUsage, usageSummary } from './core/report.js';
import { formatMeasured, formatTotal } from './core/measure.js';
import { billingLabel } from './core/usage.js';
import { PROVIDERS, providerFacts, suggest } from './core/catalog.js';
import { demoCrew } from './core/mock-adapter.js';
import { DEFAULT_RELAY } from './core/relay.js';
import { parseFrontmatter } from './core/frontmatter.js';

/** @typedef {import('./core/budget.js').Connection} Connection */
/** @typedef {import('./core/relay.js').RunRecord} RunRecord */
/** @typedef {import('./core/relay.js').RelayEvent} RelayEvent */
/** @typedef {import('./node/app.js').App} App */

const OPTIONS = /** @type {const} */ ({
  json: { type: 'boolean' },
  help: { type: 'boolean', short: 'h' },
  version: { type: 'boolean', short: 'v' },
  yes: { type: 'boolean', short: 'y' },
  'dry-run': { type: 'boolean' },
  verbose: { type: 'boolean' },
  steps: { type: 'string' },
  pipeline: { type: 'string' },
  'max-budget-usd': { type: 'string' },
  timeout: { type: 'string' },
  id: { type: 'string' },
  label: { type: 'string' },
  billing: { type: 'string' },
  plan: { type: 'string' },
  limit: { type: 'string', multiple: true },
  roles: { type: 'string' },
  model: { type: 'string' },
  'allow-paid': { type: 'boolean' },
  'confirm-billing': { type: 'boolean' },
  command: { type: 'string' },
  disable: { type: 'boolean' },
  enable: { type: 'boolean' },
  body: { type: 'string' },
  tags: { type: 'string' },
  agents: { type: 'string' },
  description: { type: 'string' },
  file: { type: 'string' },
  targets: { type: 'string' },
  write: { type: 'boolean' },
  window: { type: 'string' },
  handoffs: { type: 'boolean' },
  output: { type: 'boolean' },
  port: { type: 'string' },
  'no-open': { type: 'boolean' },
  fast: { type: 'boolean' },
});

/** @typedef {{ [K in keyof typeof OPTIONS]?: (typeof OPTIONS)[K]['type'] extends 'boolean' ? boolean : (typeof OPTIONS)[K] extends { multiple: true } ? string[] : string }} Flags */

const out = (/** @type {string} */ s = '') => process.stdout.write(`${s}\n`);
let c = palette(supportsColor());

const HELP = () => `${FLAME} ${c.bold('campfire')}  your AI coding agents, around one fire

  ${c.bold('campfire')}                      what's around the fire right now
  ${c.bold('campfire demo')}                 watch three mock agents hand off a task (no accounts, $0)
  ${c.bold('campfire init')}                 light a campfire in this project
  ${c.bold('campfire connect')} <agent>      bring an agent you're signed into: claude, codex, gemini, cursor
  ${c.bold('campfire run')} "<task>"         plan → build → review, passed between your agents
  ${c.bold('campfire report')} [run]         who did what, what it used, what it cost
  ${c.bold('campfire usage')}                usage and limits per agent
  ${c.bold('campfire memory add')} <title>   share a note with every agent
  ${c.bold('campfire skills add')} <name>    share a skill with every agent
  ${c.bold('campfire sync')}                 put shared memory in AGENTS.md / CLAUDE.md / GEMINI.md
  ${c.bold('campfire suggest')}              more agents you could connect, free tiers first
  ${c.bold('campfire doctor')}               check your setup
  ${c.bold('campfire ui')}                   open the local dashboard

  ${c.dim('Add --json to any command for machine-readable output.')}
  ${c.dim('Campfire never stores credentials and never spends money unless you allow it.')}
`;

const COMMAND_HELP = {
  connect: `campfire connect <agent> [options]

  agent: claude | codex | gemini | cursor | mock

  --id <id>               name for this connection (default: the agent name)
  --billing <mode>        free | subscription | api-key  (detected when the CLI can tell)
  --confirm-billing       you checked the billing yourself (needed when the CLI can't report it)
  --plan <name>           plan name for your own reference, e.g. pro, free
  --limit <spec>          your own cap, repeatable: runs:20/24h, tokens:200000/5h, cost:2/30d
                          (--limit none clears them)
  --roles <list>          roles it may take: plan,build,review,fix (default: any)
  --model <name>          model to pass to the CLI
  --allow-paid            allow pay-as-you-go use (only with --billing api-key)
  --command <path>        use this binary instead of the one on PATH
  --disable / --enable

Campfire never signs in for you and never stores credentials. Sign in with the
agent's own CLI first (for example \`claude auth login\` or \`codex login\`).`,
  run: `campfire run "<task>" [options]

  --steps <list>          e.g. plan:claude,build:codex,review   (default: .campfire/pipelines/relay.json)
  --pipeline <name>       use .campfire/pipelines/<name>.json
  --dry-run               route and build context, but call no agent
  --max-budget-usd <n>    per-step cap for agents that support it (Claude Code)
  --timeout <time>        per step, e.g. 10m (default 20m)
  --yes, -y               don't ask before starting
  --verbose               print each agent's full reply
  --json`,
  memory: `campfire memory add <title> [text] [--tags a,b] [--agents id,provider] [--body text]
campfire memory list | show <id> | rm <id>

Text can come from stdin: echo "We use pnpm" | campfire memory add "Package manager"
--agents limits who sees it (connection ids or providers like claude-code).
Anything that looks like a credential is refused.`,
  skills: `campfire skills add <name> --description "..." [--body text | --file path]
campfire skills import <path to SKILL.md or its folder>
campfire skills list | show <name> | rm <name>`,
  sync: `campfire sync [--targets agents,claude,gemini] [--write]

Shows what would change in AGENTS.md, CLAUDE.md and GEMINI.md; --write applies it.
Only the block between campfire's markers is ever touched.`,
};

async function main() {
  /** @type {{ values: Flags, positionals: string[] }} */
  let parsed;
  try {
    parsed = /** @type {any} */ (parseArgs({ args: process.argv.slice(2), options: OPTIONS, allowPositionals: true, strict: true }));
  } catch (err) {
    throw new UserError(`${/** @type {Error} */ (err).message}\nRun \`campfire help\` for the list of commands.`);
  }
  const { values: flags, positionals } = parsed;
  if (flags.json) c = palette(false);
  const [command = '', ...rest] = positionals;

  if (flags.version || command === 'version') return void out(await version());
  if (command === 'help' || (flags.help && !command)) {
    const topic = rest[0];
    return void out(topic && topic in COMMAND_HELP ? COMMAND_HELP[/** @type {keyof typeof COMMAND_HELP} */ (topic)] : HELP());
  }
  if (flags.help && command in COMMAND_HELP) return void out(COMMAND_HELP[/** @type {keyof typeof COMMAND_HELP} */ (command)]);

  const app = openApp({ cwd: process.cwd() });
  switch (command) {
    case '':
    case 'status':
      return home(app, flags);
    case 'init':
      return init(app, flags);
    case 'agents':
    case 'connections':
      return agents(app, flags);
    case 'connect':
      return connect(app, rest, flags);
    case 'disconnect':
      return disconnect(app, rest, flags);
    case 'run':
      return run(app, rest, flags);
    case 'demo':
      return demo(rest, flags);
    case 'report':
      return report(app, rest, flags);
    case 'runs':
      return runs(app, flags);
    case 'usage':
      return usage(app, flags);
    case 'memory':
      return memory(app, rest, flags);
    case 'skills':
      return skills(app, rest, flags);
    case 'sync':
      return sync(app, flags);
    case 'suggest':
      return suggestCmd(app, flags);
    case 'doctor':
      return doctor(app, flags);
    case 'ui': {
      const { startServer } = await import('./node/server.js');
      return startServer(app, { port: flags.port ? Number(flags.port) : undefined, open: !flags['no-open'] });
    }
    default:
      throw new UserError(`Unknown command "${command}". Run \`campfire help\`.`);
  }
}

async function version() {
  const pkg = JSON.parse(await readFile(new URL('../package.json', import.meta.url), 'utf8'));
  return `campfire ${pkg.version}`;
}

/** @param {unknown} data */
function json(data) {
  out(JSON.stringify(data, null, 2));
}

/** @param {string} s */
function timeToMs(s) {
  const m = /^(\d+(?:\.\d+)?)(ms|s|m|h)?$/.exec(s.trim());
  if (!m) throw new UserError(`Bad time "${s}". Use e.g. 90s, 10m, 1h`);
  const n = Number(m[1]);
  const unit = m[2] ?? 'm';
  return Math.round(n * (unit === 'ms' ? 1 : unit === 's' ? 1000 : unit === 'm' ? 60_000 : 3_600_000));
}

/** @param {string | undefined} s */
function list(s) {
  return s ? s.split(',').map((x) => x.trim()).filter(Boolean) : [];
}

/** @param {Connection} conn */
function providerName(conn) {
  return providerFacts(conn.provider)?.name ?? (conn.provider === 'mock' ? 'Mock agent' : conn.provider);
}

// ── home ──────────────────────────────────────────────────────────────────────

/** @param {App} app @param {Flags} flags */
async function home(app, flags) {
  const connections = await app.home.loadConnections();
  const [avail, ledger] = await Promise.all([checkAll(app, connections), app.home.readLedger()]);
  const now = Date.now();
  const found = await detectInstalled(app, connections);
  const memoryCount = app.project ? (await app.project.loadMemory()).length : 0;
  const skillCount = app.project ? (await app.project.loadSkills()).length : 0;
  const last = app.project ? await app.project.loadRun('last') : null;

  const rows = connections.map((conn) => {
    const a = avail[conn.id];
    const b = evaluateBudget(conn, ledger, now);
    const e = eligibility(conn, a, b, conn.roles[0] ?? 'plan');
    return { connection: conn, availability: a, budget: b, ready: e.eligible, reasons: e.reasons };
  });

  if (flags.json) {
    return json({ project: app.root, connections: rows, detected: found, memory: memoryCount, skills: skillCount, lastRun: last ? { id: last.id, status: last.status, task: last.task } : null });
  }

  out(`${FLAME} ${c.bold('campfire')}  ${c.dim(app.root ?? 'no campfire in this folder yet')}`);
  out();
  out(c.bold('  Around the fire'));
  if (rows.length === 0) out(c.dim('    Nobody here yet.'));
  for (const r of rows) {
    const dot = r.ready ? c.green('●') : c.dim('○');
    const plan = r.availability.plan ? ` (${r.availability.plan})` : '';
    const status = r.ready ? c.green('ready') : c.yellow(truncate(r.reasons[0] ?? 'not ready', 70));
    out(`    ${dot} ${pad(c.bold(r.connection.id), 16)} ${pad(`${providerName(r.connection)} · ${billingLabel(r.connection.billing)}${plan}`, 38)} ${status}`);
  }
  for (const f of found) out(`    ${c.dim('+')} ${pad(f.binary, 16)} ${c.dim(`found on your PATH → campfire connect ${f.alias}`)}`);
  out();
  if (app.project) {
    out(c.bold('  Shared'));
    out(`    ${memoryCount} ${memoryCount === 1 ? 'memory' : 'memories'} · ${skillCount} ${skillCount === 1 ? 'skill' : 'skills'}`);
    out();
  }
  if (last) {
    out(c.bold('  Last run'));
    const t = last.totals;
    const tokens = t ? formatTotal({ ...t.inputTokens, value: t.inputTokens.value + t.outputTokens.value, complete: t.inputTokens.complete && t.outputTokens.complete }, 'tokens') : '-';
    out(`    ${last.status} · ${last.steps.length} steps · ${tokens} tokens · ${c.dim(truncate(last.task.split('\n')[0], 60))}`);
    out();
  }
  out(`  ${c.dim('Next:')} ${nextHint(app, rows.length, found.length, memoryCount)}`);
}

/**
 * @param {App} app
 * @param {number} connected
 * @param {number} found
 * @param {number} memories
 */
function nextHint(app, connected, found, memories) {
  if (!app.project) return `${c.bold('campfire init')} here, or ${c.bold('campfire demo')} to watch mock agents work`;
  if (connected === 0 && found > 0) return `connect an agent you already have (listed above with +)`;
  if (connected === 0) return `install an agent CLI you like, or try ${c.bold('campfire demo')} first`;
  if (memories === 0) return `${c.bold('campfire memory add "Stack" "what every agent should know"')}`;
  return `${c.bold('campfire run "describe a task"')}`;
}

/**
 * Agent CLIs on PATH that aren't connected yet.
 * @param {App} app
 * @param {Connection[]} connections
 */
async function detectInstalled(app, connections) {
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

// ── init ──────────────────────────────────────────────────────────────────────

/** @param {App} app @param {Flags} flags */
async function init(app, flags) {
  const root = resolve(app.cwd);
  const project = openProject(root);
  const { created } = await project.init();
  if (!(await project.loadPipeline('relay'))) await project.savePipeline('relay', DEFAULT_RELAY);
  const found = await detectInstalled({ ...app, root }, await app.home.loadConnections());
  if (flags.json) return json({ root, created, detected: found });
  out(`${FLAME} ${created ? 'Lit a campfire in' : 'Campfire already here:'} ${c.bold(join(root, '.campfire'))}`);
  out();
  out(c.dim('  memory/      notes every agent gets (commit these)'));
  out(c.dim('  skills/      SKILL.md files every agent can use'));
  out(c.dim('  pipelines/   relay.json: plan → build → review'));
  out(c.dim('  runs/        run logs (git-ignored)'));
  out();
  if (found.length) {
    out('  Found on your PATH:');
    for (const f of found) out(`    ${c.bold(`campfire connect ${f.alias}`)}`);
  } else {
    out(`  Next: ${c.bold('campfire connect claude')} (or codex, gemini, cursor) after signing in with that agent's own CLI.`);
  }
}

// ── agents / connect / disconnect ─────────────────────────────────────────────

/** @param {App} app @param {Flags} flags */
async function agents(app, flags) {
  const connections = await app.home.loadConnections();
  const [avail, ledger] = await Promise.all([checkAll(app, connections), app.home.readLedger()]);
  const now = Date.now();
  const rows = connections.map((conn) => {
    const a = avail[conn.id];
    const b = evaluateBudget(conn, ledger, now);
    const e = eligibility(conn, a, b, conn.roles[0] ?? 'plan');
    return { connection: conn, availability: a, budget: b, ready: e.eligible, reasons: e.reasons };
  });
  if (flags.json) return json(rows);
  if (rows.length === 0) return void out(`Nobody around the fire yet. ${c.bold('campfire connect claude')} or ${c.bold('campfire suggest')}.`);
  for (const r of rows) {
    const x = r.connection;
    out(`${r.ready ? c.green('●') : c.dim('○')} ${c.bold(x.id)}  ${providerName(x)}  ${c.dim(r.availability.version ?? '')}`);
    out(`    billing    ${billingLabel(x.billing)}${x.plan ? ` (${x.plan})` : ''}${r.availability.detectedBilling !== 'unknown' ? c.dim(`, CLI says ${billingLabel(r.availability.detectedBilling)}`) : c.dim(x.billingConfirmed ? ', confirmed by you' : ', not verifiable from the CLI')}`);
    out(`    roles      ${x.roles.length ? x.roles.join(', ') : 'any'}`);
    out(`    limits     ${x.limits.length ? x.limits.map(formatLimit).join('  ') : 'none set'}`);
    out(`    status     ${r.ready ? c.green('ready') : c.yellow(r.reasons.join('; '))}`);
    for (const n of r.availability.notes) out(c.dim(`    · ${n}`));
    out();
  }
}

/** @param {App} app @param {string[]} args @param {Flags} flags */
async function connect(app, args, flags) {
  const name = args[0];
  if (!name) throw new UserError(COMMAND_HELP.connect);
  const provider = ALIASES[name.toLowerCase()] ?? (PROVIDER_IDS.includes(name) ? name : null);
  const connections = await app.home.loadConnections();
  const existingById = connections.find((x) => x.id === name);
  const resolvedProvider = provider ?? existingById?.provider;
  if (!resolvedProvider) throw new UserError(`Unknown agent "${name}". Try claude, codex, gemini, cursor or mock.`);
  const id = flags.id ?? existingById?.id ?? connections.find((x) => x.provider === resolvedProvider)?.id ?? (resolvedProvider === 'claude-code' ? 'claude' : resolvedProvider);
  if (!/^[a-z0-9][a-z0-9._-]*$/i.test(id)) throw new UserError(`Bad id "${id}". Use letters, numbers, dots and dashes.`);
  const facts = providerFacts(resolvedProvider);

  /** @type {Connection} */
  const conn = connections.find((x) => x.id === id) ?? {
    id,
    provider: resolvedProvider,
    label: facts?.name ?? (resolvedProvider === 'mock' ? 'Mock agent' : resolvedProvider),
    billing: resolvedProvider === 'mock' ? 'free' : 'unknown',
    limits: [],
    allowPaid: false,
    enabled: true,
    roles: [],
  };
  if (flags.billing) {
    if (!['free', 'subscription', 'api-key'].includes(flags.billing)) throw new UserError('--billing must be free, subscription or api-key');
    conn.billing = /** @type {Connection['billing']} */ (flags.billing);
  }
  if (flags['allow-paid']) {
    if (conn.billing !== 'api-key') throw new UserError('--allow-paid only applies to --billing api-key connections.');
    conn.allowPaid = true;
  }
  if (flags['confirm-billing']) conn.billingConfirmed = true;
  if (flags.label) conn.label = flags.label;
  if (flags.plan) conn.plan = flags.plan;
  if (flags.model) conn.model = flags.model;
  if (flags.roles) conn.roles = list(flags.roles);
  if (flags.command) conn.options = { ...(conn.options ?? {}), command: flags.command };
  if (flags.disable) conn.enabled = false;
  if (flags.enable) conn.enabled = true;
  if (flags.limit) conn.limits = flags.limit.includes('none') ? [] : flags.limit.map(parseLimit);

  const adapter = app.adapters[conn.provider];
  const a = await adapter.check(conn);
  if (!flags.billing && a.detectedBilling !== 'unknown') conn.billing = a.detectedBilling;
  if (!flags.label && a.plan && conn.label === facts?.name) conn.label = `${facts.name} (${a.plan})`;

  const next = connections.filter((x) => x.id !== conn.id);
  next.push(conn);
  await app.home.saveConnections(next);
  const ledger = await app.home.readLedger();
  const e = eligibility(conn, a, evaluateBudget(conn, ledger, Date.now()), conn.roles[0] ?? 'plan');
  if (flags.json) return json({ connection: conn, availability: a, ready: e.eligible, reasons: e.reasons });

  const isNew = !connections.some((x) => x.id === conn.id);
  out(`${e.eligible ? c.green('✓') : c.yellow('○')} ${c.bold(conn.label)} ${isNew ? 'joined the campfire' : 'updated'} as ${c.bold(conn.id)}`);
  out(`  billing: ${billingLabel(conn.billing)}${a.detectedBilling !== 'unknown' ? c.dim(' (reported by the CLI)') : conn.billingConfirmed ? c.dim(' (confirmed by you)') : ''}`);
  for (const n of a.notes) out(c.dim(`  · ${n}`));
  if (e.eligible) {
    out();
    out(`  Next: ${c.bold(`campfire run "a small task" --steps plan:${conn.id}`)}`);
    return;
  }
  out();
  out(c.yellow('  Not ready yet:'));
  for (const r of e.reasons) out(`  · ${r}`);
  if (a.installed === false && facts) out(`  Install: ${c.bold(facts.install)}`);
  if (a.signedIn === 'no' && facts) out(`  Sign in: ${c.bold(facts.signIn)}`);
  if (conn.billing === 'unknown') out(`  Tell campfire how it bills: ${c.bold(`campfire connect ${conn.id} --billing free|subscription --confirm-billing`)}`);
}

/** @param {App} app @param {string[]} args @param {Flags} flags */
async function disconnect(app, args, flags) {
  const id = args[0];
  if (!id) throw new UserError('Usage: campfire disconnect <id>');
  const connections = await app.home.loadConnections();
  if (!connections.some((x) => x.id === id)) throw new UserError(`No connection "${id}".`);
  await app.home.saveConnections(connections.filter((x) => x.id !== id));
  if (flags.json) return json({ removed: id });
  out(`${c.dim('○')} ${id} left the campfire. Its usage history stays in the ledger. Your agent's own login is untouched.`);
}

// ── run ───────────────────────────────────────────────────────────────────────

/**
 * Live relay output for the terminal.
 * @param {{ verbose?: boolean, labels: Map<string, string> }} o
 */
function relayPrinter(o) {
  const tty = Boolean(process.stdout.isTTY) && c.on;
  /** @type {NodeJS.Timeout | null} */
  let ticker = null;
  let started = 0;
  /** @param {RelayEvent} e */
  return (e) => {
    const s = e.step;
    if (!s) return;
    const n = e.run.steps.indexOf(s) + 1;
    const who = s.connectionId ? o.labels.get(s.connectionId) ?? s.connectionId : '-';
    const head = `  ${c.dim(String(n))} ${pad(s.role, 7)} ${pad(c.bold(who), 26)}`;
    if (e.type === 'step:start') {
      started = Date.now();
      if (tty) {
        process.stdout.write(`${head} ${c.dim('working…')}`);
        ticker = setInterval(() => {
          process.stdout.write(`\r\x1b[2K${head} ${c.dim(`working… ${Math.round((Date.now() - started) / 1000)}s`)}`);
        }, 1000);
      } else out(`${head} working…`);
      return;
    }
    if (ticker) {
      clearInterval(ticker);
      ticker = null;
    }
    if (tty && (e.type === 'step:end' || e.type === 'step:retry')) process.stdout.write('\r\x1b[2K');
    if (e.type === 'step:retry') {
      out(`${head} ${c.yellow('out of credits')} ${c.dim(`→ passing to the next free agent (${truncate(s.error?.message ?? '', 60)})`)}`);
      return;
    }
    if (e.type === 'step:blocked') {
      out(`${head} ${c.red('■ blocked')}`);
      out(indent(c.yellow(truncate(s.error?.message ?? '', 400)), '      '));
      return;
    }
    if (e.type === 'step:planned') {
      out(`${head} ${c.dim('○ planned')} ${c.dim(`${s.context?.chars.toLocaleString('en-US') ?? 0} chars of context, ${s.permissions}`)}`);
      return;
    }
    if (e.type !== 'step:end') return;
    if (s.status !== 'ok') {
      out(`${head} ${c.red(`✗ ${s.error?.kind ?? 'failed'}`)} ${c.dim(truncate(s.error?.message ?? '', 100))}`);
      return;
    }
    const u = s.usage;
    const bits = u
      ? [
          formatMeasured(u.durationMs, 'ms'),
          `${formatMeasured(u.inputTokens, 'tokens')} in`,
          `${formatMeasured(u.outputTokens, 'tokens')} out`,
          `${formatMeasured(u.costUsd, 'usd')} list`,
          `billed ${u.billedUsd.known ? formatMeasured(u.billedUsd, 'usd') : 'plan'}`,
        ]
      : [];
    out(`${head} ${c.green('✓')} ${c.dim(bits.join(' · '))}`);
    if (o.verbose && s.output) out(indent(s.output, '      '));
    else if (s.handoff) {
      const firstLines = s.handoff.summary.split('\n').filter((l) => l.trim() && !l.startsWith('#') && !l.startsWith('```')).slice(0, 3);
      for (const l of firstLines) out(c.dim(`      ${truncate(l.trim(), 96)}`));
    }
  };
}

/** @param {App} app @param {string[]} args @param {Flags} flags */
async function run(app, args, flags) {
  requireProject(app);
  let task = args.join(' ').trim();
  if (!task && !process.stdin.isTTY) task = (await readStdin()).trim();
  if (!task) throw new UserError(`Usage: campfire run "<task>"\n\n${COMMAND_HELP.run}`);
  const connections = await app.home.loadConnections();
  const steps = await chooseSteps(app, { pipeline: flags.pipeline, steps: flags.steps }, connections);
  const labels = new Map(connections.map((x) => [x.id, x.id]));
  const dryRun = Boolean(flags['dry-run']);

  if (!flags.json) {
    out(`${FLAME} ${c.bold('Relay')}  ${steps.map((s) => (s.agent && s.agent !== 'auto' ? `${s.role}:${s.agent}` : s.role)).join(c.dim(' → '))}${dryRun ? c.dim('  (dry run)') : ''}`);
    out(c.dim(`  ${truncate(task.split('\n')[0], 100)}`));
    out();
  }
  const edits = steps.some((s) => (s.permissions ?? (s.role === 'build' || s.role === 'fix' ? 'edit' : 'read-only')) === 'edit');
  if (!dryRun && edits && !flags.yes && process.stdin.isTTY && process.stdout.isTTY && !flags.json) {
    const ok = await confirm(`  Agents will edit files in ${c.bold(app.root ?? '')}. They use your own plans; paid usage stays off. Start?`);
    if (!ok) return void out(c.dim('  Nothing ran.'));
    out();
  }

  const controller = new AbortController();
  const onSigint = () => {
    out(c.yellow('\n  Stopping… (press Ctrl-C again to force)'));
    controller.abort();
    process.once('SIGINT', () => process.exit(130));
  };
  process.once('SIGINT', onSigint);
  try {
    const result = await startRun(app, {
      task,
      steps,
      dryRun,
      signal: controller.signal,
      maxBudgetUsd: flags['max-budget-usd'] ? Number(flags['max-budget-usd']) : undefined,
      timeoutMs: flags.timeout ? timeToMs(flags.timeout) : undefined,
      onEvent: flags.json ? undefined : relayPrinter({ verbose: flags.verbose, labels }),
    });
    if (flags.json) return void json(result);
    out();
    out(renderRunSummary(result));
    if (result.status === 'blocked') process.exitCode = 3;
    else if (result.status === 'failed' || result.status === 'cancelled') process.exitCode = 1;
  } finally {
    process.removeListener('SIGINT', onSigint);
  }
}

/** @param {RunRecord} r */
function renderRunSummary(r) {
  const t = r.totals;
  const lines = [];
  const mark = r.status === 'completed' ? c.green('✓') : r.status === 'planned' ? c.dim('○') : c.yellow('■');
  lines.push(`${mark} ${c.bold(r.status)}  ${c.dim(r.id)}`);
  if (t && r.status !== 'planned') {
    const tokens = formatTotal({ ...t.inputTokens, value: t.inputTokens.value + t.outputTokens.value, complete: t.inputTokens.complete && t.outputTokens.complete }, 'tokens');
    lines.push(`  ${tokens} tokens · ${formatTotal(t.costUsd, 'usd')} at list price · billed ${formatTotal(t.billedUsd, 'usd')}`);
    const unknownCount = Object.values(t).reduce((n, x) => n + x.unknownCount, 0);
    if (unknownCount) lines.push(c.dim(`  ${unknownCount} value(s) weren't reported by an agent, so totals marked ≥ are lower bounds.`));
  }
  lines.push(c.dim(`  Details: campfire report ${r.status === 'planned' ? '' : r.id}`.trimEnd()));
  return lines.join('\n');
}

/** @param {string} question */
async function confirm(question) {
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  try {
    const answer = (await rl.question(`${question} ${c.dim('[Y/n]')} `)).trim().toLowerCase();
    return answer === '' || answer === 'y' || answer === 'yes';
  } finally {
    rl.close();
  }
}

async function readStdin() {
  let data = '';
  for await (const chunk of process.stdin) data += chunk;
  return data;
}

// ── demo ──────────────────────────────────────────────────────────────────────

/** @param {string[]} args @param {Flags} flags */
async function demo(args, flags) {
  const task = args.join(' ').trim() || 'Add a dark mode toggle to the settings page';
  const tmp = await mkdtemp(join(tmpdir(), 'campfire-demo-'));
  try {
    const projectDir = join(tmp, 'project');
    await mkdir(projectDir, { recursive: true });
    const env = { ...process.env, CAMPFIRE_HOME: join(tmp, 'home') };
    const project = openProject(projectDir);
    await project.init();
    await project.saveMemory({ title: 'Project stack', body: 'A small web app: plain HTML, CSS and JavaScript. Tests run with `npm test`.', tags: ['build'] });
    await project.saveMemory({ title: 'House style', body: 'Small functions, clear names, no new dependencies.', tags: [] });
    await project.saveSkill({ name: 'test-first', description: 'Write the failing test before the fix', body: '1. Reproduce the bug in a test.\n2. Fix it.\n3. Keep the test.' });
    const crew = demoCrew({ delayMs: flags.fast || flags.json ? 0 : 900 });
    await openHome(env.CAMPFIRE_HOME).saveConnections(crew);
    const app = openApp({ cwd: projectDir, env });

    if (!flags.json) {
      out(`${FLAME} ${c.bold('campfire demo')}  ${c.dim('three mock agents · no accounts · $0')}`);
      out();
      out(`  ${c.dim('task')}     ${task}`);
      out(`  ${c.dim('memory')}   Project stack, House style`);
      out(`  ${c.dim('skills')}   test-first`);
      out(`  ${c.dim('crew')}     ${crew.map((x) => x.label).join(', ')}`);
      out();
    }
    const labels = new Map(crew.map((x) => [x.id, x.label.replace(/ \(.*\)$/, '')]));
    const result = await startRun(app, { task, steps: DEFAULT_RELAY, onEvent: flags.json ? undefined : relayPrinter({ labels }) });
    if (flags.json) return void json(result);
    out();
    out(renderRunSummary(result).replace(/\n.*Details:.*$/, ''));
    out();
    out(c.dim('  Ember reports tokens and cost, Flint only tokens, Kindling nothing at all,'));
    out(c.dim('  just like real CLIs. Campfire shows what it knows and says "unknown" for the rest.'));
    out();
    out(`  Your turn: ${c.bold('campfire init')} in a project, then ${c.bold('campfire connect claude')}.`);
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
}

// ── report / runs / usage ─────────────────────────────────────────────────────

/** @param {App} app @param {string[]} args @param {Flags} flags */
async function report(app, args, flags) {
  const { project } = requireProject(app);
  const r = await project.loadRun(args[0] ?? 'last');
  if (!r) throw new UserError(args[0] ? `No run "${args[0]}".` : 'No runs yet. Try `campfire run "a small task"`.');
  if (flags.json) return json(r);
  out(renderRun(r));
  if (flags.handoffs || flags.output) {
    for (const s of r.steps) {
      if (flags.output && s.output) {
        out();
        out(c.bold(`── ${s.id} · ${s.connectionId} · full reply`));
        out(s.output);
      } else if (s.handoff) {
        out();
        out(c.bold(`── ${s.id} · ${s.connectionId} → handoff`));
        out(s.handoff.summary);
      }
    }
  } else {
    out(c.dim('\n  --handoffs shows what each agent passed on; --output shows full replies.'));
  }
}

/** @param {App} app @param {Flags} flags */
async function runs(app, flags) {
  const { project } = requireProject(app);
  const ids = (await project.listRunIds()).slice(0, 20);
  const records = (await Promise.all(ids.map((id) => project.loadRun(id)))).filter((x) => x !== null);
  if (flags.json) return json(records.map((r) => ({ id: r.id, status: r.status, task: r.task, steps: r.steps.length, startedAt: r.startedAt })));
  if (records.length === 0) return void out('No runs yet.');
  for (const r of records) out(`${pad(r.id, 24)} ${pad(r.status, 10)} ${c.dim(truncate(r.task.split('\n')[0], 70))}`);
}

/** @param {App} app @param {Flags} flags */
async function usage(app, flags) {
  const hours = flags.window ? Math.max(1, Math.round(timeToMs(flags.window.endsWith('d') ? `${Number(flags.window.slice(0, -1)) * 24}h` : flags.window) / 3_600_000)) : 24;
  const connections = await app.home.loadConnections();
  const ledger = await app.home.readLedger();
  const summary = usageSummary(connections, ledger, Date.now(), hours);
  if (flags.json) return json(summary);
  out(renderUsage(summary, hours));
  out();
  out(c.dim('  Counts come from what each agent reports. "unknown" means the agent did not say;'));
  out(c.dim('  campfire never fills gaps with guesses. Plan limits live with each provider.'));
}

// ── memory / skills ───────────────────────────────────────────────────────────

/** @param {App} app @param {string[]} args @param {Flags} flags */
async function memory(app, args, flags) {
  const { project } = requireProject(app);
  const [sub, ...rest] = args;
  if (!sub || sub === 'list') {
    const entries = await project.loadMemory();
    if (flags.json) return json(entries);
    if (entries.length === 0) return void out(`No shared memory yet. ${c.bold('campfire memory add "Stack" "Node 24, pnpm, vitest"')}`);
    for (const m of entries) {
      const scope = m.agents.length ? c.yellow(` only ${m.agents.join(', ')}`) : '';
      out(`${c.bold(m.id)}  ${m.title}${m.tags.length ? c.dim(`  #${m.tags.join(' #')}`) : ''}${scope}`);
      out(c.dim(`    ${truncate(m.body.replace(/\s+/g, ' '), 100)}`));
    }
    return;
  }
  if (sub === 'add') {
    const [title, ...bodyParts] = rest;
    if (!title) throw new UserError(COMMAND_HELP.memory);
    let body = flags.body ?? bodyParts.join(' ');
    if ((!body || body === '-') && !process.stdin.isTTY) body = await readStdin();
    if (!body.trim()) throw new UserError('Memory needs some text: campfire memory add "<title>" "<text>"');
    const entry = await project.saveMemory({ title, body, tags: list(flags.tags), agents: list(flags.agents) });
    if (flags.json) return json(entry);
    out(`${c.green('✓')} Shared ${c.bold(entry.title)} ${c.dim(`(.campfire/memory/${entry.id}.md)`)}${entry.agents.length ? c.dim(` with ${entry.agents.join(', ')} only`) : c.dim(' with every agent')}`);
    return;
  }
  if (sub === 'show') {
    const entry = (await project.loadMemory()).find((m) => m.id === rest[0]);
    if (!entry) throw new UserError(`No memory "${rest[0]}".`);
    if (flags.json) return json(entry);
    out(c.bold(entry.title));
    out(entry.body);
    return;
  }
  if (sub === 'rm' || sub === 'remove') {
    if (!rest[0]) throw new UserError('Usage: campfire memory rm <id>');
    const ok = await project.deleteMemory(rest[0]);
    if (!ok) throw new UserError(`No memory "${rest[0]}".`);
    if (flags.json) return json({ removed: rest[0] });
    out(`${c.dim('○')} Removed ${rest[0]}`);
    return;
  }
  throw new UserError(COMMAND_HELP.memory);
}

/** @param {App} app @param {string[]} args @param {Flags} flags */
async function skills(app, args, flags) {
  const { project } = requireProject(app);
  const [sub, ...rest] = args;
  if (!sub || sub === 'list') {
    const all = await project.loadSkills();
    if (flags.json) return json(all);
    if (all.length === 0) return void out(`No shared skills yet. ${c.bold('campfire skills import .claude/skills/<name>')} or ${c.bold('campfire skills add <name> --description "..."')}`);
    for (const s of all) out(`${c.bold(s.name)}  ${c.dim(s.description)}`);
    return;
  }
  if (sub === 'add') {
    const name = rest[0];
    if (!name || !flags.description) throw new UserError(COMMAND_HELP.skills);
    const body = flags.file ? await readFile(flags.file, 'utf8') : flags.body ?? rest.slice(1).join(' ');
    const saved = await project.saveSkill({ name, description: flags.description, body });
    if (flags.json) return json({ name: saved });
    out(`${c.green('✓')} Shared skill ${c.bold(saved)} ${c.dim(`(.campfire/skills/${saved}/SKILL.md)`)}`);
    return;
  }
  if (sub === 'import') {
    const target = rest[0];
    if (!target) throw new UserError(COMMAND_HELP.skills);
    const path = (await stat(target)).isDirectory() ? join(target, 'SKILL.md') : target;
    const { data, body } = parseFrontmatter(await readFile(path, 'utf8'));
    const name = typeof data.name === 'string' ? data.name : basename(resolve(target)).replace(/\.md$/i, '');
    const description = typeof data.description === 'string' ? data.description : '';
    const saved = await project.saveSkill({ name, description, body });
    if (flags.json) return json({ name: saved, from: path });
    out(`${c.green('✓')} Imported ${c.bold(saved)} from ${c.dim(path)}`);
    return;
  }
  if (sub === 'show') {
    const s = (await project.loadSkills()).find((x) => x.name === rest[0]);
    if (!s) throw new UserError(`No skill "${rest[0]}".`);
    if (flags.json) return json(s);
    out(c.bold(s.name));
    out(c.dim(s.description));
    out();
    out(s.body);
    return;
  }
  if (sub === 'rm' || sub === 'remove') {
    if (!rest[0]) throw new UserError('Usage: campfire skills rm <name>');
    if (!(await project.deleteSkill(rest[0]))) throw new UserError(`No skill "${rest[0]}".`);
    if (flags.json) return json({ removed: rest[0] });
    out(`${c.dim('○')} Removed ${rest[0]}`);
    return;
  }
  throw new UserError(COMMAND_HELP.skills);
}

// ── sync / suggest / doctor ───────────────────────────────────────────────────

/** @param {App} app @param {Flags} flags */
async function sync(app, flags) {
  const { project, root } = requireProject(app);
  const targets = flags.targets ? list(flags.targets) : ['agents', 'claude'];
  const [mem, sk] = await Promise.all([project.loadMemory(), project.loadSkills()]);
  const results = await syncContextFiles({ root, memory: mem, skills: sk, targets, write: Boolean(flags.write) });
  if (flags.json) return json(results);
  for (const r of results) {
    const state = !r.changed ? c.dim('up to date') : r.written ? c.green(r.exists ? 'updated' : 'created') : c.yellow(r.exists ? 'would update' : 'would create');
    out(`  ${pad(r.file, 12)} ${state}`);
  }
  if (!flags.write && results.some((r) => r.changed)) out(c.dim(`\n  Nothing written. Run ${c.bold('campfire sync --write')} to apply (only campfire's marked block changes).`));
  out(c.dim(`  Targets: ${Object.entries(TARGETS).map(([k, v]) => `${k}=${v.file}`).join(', ')}`));
}

/** @param {App} app @param {Flags} flags */
async function suggestCmd(app, flags) {
  const connections = await app.home.loadConnections();
  const list_ = suggest(connections);
  if (flags.json) return json(list_);
  if (list_.length === 0) return void out('Every agent campfire knows is already connected.');
  out(c.dim('Agents you could add. Campfire never creates accounts: sign up and sign in yourself.\n'));
  for (const p of list_) {
    const tag = { yes: c.green('free'), limited: c.green('free (limited)'), changed: c.yellow('free tier changed'), unknown: c.dim('free tier unknown'), no: c.dim('paid plans') }[p.freeTier.status];
    out(`${c.bold(p.name)}  ${c.dim(p.vendor)}  ${tag}`);
    out(`  ${p.freeTier.note}`);
    if (p.adapter !== 'planned') {
      out(c.dim(`  install: ${p.install}`));
      out(c.dim(`  sign in: ${p.signIn}`));
      out(c.dim(`  then:    campfire connect ${p.id === 'claude-code' ? 'claude' : p.id}`));
    } else out(c.dim('  campfire adapter: planned'));
    out(c.dim(`  checked ${p.verifiedOn} · ${p.sources[0]}`));
    out();
  }
}

/** @param {App} app @param {Flags} flags */
async function doctor(app, flags) {
  /** @type {{ check: string, ok: boolean | null, detail: string }[]} */
  const checks = [];
  const major = Number(process.versions.node.split('.')[0]);
  checks.push({ check: 'Node.js', ok: major >= 22, detail: `v${process.versions.node}${major >= 22 ? '' : ' (campfire needs 22 or newer)'}` });
  checks.push({ check: 'Project', ok: app.root ? true : null, detail: app.root ?? 'no .campfire here (campfire init)' });
  checks.push({ check: 'Campfire home', ok: true, detail: `${campfireHome(app.env)} (connections + usage ledger, no credentials)` });
  const paidSet = [...new Set([...CLAUDE_PAID, ...CODEX_PAID, ...GEMINI_PAID, ...CURSOR_PAID])].filter((k) => app.env[k]);
  checks.push({
    check: 'Paid-route variables',
    ok: paidSet.length === 0 ? true : null,
    detail: paidSet.length === 0 ? 'none set' : `${paidSet.join(', ')} set: campfire removes them from agents unless a connection is pay-as-you-go with --allow-paid`,
  });
  const connections = await app.home.loadConnections();
  const avail = await checkAll(app, connections);
  for (const conn of connections) {
    const a = avail[conn.id];
    const ok = a.installed !== false && a.signedIn !== 'no' && a.problems.length === 0;
    checks.push({ check: `Agent ${conn.id}`, ok, detail: [a.version ? `v${a.version}` : null, `signed in: ${a.signedIn}`, `CLI billing: ${billingLabel(a.detectedBilling)}`, ...a.problems].filter(Boolean).join(' · ') });
  }
  if (flags.json) return json(checks);
  for (const ch of checks) out(`${ch.ok === true ? c.green('✓') : ch.ok === false ? c.red('✗') : c.yellow('!')} ${pad(ch.check, 22)} ${c.dim(ch.detail)}`);
  if (checks.some((ch) => ch.ok === false)) process.exitCode = 1;
}

main().catch((err) => {
  if (err instanceof UserError) {
    process.stderr.write(`${err.message}\n`);
    process.exitCode = err.exitCode;
    return;
  }
  if (err && err.name === 'SecretDetectedError') {
    process.stderr.write(`${c.red('✗')} ${err.message}\n`);
    process.exitCode = 2;
    return;
  }
  process.stderr.write(`${c.red('campfire hit an unexpected error:')} ${err?.stack ?? err}\n`);
  process.exitCode = 1;
});
