// @ts-check
import { availability } from '../core/adapter.js';
import { known, fromMaybe, unknown } from '../core/measure.js';
import { makeUsage } from '../core/usage.js';
import {
  childEnvFor,
  resolveBinary,
  firstVersion,
  notInstalled,
  processError,
  failure,
  parseLastJson,
  oneLine,
  runProcess,
} from './common.js';

/** @typedef {import('../core/adapter.js').Adapter} Adapter */
/** @typedef {import('../core/adapter.js').RunRequest} RunRequest */
/** @typedef {import('../core/adapter.js').AgentResult} AgentResult */
/** @typedef {import('../core/usage.js').Billing} Billing */
/** @typedef {import('./common.js').AdapterDeps} AdapterDeps */

/**
 * Claude Code, driven through its documented print mode:
 *   claude -p "<prompt>" --output-format json
 * Facts (code.claude.com/docs, checked 2026-12-17):
 * - In -p mode ANTHROPIC_API_KEY is always used when present, even with a
 *   subscription login. Switchboard removes it (and the other paid-route variables)
 *   unless the connection is pay-as-you-go with paid usage allowed.
 * - total_cost_usd is a client-side estimate at list price, not a bill.
 * - `claude auth status` prints JSON with authMethod; switchboard keeps only
 *   loggedIn, authMethod and subscriptionType (never the email or org).
 * - Switchboard never reads Claude's stored credentials; sign-in happens in Claude's own flow.
 */

export const PAID_ENV = [
  'ANTHROPIC_API_KEY',
  'ANTHROPIC_AUTH_TOKEN',
  'CLAUDE_CODE_USE_BEDROCK',
  'CLAUDE_CODE_USE_VERTEX',
  'CLAUDE_CODE_USE_FOUNDRY',
];

const READ_ONLY_TOOLS = 'Read,Grep,Glob';
const WRITE_TOOLS = 'Edit,Write,NotebookEdit';

/**
 * @param {RunRequest} req
 * @returns {string[]}
 */
export function buildArgs(req) {
  // The prompt goes over stdin (`claude -p` reads it there when no prompt
  // argument is given), so it never shows up in `ps` or hits argv limits.
  const args = ['-p', '--output-format', 'json'];
  if (req.permissions === 'edit') {
    args.push('--permission-mode', 'acceptEdits');
  } else {
    args.push('--permission-mode', 'default', '--allowedTools', READ_ONLY_TOOLS, '--disallowedTools', WRITE_TOOLS);
  }
  if (req.model) args.push('--model', req.model);
  if (req.maxTurns) args.push('--max-turns', String(req.maxTurns));
  if (req.maxBudgetUsd) args.push('--max-budget-usd', String(req.maxBudgetUsd));
  return args;
}

/**
 * @param {string} stdout
 * @param {number | null} code
 * @param {Billing} declared
 * @returns {{ signedIn: 'yes'|'no'|'unknown', billing: Billing, plan: string | null, method: string | null }}
 */
export function parseAuthStatus(stdout, code, declared) {
  const data = parseLastJson(stdout);
  if (!data || typeof data !== 'object') {
    return { signedIn: code === 1 ? 'no' : 'unknown', billing: 'unknown', plan: null, method: null };
  }
  const method = typeof data.authMethod === 'string' ? data.authMethod : null;
  const plan = typeof data.subscriptionType === 'string' ? data.subscriptionType : null;
  const signedIn = data.loggedIn === true ? 'yes' : data.loggedIn === false || method === 'none' ? 'no' : code === 0 ? 'yes' : 'unknown';
  /** @type {Billing} */
  let billing = 'unknown';
  if (method === 'claude.ai' || method === 'oauth_token') billing = plan === 'free' ? 'free' : declared === 'free' ? 'free' : 'subscription';
  else if (method === 'api_key' || method === 'api_key_helper' || method === 'third_party') billing = 'api-key';
  return { signedIn, billing, plan, method };
}

/**
 * Parse the JSON printed by `claude -p --output-format json`.
 * @param {string} stdout
 * @returns {{ data: any, text: string, isError: boolean, subtype: string | null, sessionId: string | null }}
 */
export function parseResult(stdout) {
  let data = parseLastJson(stdout);
  if (Array.isArray(data)) data = [...data].reverse().find((m) => m && m.type === 'result') ?? null;
  if (!data || typeof data !== 'object') return { data: null, text: '', isError: true, subtype: null, sessionId: null };
  return {
    data,
    text: typeof data.result === 'string' ? data.result : '',
    isError: data.is_error === true || (typeof data.subtype === 'string' && data.subtype !== 'success'),
    subtype: typeof data.subtype === 'string' ? data.subtype : null,
    sessionId: typeof data.session_id === 'string' ? data.session_id : null,
  };
}

/**
 * Tokens: per-model totals when present (they include subagents), else the
 * main-loop `usage` block.
 * @param {any} data
 * @param {Billing} billing
 */
