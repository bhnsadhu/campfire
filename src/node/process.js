// @ts-check
import { spawn } from 'node:child_process';
import { access, constants, readFile } from 'node:fs/promises';
import { delimiter, join, isAbsolute, dirname } from 'node:path';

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
const GROUPS = process.platform !== 'win32';

/**
 * Agents still running. Each runs in its own process group, so a terminal's
 * Ctrl-C no longer reaches them on its own; stop them when switchboard exits.
 * @type {Set<number>}
 */
const live = new Set();
let exitHook = false;
/** @param {number} pid */
function track(pid) {
  live.add(pid);
  if (exitHook) return;
  exitHook = true;
  const killAll = () => {
    for (const p of live) killTree(p, 'SIGKILL');
  };
  process.once('exit', killAll);
  for (const [sig, code] of /** @type {const} */ ([['SIGTERM', 143], ['SIGHUP', 129]])) {
    if (process.listenerCount(sig) > 0) continue;
    process.once(sig, () => {
      killAll();
      process.exit(code);
    });
  }
}

/**
 * Signal the agent and everything it started (its process group).
 * @param {number} pid
 * @param {NodeJS.Signals} signal
 */
function killTree(pid, signal) {
  try {
    if (GROUPS) process.kill(-pid, signal);
    else process.kill(pid, signal);
  } catch {
    try {
      process.kill(pid, signal);
    } catch {
      // already gone
    }
  }
}

/**
 * npm installs CLIs on Windows as .cmd launchers, which Node won't start
 * without a shell. The launcher only runs node on a script, so run that
 * script directly instead of going through cmd.exe.
 * @param {string} text  the .cmd file's contents
 * @param {string} dir   the folder it lives in
 * @returns {string | null}
 */
export function shimTarget(text, dir) {
  const m = /"%(?:~?dp0)%\\?([^"%]+?\.(?:c|m)?js)"/i.exec(text);
  return m ? join(dir, m[1].replace(/\\/g, '/')) : null;
}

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
export async function runProcess(command, args, opts = {}) {
  if (process.platform === 'win32' && /\.(?:cmd|bat)$/i.test(command)) {
    const script = shimTarget(await readFile(command, 'utf8').catch(() => ''), dirname(command));
    if (!script) {
      return { code: null, stdout: '', stderr: '', timedOut: false, cancelled: false, truncated: false, spawnError: `${command} is a .cmd launcher switchboard can't run safely; install the agent's native binary or use WSL` };
    }
    return spawnProcess(process.execPath, [script, ...args], opts);
  }
  return spawnProcess(command, args, opts);
}

/**
 * @param {string} command
 * @param {string[]} args
 * @param {Parameters<typeof runProcess>[2]} [opts]
 * @returns {Promise<ProcessResult>}
 */
function spawnProcess(command, args, opts = {}) {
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
    /** @type {NodeJS.Timeout | undefined} */
    let exitTimer;
    /** @type {number | undefined} */
    let pid;

    /** @param {Partial<ProcessResult>} r */
    const finish = (r) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      clearTimeout(exitTimer);
      if (killTimer) {
        // Stopped on purpose: make sure nothing it started outlives it.
        clearTimeout(killTimer);
        if (pid) killTree(pid, 'SIGKILL');
      }
      if (pid) live.delete(pid);
      opts.signal?.removeEventListener('abort', onAbort);
      resolvePromise({ code: null, stdout, stderr, timedOut, cancelled, truncated, spawnError: null, ...r });
    };

    if (opts.signal?.aborted) {
      cancelled = true;
      finish({});
      return;
    }

    // Its own process group, so a timeout or cancel also stops whatever the
    // agent started (dev servers, MCP servers, shells).
    const child = spawn(command, args, {
      cwd: opts.cwd,
      env: opts.env ?? process.env,
      stdio: ['pipe', 'pipe', 'pipe'],
      shell: false,
      windowsHide: true,
      detached: GROUPS,
    });
    pid = child.pid;
    if (pid) track(pid);

    const stop = () => {
      if (killTimer || !pid) return;
      const target = pid;
      killTree(target, 'SIGTERM');
      killTimer = setTimeout(() => killTree(target, 'SIGKILL'), 5000);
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
    // Past the cap, keep nothing more: a gap in the middle would corrupt JSON lines.
    let stdoutFull = false;
    let stderrFull = false;
    child.stdout.on('data', (chunk) => {
      if (stdoutFull) return;
      if (stdout.length + chunk.length > MAX_BYTES) {
        truncated = stdoutFull = true;
        return;
      }
      stdout += chunk;
      opts.onStdout?.(chunk);
    });
    child.stderr.on('data', (chunk) => {
      if (stderrFull) return;
      if (stderr.length + chunk.length > MAX_BYTES) {
        truncated = stderrFull = true;
        return;
      }
      stderr += chunk;
    });
    child.on('error', (err) => finish({ spawnError: /** @type {NodeJS.ErrnoException} */ (err).code ?? err.message }));
    child.on('close', (code) => finish({ code }));
    // A grandchild holding the pipes open must not keep the step waiting forever.
    child.on('exit', (code) => {
      exitTimer = setTimeout(() => {
        child.stdout.destroy();
        child.stderr.destroy();
        finish({ code });
      }, 2000);
    });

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
