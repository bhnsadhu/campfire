// @ts-check
import { spawn } from 'node:child_process';
import { access, constants } from 'node:fs/promises';
import { delimiter, join, isAbsolute } from 'node:path';

/**
 * @typedef {object} ProcessResult
 * @property {number | null} code
 * @property {string} stdout
 * @property {string} stderr
 * @property {boolean} timedOut
 * @property {boolean} cancelled
 * @property {boolean} truncated
 * @property {string | null} spawnError  e.g. ENOENT when the binary is missing
 */

const MAX_BYTES = 16 * 1024 * 1024;

/**
 * Run a CLI without a shell. Never rejects: problems come back in the result.
 * @param {string} command
 * @param {string[]} args
 * @param {object} [opts]
 * @param {string} [opts.cwd]
 * @param {NodeJS.ProcessEnv} [opts.env]
 * @param {string} [opts.input]
 * @param {number} [opts.timeoutMs]
 * @param {AbortSignal} [opts.signal]
 * @param {(chunk: string) => void} [opts.onStdout]
 * @returns {Promise<ProcessResult>}
 */
export function runProcess(command, args, opts = {}) {
  return new Promise((resolvePromise) => {
    let stdout = '';
    let stderr = '';
    let truncated = false;
    let timedOut = false;
    let cancelled = false;
    let settled = false;
    /** @type {NodeJS.Timeout | undefined} */
    let timer;
    /** @type {NodeJS.Timeout | undefined} */
    let killTimer;

    /** @param {Partial<ProcessResult>} r */
    const finish = (r) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      clearTimeout(killTimer);
      opts.signal?.removeEventListener('abort', onAbort);
      resolvePromise({ code: null, stdout, stderr, timedOut, cancelled, truncated, spawnError: null, ...r });
    };

    if (opts.signal?.aborted) {
      cancelled = true;
      finish({});
      return;
    }

    const child = spawn(command, args, {
      cwd: opts.cwd,
      env: opts.env ?? process.env,
      stdio: ['pipe', 'pipe', 'pipe'],
      shell: false,
      windowsHide: true,
    });

    const stop = () => {
      child.kill('SIGTERM');
      killTimer = setTimeout(() => child.kill('SIGKILL'), 5000);
    };
    function onAbort() {
      cancelled = true;
      stop();
    }
    opts.signal?.addEventListener('abort', onAbort, { once: true });
    if (opts.timeoutMs) {
      timer = setTimeout(() => {
        timedOut = true;
        stop();
      }, opts.timeoutMs);
    }

    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', (chunk) => {
      if (stdout.length + chunk.length > MAX_BYTES) {
        truncated = true;
        return;
      }
      stdout += chunk;
      opts.onStdout?.(chunk);
    });
    child.stderr.on('data', (chunk) => {
      if (stderr.length + chunk.length > MAX_BYTES) {
        truncated = true;
        return;
      }
      stderr += chunk;
    });
    child.on('error', (err) => finish({ spawnError: /** @type {NodeJS.ErrnoException} */ (err).code ?? err.message }));
    child.on('close', (code) => finish({ code }));

    child.stdin.on('error', () => {});
    if (opts.input !== undefined) child.stdin.end(opts.input);
    else child.stdin.end();
  });
}

/**
 * Copy of an environment without the listed variables.
 * @param {NodeJS.ProcessEnv} env
 * @param {string[]} remove
 * @returns {{ env: NodeJS.ProcessEnv, removed: string[] }}
 */
export function scrubEnv(env, remove) {
  /** @type {NodeJS.ProcessEnv} */
  const out = {};
  /** @type {string[]} */
  const removed = [];
  const drop = new Set(remove.map((k) => k.toUpperCase()));
  for (const [k, v] of Object.entries(env)) {
    if (drop.has(k.toUpperCase())) {
      if (v) removed.push(k);
      continue;
    }
    out[k] = v;
  }
  return { env: out, removed };
}

/**
 * Find an executable on PATH (no shell, no `which`).
 * @param {string} name
 * @param {NodeJS.ProcessEnv} [env]
 */
export async function findExecutable(name, env = process.env) {
  if (isAbsolute(name)) return (await isExecutable(name)) ? name : null;
  const dirs = (env.PATH ?? env.Path ?? '').split(delimiter).filter(Boolean);
  const exts = process.platform === 'win32' ? (env.PATHEXT ?? '.EXE;.CMD;.BAT').split(';') : [''];
  for (const dir of dirs) {
    for (const ext of exts) {
      const candidate = join(dir, name + ext);
      if (await isExecutable(candidate)) return candidate;
    }
  }
  return null;
}

/** @param {string} path */
async function isExecutable(path) {
  try {
    await access(path, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}