export function usageFrom(data, billing) {
  const notes = ['Claude Code cost is a client-side estimate at list price'];
  if (billing === 'subscription' || billing === 'free') notes.push('on a Claude plan the estimate is not your bill');
  const reason = 'not in Claude Code output';
  /** @type {{ input: number, cacheWrite: number, cacheRead: number, output: number } | null} */
  let t = null;
  const mu = data?.modelUsage;
  if (mu && typeof mu === 'object' && Object.keys(mu).length > 0) {
    t = { input: 0, cacheWrite: 0, cacheRead: 0, output: 0 };
    for (const m of Object.values(mu)) {
      t.input += num(m?.inputTokens);
      t.cacheWrite += num(m?.cacheCreationInputTokens);
      t.cacheRead += num(m?.cacheReadInputTokens);
      t.output += num(m?.outputTokens);
    }
  } else if (data?.usage && typeof data.usage === 'object') {
    const u = data.usage;
    if (typeof u.input_tokens === 'number' && typeof u.output_tokens === 'number') {
      t = { input: u.input_tokens, cacheWrite: num(u.cache_creation_input_tokens), cacheRead: num(u.cache_read_input_tokens), output: u.output_tokens };
    }
  }
  return makeUsage(
    {
      inputTokens: t ? known(t.input + t.cacheWrite, 'reported') : unknown(reason),
      outputTokens: t ? known(t.output, 'reported') : unknown(reason),
      cachedInputTokens: t ? known(t.cacheRead, 'reported') : unknown(reason),
      costUsd: fromMaybe(data?.total_cost_usd, 'estimated', reason),
      durationMs: fromMaybe(data?.duration_ms, 'reported', reason),
      notes,
    },
    reason,
  );
}

/** @param {unknown} v */
function num(v) {
  return typeof v === 'number' && Number.isFinite(v) ? v : 0;
}

/**
 * Claude Code stopped at --max-budget-usd. Say what the cap was, what it had used
 * and what to do, since on a plan the cap measures list price, not a bill.
 * @param {RunRequest} req
 * @param {import('../core/usage.js').Usage} usage
 */
export function budgetMessage(req, usage) {
  const cap = req.maxBudgetUsd ? `$${req.maxBudgetUsd.toFixed(2)}` : 'its';
  const used = usage.costUsd.known ? ` after about $${usage.costUsd.value.toFixed(2)} at list price` : '';
  const plan = req.connection.billing === 'subscription' || req.connection.billing === 'free' ? ' On a plan this is usage, not a bill.' : '';
  return `Claude Code stopped at this step's ${cap} cap (--max-budget-usd)${used}.${plan} Raise the cap or leave it off.`;
}

/**
 * @param {AdapterDeps} [deps]
 * @returns {Adapter}
 */
export function createClaudeCode(deps = {}) {
  const run = deps.run ?? runProcess;
  const baseEnv = () => deps.env ?? process.env;
  return {
    id: 'claude-code',
    name: 'Claude Code',

    async check(connection) {
      const { env, removed } = childEnvFor(connection, PAID_ENV, baseEnv());
      const bin = await resolveBinary(connection, ['claude'], env);
      if (!bin) return notInstalled('`claude`', 'https://code.claude.com/docs/en/setup');
      const v = await run(bin.path, ['--version'], { env, timeoutMs: 15_000 });
      const version = firstVersion(v.stdout);
      const s = await run(bin.path, ['auth', 'status'], { env, timeoutMs: 15_000 });
      const auth = parseAuthStatus(s.stdout, s.code, connection.billing);
      const notes = [];
      if (removed.length) notes.push(`switchboard removes ${removed.join(', ')} from Claude's environment so it can't bill pay-as-you-go`);
      if (auth.method) notes.push(`signed in via ${auth.method}${auth.plan ? ` (${auth.plan} plan)` : ''}`);
      if (auth.signedIn === 'unknown') notes.push('`claude auth status` gave no answer this version understands');
      return availability({
        installed: true,
        version,
        signedIn: auth.signedIn,
        detectedBilling: auth.billing,
        plan: auth.plan,
        notes,
        problems: auth.signedIn === 'no' ? ['Claude Code is signed out. Run `claude auth login` yourself.'] : [],
      });
    },

    async run(req) {
      const { env, removed } = childEnvFor(req.connection, PAID_ENV, baseEnv());
      const bin = await resolveBinary(req.connection, ['claude'], env);
      if (!bin) return failure({ kind: 'not-installed', message: 'Claude Code (`claude`) is not installed' }, 'not run');
      const warnings = removed.length ? [`removed ${removed.join(', ')} so this run stays on your plan`] : [];
      const p = await run(bin.path, buildArgs(req), { cwd: req.cwd, env, input: req.prompt, timeoutMs: req.timeoutMs, signal: req.signal });
      const parsed = parseResult(p.stdout);
      const usage = parsed.data ? usageFrom(parsed.data, req.connection.billing) : makeUsage({}, 'Claude Code printed no result');
      if (parsed.data && Array.isArray(parsed.data.permission_denials) && parsed.data.permission_denials.length) {
        warnings.push(`${parsed.data.permission_denials.length} tool call(s) were denied by the step's permissions`);
      }
      if (p.code === 0 && parsed.data && !parsed.isError) {
        req.onOutput?.(parsed.text);
        return { ok: true, text: parsed.text, usage, error: null, sessionId: parsed.sessionId, warnings };
      }
      if (parsed.subtype === 'error_max_budget_usd') {
        return { ok: false, text: parsed.text, usage, error: { kind: 'failed', message: budgetMessage(req, usage) }, sessionId: parsed.sessionId, warnings };
      }
      if (parsed.subtype === 'error_max_turns') {
        return { ok: false, text: parsed.text, usage, error: { kind: 'failed', message: 'Claude Code hit its turn limit before finishing' }, sessionId: parsed.sessionId, warnings };
      }
      // No result JSON at all: whatever it printed is an error message, not an answer.
      const detail = parsed.data ? parsed.text : p.stdout.slice(-2000);
      const error = processError(p, 'Claude Code', oneLine(detail || ''));
      return { ok: false, text: parsed.text, usage, error, sessionId: parsed.sessionId, warnings };
    },
  };
}
