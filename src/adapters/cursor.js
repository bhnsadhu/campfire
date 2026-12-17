// @ts-check
import { availability } from '../core/adapter.js';
import { fromMaybe, unknown } from '../core/measure.js';
import { makeUsage } from '../core/usage.js';
import { childEnvFor, resolveBinary, firstVersion, notInstalled, processError, failure, parseLastJson, oneLine, runProcess } from './common.js';

/** @typedef {import('../core/adapter.js').Adapter} Adapter */
/** @typedef {import('../core/adapter.js').RunRequest} RunRequest */
/** @typedef {import('./common.js').AdapterDeps} AdapterDeps */

/**
 * Cursor's CLI. After SpaceX AI acquired Cursor, cursor.com's CLI docs redirect
 * to docs.grok.com, where the agent is "Grok Build" and the binary is `grok`.
 * Older installs may still have `cursor-agent`.
 *
 * Built from docs.grok.com (checked 2026-12-17), not run against a real install:
 * - grok -p "<prompt>" --output-format json  → "one JSON object at the end" (fields undocumented)
 * - --always-approve auto-approves every tool, including shell commands
 * - --no-auto-update is recommended for scripts
 * - XAI_API_KEY (and config api_key) take precedence over the signed-in session
 * The legacy `cursor-agent` flags (-p, --output-format json, --force) are from
 * Cursor's pre-acquisition docs and are not re-verified.
 */

export const PAID_ENV = ['XAI_API_KEY', 'CURSOR_API_KEY'];

/**
 * @param {RunRequest} req
 * @param {string} flavor 'grok' | 'cursor-agent'
 */
export function buildArgs(req, flavor) {
  if (flavor === 'cursor-agent') {
    const args = ['-p', req.prompt, '--output-format', 'json'];
    if (req.permissions === 'edit') args.push('--force');
    if (req.model) args.push('--model', req.model);
    return args;
  }
  const args = ['--no-auto-update', '-p', req.prompt, '--output-format', 'json', '--cwd', req.cwd];
  if (req.permissions === 'edit') args.push('--always-approve');
  if (req.model) args.push('--model', req.model);
  if (req.maxTurns) args.push('--max-turns', String(req.maxTurns));
  return args;
}

/** @param {string} stdout */
export function parseOutput(stdout) {
  const data = parseLastJson(stdout);
  if (!data || typeof data !== 'object' || Array.isArray(data)) {
    // Not JSON: keep the plain text so the handoff still works.
    const text = stdout.trim();
    return { text, error: text ? null : 'no output', usage: makeUsage({ notes: ['output was not JSON; usage unknown'] }, 'not reported'), sessionId: null };
  }
  const text = [data.result, data.response, data.text, data.output, data.message].find((v) => typeof v === 'string') ?? '';
  const isError = data.is_error === true || data.subtype === 'error' || data.type === 'error';
  const u = data.usage && typeof data.usage === 'object' ? data.usage : {};
  const reason = 'not in Grok Build output (fields undocumented)';
  const usage = makeUsage(
    {
      inputTokens: fromMaybe(u.input_tokens ?? u.inputTokens ?? u.prompt_tokens, 'reported', reason),
      outputTokens: fromMaybe(u.output_tokens ?? u.outputTokens ?? u.completion_tokens, 'reported', reason),
      cachedInputTokens: fromMaybe(u.cached_input_tokens ?? u.cache_read_input_tokens ?? u.cachedInputTokens, 'reported', reason),
      costUsd: typeof data.total_cost_usd === 'number' ? fromMaybe(data.total_cost_usd, 'estimated', reason) : unknown(reason),
      durationMs: fromMaybe(data.duration_ms, 'reported', reason),
      notes: ['Grok Build (Cursor) JSON fields are undocumented; switchboard shows only what it finds'],
    },
    reason,
  );
  return {
    text,
    error: isError ? (typeof data.error === 'string' ? data.error : text || 'error') : null,
    usage,
    sessionId: typeof data.session_id === 'string' ? data.session_id : null,
  };
}

/**
 * @param {AdapterDeps} [deps]
 * @returns {Adapter}
 */
export function createCursor(deps = {}) {
  const run = deps.run ?? runProcess;
  const baseEnv = () => deps.env ?? process.env;
  return {
    id: 'cursor',
    name: 'Cursor CLI (Grok Build)',

    async check(connection) {
      const { env, removed } = childEnvFor(connection, PAID_ENV, baseEnv());
      const bin = await resolveBinary(connection, ['grok', 'cursor-agent'], env);
      if (!bin) return notInstalled('`grok` (or legacy `cursor-agent`)', 'curl -fsSL https://x.ai/cli/unified/install.sh | bash');
      const v = await run(bin.path, ['--version'], { env, timeoutMs: 15_000 });
      const notes = [
        `using \`${bin.name}\`${bin.name === 'cursor-agent' ? ' (legacy Cursor CLI; flags not re-verified)' : ''}`,
        'no documented sign-in status command, so billing is whatever you confirm',
        'adapter is built from the docs and not yet tested against a real install',
        'a config api_key in ~/.grok/config.toml would bill the API and switchboard cannot see it',
      ];
      if (removed.length) notes.push(`switchboard removes ${removed.join(', ')} from its environment`);
      return availability({ installed: true, version: firstVersion(v.stdout), signedIn: 'unknown', detectedBilling: 'unknown', notes });
    },

    async run(req) {
      const { env, removed } = childEnvFor(req.connection, PAID_ENV, baseEnv());
      const bin = await resolveBinary(req.connection, ['grok', 'cursor-agent'], env);
      if (!bin) return failure({ kind: 'not-installed', message: 'Grok Build / Cursor CLI is not installed' }, 'not run');
      const flavor = bin.name === 'cursor-agent' ? 'cursor-agent' : 'grok';
      const warnings = removed.length ? [`removed ${removed.join(', ')} from the environment`] : [];
      if (req.permissions === 'edit' && flavor === 'grok') warnings.push('edit steps use --always-approve, which also approves shell commands');
      if (req.permissions !== 'edit') warnings.push('read-only is not verified for this CLI');
      const p = await run(bin.path, buildArgs(req, flavor), { cwd: req.cwd, env, timeoutMs: req.timeoutMs, signal: req.signal });
      const parsed = parseOutput(p.stdout);
      if (p.code === 0 && !parsed.error) {
        req.onOutput?.(parsed.text);
        return { ok: true, text: parsed.text, usage: parsed.usage, error: null, sessionId: parsed.sessionId, warnings };
      }
      return { ok: false, text: parsed.text, usage: parsed.usage, error: processError(p, 'Grok Build', oneLine(parsed.error ?? '')), sessionId: parsed.sessionId, warnings };
    },
  };
}
