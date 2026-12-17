// @ts-check
import { availability } from '../core/adapter.js';
import { known, unknown } from '../core/measure.js';
import { makeUsage } from '../core/usage.js';
import { childEnvFor, resolveBinary, firstVersion, notInstalled, processError, failure, parseJsonLines, oneLine, runProcess } from './common.js';

/** @typedef {import('../core/adapter.js').Adapter} Adapter */
/** @typedef {import('../core/adapter.js').RunRequest} RunRequest */
/** @typedef {import('../core/usage.js').Billing} Billing */
/** @typedef {import('./common.js').AdapterDeps} AdapterDeps */

/**
 * OpenAI Codex CLI via `codex exec --json -` (prompt on stdin, JSON Lines events out).
 * Checked against the official docs (learn.chatgpt.com) and the openai/codex source
 * (codex-rs/exec/src/cli.rs, exec_events.rs, cli/src/login.rs) on 2026-12-17.
 * Not yet run against a live install.
 * - `-` reads the prompt from stdin (keeps it out of the process list)
 * - --sandbox read-only | workspace-write, --cd <dir>, --model <name>
 * - turn.completed usage {input_tokens, cached_input_tokens, cache_write_input_tokens,
 *   output_tokens, reasoning_output_tokens}; cached is part of input, reasoning is part
 *   of output (Codex's own total is non-cached input + output_tokens)
 * - there is no cost field, so cost stays unknown
 * - `codex login status` prints to stderr: "Logged in using ChatGPT",
 *   "API key configured - sk-…", "Not logged in", and a few others
 * - OPENAI_API_KEY / CODEX_API_KEY switch Codex to usage-based API billing
 */

export const PAID_ENV = ['OPENAI_API_KEY', 'CODEX_API_KEY'];

/** @param {RunRequest} req */
export function buildArgs(req) {
  const args = ['exec', '--json', '--sandbox', req.permissions === 'edit' ? 'workspace-write' : 'read-only', '--cd', req.cwd];
  if (req.model) args.push('--model', req.model);
  args.push('-');
  return args;
}

/**
 * Output of `codex login status` (strings from codex-rs/cli/src/login.rs).
 * The raw text can include a masked API key, so it is never stored.
 * @param {string} text
 * @param {number | null} code
 * @param {Billing} declared
 * @returns {{ signedIn: 'yes'|'no'|'unknown', billing: Billing, how: string | null }}
 */
export function parseLoginStatus(text, code, declared) {
  if (/not logged in/i.test(text)) return { signedIn: 'no', billing: 'unknown', how: null };
  if (/logged in using chatgpt/i.test(text)) return { signedIn: 'yes', billing: declared === 'free' ? 'free' : 'subscription', how: 'ChatGPT sign-in' };
  if (/api key configured|logged in using (?:an )?api key|bedrock/i.test(text)) return { signedIn: 'yes', billing: 'api-key', how: /bedrock/i.test(text) ? 'Amazon Bedrock' : 'API key' };
  if (/logged in using/i.test(text)) return { signedIn: 'yes', billing: 'unknown', how: 'token sign-in' };
  return { signedIn: code === 1 ? 'no' : 'unknown', billing: 'unknown', how: null };
}

/**
 * @param {string} stdout JSON Lines
 */
