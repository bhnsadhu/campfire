// @ts-check
// `switchboard mcp`: switchboard's tools inside Claude Code, Codex and any other
// MCP client, over stdio (newline-delimited JSON-RPC 2.0).
//
// Tools read and add shared memory, list skills, show usage, and ask another
// connected agent for a read-only second opinion. Asking is the only tool that
// spends anything, so it keeps every relay rule (budgets, no paid fallback)
// and refuses to run inside an agent switchboard itself started: no loops.
import { createInterface } from 'node:readline';
import { readFile } from 'node:fs/promises';
import { openApp, startRun, resolveAgent, agentRows, UserError } from './app.js';
import { findProjectRoot, openProject } from './store.js';
import { usageSummary, renderUsage } from '../core/report.js';
import { visibleTo } from '../core/context.js';
import { formatMeasured, formatTotal } from '../core/measure.js';
import { billingLabel, coveredByPlan } from '../core/usage.js';

/** @typedef {import('./app.js').App} App */

/** Revisions that use the initialize handshake, newest first. */
export const PROTOCOL_VERSIONS = ['2025-11-25', '2025-06-18', '2025-03-26', '2024-11-05'];
const MAX_TEXT = 40_000;
const ASK_ROLES = ['ask', 'review', 'plan'];

const PROJECT_ARG = {
  cwd: { type: 'string', description: 'Absolute path of the project folder. Defaults to the folder this session started in.' },
};

