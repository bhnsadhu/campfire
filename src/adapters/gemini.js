// @ts-check
import { availability } from '../core/adapter.js';
import { known, unknown } from '../core/measure.js';
import { makeUsage } from '../core/usage.js';
import { childEnvFor, resolveBinary, firstVersion, notInstalled, processError, failure, parseLastJson, oneLine, runProcess } from './common.js';

/** @typedef {import('../core/adapter.js').Adapter} Adapter */
/** @typedef {import('../core/adapter.js').RunRequest} RunRequest */
/** @typedef {import('./common.js').AdapterDeps} AdapterDeps */

/**
 * Google Gemini CLI via `gemini -p "<prompt>" --output-format json`.
 * Built from geminicli.com docs (checked 2026-12-17), not yet run against a real install.
 * - Output: { response, stats, error? }; token field names inside stats are not documented,
 *   so they are read defensively and stay unknown if absent.
 * - Exit codes: 0 ok, 1 error/API failure, 42 input error, 53 turn limit.
 * - The docs say the unpaid tier moved to Antigravity CLI on 2026-06-18.
 * - `--approval-mode auto_edit` for edit steps is not confirmed in the docs we read.
 */

export const PAID_ENV = ['GEMINI_API_KEY', 'GOOGLE_API_KEY', 'GOOGLE_GENAI_USE_VERTEXAI', 'GOOGLE_APPLICATION_CREDENTIALS'];

/** @param {RunRequest} req */
export function buildArgs(req) {
  const args = ['-p', req.prompt, '--output-format', 'json'];
  if (req.permissions === 'edit') args.push('--approval-mode', 'auto_edit');
  if (req.model) args.push('--model', req.model);
  return args;
}

/** @param {string} stdout */
export function parseOutput(stdout) {
  const data = parseLastJson(stdout);
  if (!data || typeof data !== 'object' || Array.isArray(data)) {
    return { text: '', error: 'Gemini CLI printed no JSON result', usage: makeUsage({}, 'Gemini CLI printed no result') };
  }
  const text = typeof data.response === 'string' ? data.response : '';
  const error = data.error ? (typeof data.error === 'string' ? data.error : data.error.message ?? JSON.stringify(data.error)) : null;
  const models = data.stats?.models;
  const reason = 'not in Gemini CLI output';
  let found = false;
  const t = { prompt: 0, cached: 0, output: 0 };
  if (models && typeof models === 'object') {
    for (const m of Object.values(models)) {
      const tk = m?.tokens;
      if (!tk || typeof tk !== 'object') continue;
      if (typeof tk.prompt === 'number' || typeof tk.candidates === 'number') found = true;
      t.prompt += typeof tk.prompt === 'number' ? tk.prompt : 0;
      t.cached += typeof tk.cached === 'number' ? tk.cached : 0;
      t.output += (typeof tk.candidates === 'number' ? tk.candidates : 0) + (typeof tk.thoughts === 'number' ? tk.thoughts : 0);
    }
  }
  const usage = makeUsage(
    {
      inputTokens: found ? known(Math.max(0, t.prompt - t.cached), 'reported') : unknown(reason),
      cachedInputTokens: found ? known(t.cached, 'reported') : unknown(reason),
      outputTokens: found ? known(t.output, 'reported') : unknown(reason),
      costUsd: unknown('Gemini CLI reports tokens but no cost'),
      notes: ['Gemini CLI token fields are read defensively (not documented)'],
    },
    reason,
  );
  return { text, error, usage };
}

/**
 * @param {AdapterDeps} [deps]
 * @returns {Adapter}
 */
export function createGemini(deps = {}) {
  const run = deps.run ?? runProcess;
  const baseEnv = () => deps.env ?? process.env;
  return {
    id: 'gemini',
    name: 'Gemini CLI',

    async check(connection) {
      const { env, removed } = childEnvFor(connection, PAID_ENV, baseEnv());
      const bin = await resolveBinary(connection, ['gemini'], env);
      if (!bin) return notInstalled('`gemini`', 'npm install -g @google/gemini-cli');
      const v = await run(bin.path, ['--version'], { env, timeoutMs: 15_000 });
      const notes = [
        'Gemini CLI has no documented sign-in status command, so billing is whatever you confirm',
        'Gemini docs: the unpaid tier was replaced by Antigravity CLI on 2026-06-18',
        'Gemini adapter is built from the docs and not yet tested against a real install',
      ];
      if (removed.length) notes.push(`campfire removes ${removed.join(', ')} from Gemini's environment (a .gemini/.env file can still set them)`);
      return availability({ installed: true, version: firstVersion(v.stdout), signedIn: 'unknown', detectedBilling: 'unknown', notes });
    },

    async run(req) {
      const { env, removed } = childEnvFor(req.connection, PAID_ENV, baseEnv());
      const bin = await resolveBinary(req.connection, ['gemini'], env);
      if (!bin) return failure({ kind: 'not-installed', message: 'Gemini CLI (`gemini`) is not installed' }, 'not run');
      const warnings = removed.length ? [`removed ${removed.join(', ')} from the environment`] : [];
      if (req.permissions !== 'edit') warnings.push('read-only is not verified for Gemini CLI: it relies on headless mode not auto-approving edits');
      const p = await run(bin.path, buildArgs(req), { cwd: req.cwd, env, timeoutMs: req.timeoutMs, signal: req.signal });
      const parsed = parseOutput(p.stdout);
      if (p.code === 0 && !parsed.error) {
        req.onOutput?.(parsed.text);
        return { ok: true, text: parsed.text, usage: parsed.usage, error: null, sessionId: null, warnings };
      }
      if (p.code === 53 || p.code === 42) {
        const message = p.code === 53 ? 'Gemini CLI stopped: turn limit exceeded' : 'Gemini CLI rejected the input';
        return { ok: false, text: parsed.text, usage: parsed.usage, error: { kind: 'failed', message }, sessionId: null, warnings };
      }
      return { ok: false, text: parsed.text, usage: parsed.usage, error: processError(p, 'Gemini CLI', oneLine(parsed.error ?? '')), sessionId: null, warnings };
    },
  };
}