export function parseEvents(stdout) {
  const events = parseJsonLines(stdout);
  let text = '';
  /** @type {string | null} */
  let sessionId = null;
  /** @type {string | null} */
  let error = null;
  let sawUsage = false;
  const t = { input: 0, cached: 0, output: 0 };
  for (const e of events) {
    if (e.type === 'thread.started' && typeof e.thread_id === 'string') sessionId = e.thread_id;
    if (e.type === 'item.completed' && e.item && (e.item.type === 'agent_message' || e.item.item_type === 'agent_message')) {
      if (typeof e.item.text === 'string') text = e.item.text;
    }
    if (e.type === 'turn.completed' && e.usage && typeof e.usage === 'object') {
      sawUsage = true;
      const u = e.usage;
      const cached = typeof u.cached_input_tokens === 'number' ? u.cached_input_tokens : 0;
      t.input += (typeof u.input_tokens === 'number' ? u.input_tokens : 0) - cached;
      t.cached += cached;
      t.output += typeof u.output_tokens === 'number' ? u.output_tokens : 0;
    }
    if (e.type === 'turn.failed') error = e.error?.message ?? 'turn failed';
    if (e.type === 'error') error = e.message ?? e.error?.message ?? 'error';
  }
  const reason = 'not in Codex output';
  const usage = makeUsage(
    {
      inputTokens: sawUsage ? known(Math.max(0, t.input), 'reported') : unknown(reason),
      cachedInputTokens: sawUsage ? known(t.cached, 'reported') : unknown(reason),
      outputTokens: sawUsage ? known(t.output, 'reported') : unknown(reason),
      costUsd: unknown('Codex reports tokens but no cost'),
      notes: ['Codex reports tokens, not cost'],
    },
    reason,
  );
  return { text, sessionId, error, usage, events: events.length };
}

/**
 * @param {AdapterDeps} [deps]
 * @returns {Adapter}
 */
export function createCodex(deps = {}) {
  const run = deps.run ?? runProcess;
  const baseEnv = () => deps.env ?? process.env;
  return {
    id: 'codex',
    name: 'Codex CLI',

    async check(connection) {
      const { env, removed } = childEnvFor(connection, PAID_ENV, baseEnv());
      const bin = await resolveBinary(connection, ['codex'], env);
      if (!bin) return notInstalled('`codex`', 'curl -fsSL https://chatgpt.com/codex/install.sh | sh');
      const v = await run(bin.path, ['--version'], { env, timeoutMs: 15_000 });
      const s = await run(bin.path, ['login', 'status'], { env, timeoutMs: 15_000 });
      const status = parseLoginStatus(`${s.stdout}\n${s.stderr}`, s.code, connection.billing);
      const notes = ['Codex adapter is checked against the openai/codex source but not yet run against a live install'];
      if (removed.length) notes.push(`campfire removes ${removed.join(', ')} from Codex's environment so it can't bill the API`);
      if (status.how) notes.push(`signed in with ${status.how}`);
      return availability({
        installed: true,
        version: firstVersion(v.stdout),
        signedIn: status.signedIn,
        detectedBilling: status.billing,
        notes,
        problems: status.signedIn === 'no' ? ['Codex is signed out. Run `codex login` yourself.'] : [],
      });
    },

    async run(req) {
      const { env, removed } = childEnvFor(req.connection, PAID_ENV, baseEnv());
      const bin = await resolveBinary(req.connection, ['codex'], env);
      if (!bin) return failure({ kind: 'not-installed', message: 'Codex (`codex`) is not installed' }, 'not run');
      const warnings = removed.length ? [`removed ${removed.join(', ')} so this run stays on your plan`] : [];
      const p = await run(bin.path, buildArgs(req), { cwd: req.cwd, env, input: req.prompt, timeoutMs: req.timeoutMs, signal: req.signal });
      const parsed = parseEvents(p.stdout);
      if (!parsed.error && p.code !== 0 && /git repo|trusted director/i.test(p.stderr)) {
        return failure({ kind: 'failed', message: 'Codex only runs inside a git repository or a folder you have trusted. Run `git init` here, or trust the folder in Codex first.' }, 'not run', warnings);
      }
      if (p.code === 0 && !parsed.error && parsed.events > 0) {
        req.onOutput?.(parsed.text);
        return { ok: true, text: parsed.text, usage: parsed.usage, error: null, sessionId: parsed.sessionId, warnings };
      }
      return { ok: false, text: parsed.text, usage: parsed.usage, error: processError(p, 'Codex', oneLine(parsed.error ?? '')), sessionId: parsed.sessionId, warnings };
    },
  };
}