export const TOOLS = [
  {
    name: 'switchboard_status',
    title: 'Who is on the board',
    description: 'List the coding agents connected to switchboard, whether each can take work right now, and why not if it cannot.',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
    annotations: { readOnlyHint: true, openWorldHint: false },
  },
  {
    name: 'switchboard_memory',
    title: 'Read shared project memory',
    description: "Read the project's shared memory: notes every connected agent gets (stack, conventions, decisions). Filter by tag or by words in the title or text.",
    inputSchema: {
      type: 'object',
      properties: {
        ...PROJECT_ARG,
        tags: { type: 'array', items: { type: 'string' }, description: 'Only notes with one of these tags.' },
        query: { type: 'string', description: 'Only notes whose title or text contains this.' },
      },
      additionalProperties: false,
    },
    annotations: { readOnlyHint: true, openWorldHint: false },
  },
  {
    name: 'switchboard_remember',
    title: 'Add to shared project memory',
    description: 'Save a short note to shared project memory so every agent sees it next time. Use for durable facts and decisions, not task progress. Anything that looks like a credential is refused.',
    inputSchema: {
      type: 'object',
      properties: {
        ...PROJECT_ARG,
        title: { type: 'string', description: 'A few words, e.g. "Package manager".' },
        body: { type: 'string', description: 'The note itself.' },
        tags: { type: 'array', items: { type: 'string' }, description: 'Optional tags, e.g. ["build"].' },
      },
      required: ['title', 'body'],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
  },
  {
    name: 'switchboard_skills',
    title: 'Shared skills',
    description: 'List the skills shared in this project, or read one in full by name.',
    inputSchema: {
      type: 'object',
      properties: { ...PROJECT_ARG, name: { type: 'string', description: 'Skill to read in full. Omit to list them all.' } },
      additionalProperties: false,
    },
    annotations: { readOnlyHint: true, openWorldHint: false },
  },
  {
    name: 'switchboard_ask',
    title: 'Ask another agent',
    description:
      "Ask another connected coding agent (for example Codex from Claude Code, or Claude Code from Codex) for a second opinion: a review, a plan, or an answer. It reads the project but cannot change files. It uses that agent's own plan, follows the user's switchboard limits, and never falls back to paid usage. Can take a few minutes.",
    inputSchema: {
      type: 'object',
      properties: {
        ...PROJECT_ARG,
        question: { type: 'string', description: 'What you want from the other agent. Be specific and self-contained.' },
        agent: { type: 'string', description: 'Connection id or agent name (codex, claude, gemini, cursor). Default: the best free agent other than you.' },
        role: { type: 'string', enum: ASK_ROLES, description: 'ask (default), review or plan.' },
        context: { type: 'string', description: 'Extra context to pass along, e.g. a diff or the relevant snippet.' },
      },
      required: ['question'],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: true, openWorldHint: true },
  },
  {
    name: 'switchboard_usage',
    title: 'Usage and limits',
    description: 'How much each connected agent has used through switchboard in a recent window, against the limits the user set. Values an agent does not report are shown as unknown.',
    inputSchema: {
      type: 'object',
      properties: { hours: { type: 'number', description: 'Window in hours (default 24).' } },
      additionalProperties: false,
    },
    annotations: { readOnlyHint: true, openWorldHint: false },
  },
];

/**
 * Which provider is calling, from the client's self-description.
 * @param {string | undefined} name
 */
export function callerProvider(name) {
  const n = (name ?? '').toLowerCase();
  if (n.includes('claude')) return 'claude-code';
  if (n.includes('codex')) return 'codex';
  if (n.includes('gemini')) return 'gemini';
  if (n.includes('cursor') || n.includes('grok')) return 'cursor';
  return null;
}

class ToolError extends Error {}

/** @param {string} text */
function clip(text) {
  return text.length <= MAX_TEXT ? text : `${text.slice(0, MAX_TEXT)}\n\n[switchboard trimmed ${(text.length - MAX_TEXT).toLocaleString('en-US')} more characters; see \`switchboard report\` for the full reply]`;
}

/**
 * @param {Record<string, unknown>} args
 * @param {string} key
 * @param {{ required?: boolean, max?: number }} [o]
 */
function str(args, key, o = {}) {
  const v = args[key];
  if (v === undefined || v === null || v === '') {
    if (o.required) throw new ToolError(`"${key}" is required.`);
    return undefined;
  }
  if (typeof v !== 'string') throw new ToolError(`"${key}" must be a string.`);
  if (o.max && v.length > o.max) throw new ToolError(`"${key}" is too long (max ${o.max} characters).`);
  return v;
}

/** @param {Record<string, unknown>} args @param {string} key */
function strs(args, key) {
  const v = args[key];
  if (v === undefined || v === null) return [];
  if (!Array.isArray(v) || v.some((x) => typeof x !== 'string')) throw new ToolError(`"${key}" must be a list of strings.`);
  return /** @type {string[]} */ (v);
}

/**
 * @param {object} o
 * @param {App} o.app           opened at the folder the server started in
 * @param {NodeJS.ProcessEnv} [o.env]
 * @param {(message: object) => void} [o.notify]   send a JSON-RPC notification
 * @param {string} [o.version]
 */
export function createMcpHandler({ app, env = process.env, notify = () => {}, version = '0.0.0' }) {
  /** @type {{ name?: string, version?: string }} */
  let client = {};
  /** @type {Map<string | number, AbortController>} */
  const running = new Map();

  /** @param {Record<string, unknown>} args */
  const projectFor = (args) => {
    const cwd = str(args, 'cwd', { max: 4096 });
    // Looked up on every call, so `switchboard init` mid-session is picked up.
    const root = findProjectRoot(cwd ?? app.cwd, app.env);
    if (!root) {
      throw new ToolError(cwd ? `No switchboard in ${cwd}. Run \`switchboard init\` there first.` : `No switchboard in ${app.cwd}. Run \`switchboard init\` in the project, or pass "cwd" with the project's folder.`);
    }
    const scoped = openApp({ cwd: root, env: app.env });
    return { app: { ...scoped, adapters: app.adapters }, project: openProject(root), root };
  };

  const audience = async () => {
    const provider = callerProvider(client.name);
    if (!provider) return { connectionId: '', provider: '' };
    const conn = (await app.home.loadConnections()).find((c) => c.provider === provider);
    return { connectionId: conn?.id ?? provider, provider };
  };

  /** @type {Record<string, (args: Record<string, unknown>, ctx: { id: string | number, progressToken?: string | number }) => Promise<string>>} */
  const handlers = {
    async switchboard_status() {
      const rows = await agentRows(app);
      if (rows.length === 0) return 'Nobody is connected to switchboard yet. The user can run `switchboard connect claude` or `switchboard connect codex` in a terminal.';
      const me = callerProvider(client.name);
      const lines = rows.map((r) => {
        const c = r.connection;
        const you = c.provider === me ? ' (that is you)' : '';
        const status = r.ready ? 'ready' : `not ready: ${r.reasons.join('; ')}`;
        return `- ${c.id}: ${c.label}${you}, ${billingLabel(c.billing)}, ${status}`;
      });
      const active = await app.home.listActive();
      if (active.length) lines.push('', `Switchboard is running ${active.length} relay(s) right now, so switchboard_ask is paused until they finish.`);
      return lines.join('\n');
    },

    async switchboard_memory(args) {
      const { project } = projectFor(args);
      const tags = strs(args, 'tags');
      const query = str(args, 'query', { max: 200 })?.toLowerCase();
      const who = await audience();
      const entries = (await project.loadMemory())
        .filter((m) => visibleTo(m, who))
        .filter((m) => tags.length === 0 || m.tags.some((t) => tags.includes(t)))
        .filter((m) => !query || m.title.toLowerCase().includes(query) || m.body.toLowerCase().includes(query));
      if (entries.length === 0) return tags.length || query ? 'No shared memory matches that.' : 'No shared memory in this project yet. switchboard_remember adds a note.';
      return clip(entries.map((m) => `## ${m.title}${m.tags.length ? `  (#${m.tags.join(' #')})` : ''}\n\n${m.body.trim()}`).join('\n\n'));
    },

    async switchboard_remember(args) {
      const { project } = projectFor(args);
      const title = /** @type {string} */ (str(args, 'title', { required: true, max: 200 }));
      const body = /** @type {string} */ (str(args, 'body', { required: true, max: 20_000 }));
      const entry = await project.saveMemory({ title, body, tags: strs(args, 'tags'), agents: [] });
      return `Saved "${entry.title}" to shared memory (.switchboard/memory/${entry.id}.md). Every connected agent will see it.`;
    },

    async switchboard_skills(args) {
      const { project } = projectFor(args);
      const skills = await project.loadSkills();
      const name = str(args, 'name', { max: 120 });
      if (name) {
        const s = skills.find((x) => x.name === name);
        if (!s) throw new ToolError(`No skill "${name}". Shared skills: ${skills.map((x) => x.name).join(', ') || 'none'}.`);
        return clip(`# ${s.name}\n\n${s.description}\n\n${s.body.trim()}`);
      }
      if (skills.length === 0) return 'No shared skills in this project yet.';
      return skills.map((s) => `- ${s.name}: ${s.description}`).join('\n');
    },

    async switchboard_usage(args) {
      const raw = args.hours;
      if (raw !== undefined && (typeof raw !== 'number' || !Number.isFinite(raw))) throw new ToolError('"hours" must be a number.');
      const hours = Math.min(24 * 30, Math.max(1, Math.round(/** @type {number | undefined} */ (raw) ?? 24)));
      const [connections, ledger] = await Promise.all([app.home.loadConnections(), app.home.readLedger()]);
      return renderUsage(usageSummary(connections, ledger, Date.now(), hours), hours);
    },

    async switchboard_ask(args, ctx) {
      // Registered first, so a cancel that arrives early still stops it.
      const controller = new AbortController();
      running.set(ctx.id, controller);
      try {
        return await ask(args, ctx, controller.signal);
      } finally {
        running.delete(ctx.id);
      }
    },
  };

  /**
   * @param {Record<string, unknown>} args
   * @param {{ id: string | number, progressToken?: string | number }} ctx
   * @param {AbortSignal} signal
   */
  async function ask(args, ctx, signal) {
    if (env.SWITCHBOARD_AGENT === '1') {
      throw new ToolError('switchboard started this agent, so it cannot start another one from here. That keeps agents from calling each other in a loop.');
    }
    const active = await app.home.listActive();
    if (active.length) {
      throw new ToolError(`switchboard is already running a relay ("${active[0].task}"), so asks are paused until it finishes. That keeps agents from calling each other in a loop.`);
    }
    const scoped = projectFor(args);
    const question = /** @type {string} */ (str(args, 'question', { required: true, max: 20_000 }));
    const extra = str(args, 'context', { max: 60_000 });
    const role = str(args, 'role', { max: 20 }) ?? 'ask';
    if (!ASK_ROLES.includes(role)) throw new ToolError(`"role" must be one of ${ASK_ROLES.join(', ')}.`);
    const connections = await app.home.loadConnections();
    const me = callerProvider(client.name);
    let agent = 'auto';
    try {
      agent = resolveAgent(str(args, 'agent', { max: 60 }) ?? 'auto', connections);
    } catch (err) {
      throw new ToolError(/** @type {Error} */ (err).message);
    }
    if (signal.aborted) throw new ToolError('Cancelled before any agent started.');
    let progress = 0;
    const run = await startRun(scoped.app, {
      kind: 'ask',
      task: extra ? `${question}\n\n## Context from ${client.name ?? 'the asking agent'}\n\n${extra}` : question,
      steps: [{ role, agent, permissions: 'read-only', fallback: agent === 'auto' ? 'free' : 'none' }],
      excludeProviders: agent === 'auto' && me ? [me] : [],
      signal,
      onEvent: (e) => {
        if (ctx.progressToken === undefined || (e.type !== 'step:start' && e.type !== 'step:end' && e.type !== 'step:retry')) return;
        progress += 1;
        const who = e.step?.connectionId ?? 'an agent';
        notify({
          jsonrpc: '2.0',
          method: 'notifications/progress',
          params: { progressToken: ctx.progressToken, progress, message: e.type === 'step:start' ? `${who} is working` : e.type === 'step:retry' ? `${who} is out of usage, trying the next free agent` : `${who} finished` },
        });
      },
    });
    const step = run.steps[0];
    if (!step || step.status !== 'ok') {
      const why = step?.error?.message ?? step?.routing ?? 'no agent could take it';
      throw new ToolError(`No answer (${run.status}): ${why}`);
    }
    const u = step.usage;
    const usage = u
      ? `${formatMeasured(u.inputTokens, 'tokens')} in, ${formatMeasured(u.outputTokens, 'tokens')} out, billed ${coveredByPlan(u.billedUsd) ? 'to their plan' : formatMeasured(u.billedUsd, 'usd')}`
      : 'usage unknown';
    const totals = run.totals ? ` Total so far ${formatTotal(run.totals.costUsd, 'usd')} at list price.` : '';
    return clip(`${step.connectionId} answered (${step.routing}):\n\n${step.output.trim()}\n\n---\nswitchboard: ${usage}.${totals} Saved as run ${run.id}.`);
  }

  /**
   * Handle one JSON-RPC message. Returns the response, or null for notifications.
   * @param {any} msg
   * @returns {Promise<object | null>}
   */
  async function handle(msg) {
    const isRequest = msg && typeof msg === 'object' && 'id' in msg && msg.id !== null && typeof msg.method === 'string';
    const reply = (/** @type {object} */ result) => ({ jsonrpc: '2.0', id: msg.id, result });
    const fail = (/** @type {number} */ code, /** @type {string} */ message) => ({ jsonrpc: '2.0', id: msg?.id ?? null, error: { code, message } });
    if (!msg || typeof msg !== 'object' || msg.jsonrpc !== '2.0' || typeof msg.method !== 'string') {
      return msg && typeof msg === 'object' && 'id' in msg && !('result' in msg) && !('error' in msg) ? fail(-32600, 'Invalid request') : null;
    }
    const params = msg.params && typeof msg.params === 'object' ? msg.params : {};

    if (!isRequest) {
      if (msg.method === 'notifications/cancelled') running.get(params.requestId)?.abort();
      return null;
    }

    switch (msg.method) {
      case 'initialize': {
        client = params.clientInfo && typeof params.clientInfo === 'object' ? params.clientInfo : {};
        const asked = typeof params.protocolVersion === 'string' ? params.protocolVersion : '';
        return reply({
          protocolVersion: PROTOCOL_VERSIONS.includes(asked) ? asked : PROTOCOL_VERSIONS[0],
          capabilities: { tools: { listChanged: false } },
          serverInfo: { name: 'switchboard', title: 'switchboard', version },
          instructions:
            "switchboard shares project memory and skills between the user's coding agents and lets you ask another connected agent for a read-only second opinion. Read switchboard_memory at the start of a task. Ask before using switchboard_ask for anything large: it uses the other agent's plan.",
        });
      }
      case 'ping':
        return reply({});
      case 'tools/list':
        return reply({ tools: TOOLS });
      case 'tools/call': {
        const name = String(params.name ?? '');
        const fn = handlers[name];
        if (!fn) return fail(-32602, `Unknown tool: ${name}`);
        const args = params.arguments && typeof params.arguments === 'object' ? params.arguments : {};
        try {
          const text = await fn(args, { id: msg.id, progressToken: params._meta?.progressToken });
          return reply({ content: [{ type: 'text', text }], isError: false });
        } catch (err) {
          const known = err instanceof ToolError || err instanceof UserError || /** @type {Error} */ (err)?.name === 'SecretDetectedError';
          const text = known ? /** @type {Error} */ (err).message : `switchboard hit an unexpected error: ${/** @type {Error} */ (err)?.message ?? err}`;
          return reply({ content: [{ type: 'text', text }], isError: true });
        }
      }
      default:
        // Includes server/discover from newer clients, which then fall back to initialize.
        return fail(-32601, `Method not found: ${msg.method}`);
    }
  }

  return { handle, get client() { return client; } };
}

/**
 * Serve MCP over stdin/stdout until stdin closes. Logs go to stderr only.
 * @param {{ cwd?: string, env?: NodeJS.ProcessEnv }} [o]
 */
export async function serveStdio(o = {}) {
  const env = o.env ?? process.env;
  const cwd = o.cwd ?? env.CLAUDE_PROJECT_DIR ?? process.cwd();
  const app = openApp({ cwd, env });
  const pkg = JSON.parse(await readFile(new URL('../../package.json', import.meta.url), 'utf8'));
  const send = (/** @type {object} */ message) => process.stdout.write(`${JSON.stringify(message)}\n`);
  const mcp = createMcpHandler({ app, env, notify: send, version: pkg.version });
  const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
  /** @type {Promise<unknown>[]} */
  const pending = [];
  for await (const line of rl) {
    if (!line.trim()) continue;
    let msg;
    try {
      msg = JSON.parse(line);
    } catch {
      send({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } });
      continue;
    }
    const messages = Array.isArray(msg) ? msg : [msg];
    // Requests run concurrently so a long ask doesn't block pings or cancels.
    const work = Promise.all(messages.map((m) => mcp.handle(m))).then((responses) => {
      const out = responses.filter((r) => r !== null);
      if (out.length) send(Array.isArray(msg) ? out : out[0]);
    }).catch((err) => process.stderr.write(`switchboard mcp: ${err?.stack ?? err}\n`));
    pending.push(work);
  }
  await Promise.allSettled(pending);
}
