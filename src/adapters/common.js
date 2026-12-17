// @ts-check
import { runProcess, scrubEnv, findExecutable } from '../node/process.js';
import { availability, QUOTA_PATTERN, parseResetsAt } from '../core/adapter.js';
import { makeUsage } from '../core/usage.js';

/** @typedef {import('../core/budget.js').Connection} Connection */
/** @typedef {import('../core/adapter.js').AgentResult} AgentResult */
/** @typedef {import('../core/adapter.js').AgentError} AgentError */
/** @typedef {import('../node/process.js').ProcessResult} ProcessResult */

/**
 * @typedef {object} AdapterDeps
 * @property {NodeJS.ProcessEnv} [env]
 * @property {typeof runProcess} [run]
 */

/**
 * Environment variables that make a CLI bill pay-as-you-go. Switchboard removes
 * them unless this connection is a paid one the user explicitly allowed.
 * @param {Connection} c
 * @param {string[]} paidVars
 */
export function varsToRemove(c, paidVars) {
  return c.billing === 'api-key' && c.allowPaid ? [] : paidVars;
}

/**
 * @param {Connection} c
 * @param {string[]} paidVars
 * @param {NodeJS.ProcessEnv} base
 */
export function childEnvFor(c, paidVars, base) {
  // SWITCHBOARD_AGENT marks processes switchboard started, so switchboard's own MCP
  // tools inside them won't start more agents.
  return scrubEnv({ ...base, NO_COLOR: '1', SWITCHBOARD_AGENT: '1' }, varsToRemove(c, paidVars));
}

/**
 * Resolve the binary: connection option `command` wins, else the first of
 * `binaries` found on PATH.
 * @param {Connection} c
 * @param {string[]} binaries
 * @param {NodeJS.ProcessEnv} env
 * @returns {Promise<{ path: string, name: string } | null>}
 */
export async function resolveBinary(c, binaries, env) {
  const override = typeof c.options?.command === 'string' ? c.options.command : null;
  if (override) {
    const path = await findExecutable(override, env);
    return path ? { path, name: override.split(/[\\/]/).pop() ?? override } : null;
  }
  for (const name of binaries) {
    const path = await findExecutable(name, env);
    if (path) return { path, name };
  }
  return null;
}

/** @param {string} text */
export function firstVersion(text) {
  return /(\d+\.\d+\.\d+(?:[-.][\w.]+)?)/.exec(text)?.[1] ?? null;
}

/**
 * @param {string} binaryList
 * @param {string} install
 */
export function notInstalled(binaryList, install) {
  return availability({
    installed: false,
    problems: [`${binaryList} not found on PATH. Install it yourself (${install}); switchboard never installs agents.`],
  });
}

/**
 * Map a failed process to an AgentError.
 * @param {ProcessResult} p
 * @param {string} name
 * @param {string} [detail] message pulled from the CLI's own output
 * @returns {AgentError}
 */
export function processError(p, name, detail = '') {
  if (p.spawnError === 'ENOENT') return { kind: 'not-installed', message: `${name} is not installed` };
  if (p.spawnError) return { kind: 'failed', message: `could not start ${name}: ${p.spawnError}` };
  if (p.cancelled) return { kind: 'cancelled', message: 'cancelled' };
  if (p.timedOut) return { kind: 'timeout', message: `${name} took too long and was stopped` };
  // Only the CLI's own error text: stdout holds the model's words, and an
  // answer that talks about "rate limits" must not read as a quota error.
  const text = `${detail}\n${p.stderr}`;
  if (QUOTA_PATTERN.test(text)) {
    const resetsAt = parseResetsAt(text);
    return { kind: 'quota', message: oneLine(detail || p.stderr || 'usage limit reached'), ...(resetsAt ? { resetsAt } : {}) };
  }
  if (/not (?:logged|signed) in|please (?:log|sign) in|unauthori[sz]ed|authentication (?:failed|required|error)|invalid api key|run [`'\"]?\S+ (?:auth )?login/i.test(text)) {
    return { kind: 'auth', message: oneLine(detail || p.stderr || `${name} is not signed in`) };
  }
  return { kind: 'failed', message: oneLine(detail || p.stderr || `${name} exited with code ${p.code}`) };
}

/** @param {string} s */
export function oneLine(s) {
  const line = s.replace(/\s+/g, ' ').trim();
  return line.length > 300 ? `${line.slice(0, 297)}…` : line;
}

/**
 * @param {AgentError} error
 * @param {string} reason
 * @param {string[]} [warnings]
 * @returns {AgentResult}
 */
export function failure(error, reason, warnings = []) {
  return { ok: false, text: '', usage: makeUsage({}, reason), error, sessionId: null, warnings };
}

/**
 * Parse the last JSON value in some output (CLIs sometimes print a banner first).
 * @param {string} text
 * @returns {any}
 */
export function parseLastJson(text) {
  const trimmed = text.trim();
  if (!trimmed) return null;
  try {
    return JSON.parse(trimmed);
  } catch {
    // fall through
  }
  const lines = trimmed.split('\n');
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i].trim();
    if (!line.startsWith('{') && !line.startsWith('[')) continue;
    try {
      return JSON.parse(lines.slice(i).join('\n'));
    } catch {
      try {
        return JSON.parse(line);
      } catch {
        // keep looking
      }
    }
  }
  return null;
}

/**
 * @param {string} text
 * @returns {any[]}
 */
export function parseJsonLines(text) {
  /** @type {any[]} */
  const out = [];
  for (const line of text.split('\n')) {
    const t = line.trim();
    if (!t.startsWith('{')) continue;
    try {
      out.push(JSON.parse(t));
    } catch {
      // skip partial lines
    }
  }
  return out;
}

export { runProcess };
