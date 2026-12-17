// @ts-check
import { mkdir, readFile, writeFile, rename, readdir, rm, appendFile, stat } from 'node:fs/promises';
import { existsSync, realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import { randomUUID } from 'node:crypto';
import { join, dirname, resolve } from 'node:path';
import { parseFrontmatter, stringifyFrontmatter } from '../core/frontmatter.js';
import { assertNoSecrets } from '../core/redact.js';
import { UserError } from './errors.js';

/** @typedef {import('../core/context.js').MemoryEntry} MemoryEntry */
/** @typedef {import('../core/context.js').Skill} Skill */
/** @typedef {import('../core/budget.js').Connection} Connection */
/** @typedef {import('../core/budget.js').LedgerEntry} LedgerEntry */
/** @typedef {import('../core/relay.js').RunRecord} RunRecord */
/** @typedef {import('../core/relay.js').StepSpec} StepSpec */

/**
 * Where switchboard keeps things:
 *   <project>/.switchboard/   memory, skills, pipelines (commit these), runs (ignored)
 *   ~/.switchboard/           connections and the usage ledger (yours, never committed)
 * No credentials live in either place.
 */

export const PROJECT_DIR = '.switchboard';

/** @param {NodeJS.ProcessEnv} env */
export function switchboardHome(env = process.env) {
  return env.SWITCHBOARD_HOME ? resolve(env.SWITCHBOARD_HOME) : join(homedir(), '.switchboard');
}

/**
 * Nearest folder at or above `start` that has a .switchboard directory. Your own
 * settings folder (~/.switchboard) doesn't count, or every folder in your home
 * would look like a project once you connect an agent.
 * @param {string} start
 * @param {NodeJS.ProcessEnv} [env]
 */
export function findProjectRoot(start, env = process.env) {
  const home = real(switchboardHome(env));
  let dir = resolve(start);
  for (;;) {
    const candidate = join(dir, PROJECT_DIR);
    if (existsSync(candidate) && real(candidate) !== home) return dir;
    const parent = dirname(dir);
    if (parent === dir) return null;
    dir = parent;
  }
}

/**
 * The real path, so /var and /private/var (or a symlinked home) compare equal.
 * @param {string} path
 */
function real(path) {
  try {
    return realpathSync(path);
  } catch {
    return resolve(path);
  }
}

/**
 * Refuse to make a project where switchboard keeps your own settings.
 * @param {string} root
 * @param {NodeJS.ProcessEnv} [env]
 */
export function assertProjectFolder(root, env = process.env) {
  if (real(join(resolve(root), PROJECT_DIR)) === real(switchboardHome(env))) {
    throw new UserError(`${resolve(root)} holds switchboard's own settings (${switchboardHome(env)}), so it can't be a project too. Run \`switchboard init\` inside a project folder.`);
  }
}

/**
 * Write via a temp file and rename, so a crash never leaves half a file.
 * @param {string} path
 * @param {string} data
 * @param {number} [mode]
 */
export async function writeAtomic(path, data, mode) {
  await mkdir(dirname(path), { recursive: true });
  const tmp = `${path}.${process.pid}.${Date.now()}.tmp`;
  await writeFile(tmp, data, mode ? { mode } : undefined);
  await rename(tmp, path);
}

/**
 * @template T
 * @param {string} path
 * @param {T} fallback
 * @returns {Promise<T>}
 */
async function readJson(path, fallback) {
  try {
    return JSON.parse(await readFile(path, 'utf8'));
  } catch (err) {
    if (/** @type {NodeJS.ErrnoException} */ (err).code === 'ENOENT') return fallback;
    throw new Error(`Could not read ${path}: ${/** @type {Error} */ (err).message}`);
  }
}

/** @param {string} text */
export function slugify(text) {
  const slug = text
    .toLowerCase()
    .normalize('NFKD')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 48);
  return slug || 'note';
}

const GITIGNORE = '# switchboard: run logs and local state stay on your machine\nruns/\nlocal/\n';

/** @param {string} root project folder */
export function openProject(root) {
  const base = join(root, PROJECT_DIR);
  const memDir = join(base, 'memory');
  const skillDir = join(base, 'skills');
  const pipeDir = join(base, 'pipelines');
  const runDir = join(base, 'runs');

  return {
    root,
    base,

    async init() {
      const created = !existsSync(base);
      for (const d of [memDir, skillDir, pipeDir, runDir]) await mkdir(d, { recursive: true });
      if (!existsSync(join(base, '.gitignore'))) await writeFile(join(base, '.gitignore'), GITIGNORE);
      return { created };
    },

    /** @returns {Promise<MemoryEntry[]>} */
    async loadMemory() {
      const files = await listFiles(memDir, '.md');
      const entries = await Promise.all(
        files.map(async (f) => {
          const { data, body } = parseFrontmatter(await readFile(join(memDir, f), 'utf8'));
          return {
            id: f.replace(/\.md$/, ''),
            title: typeof data.title === 'string' ? data.title : f.replace(/\.md$/, ''),
            body: body.trim(),
            tags: toList(data.tags),
            agents: toList(data.agents),
            updatedAt: typeof data.updatedAt === 'string' ? data.updatedAt : undefined,
          };
        }),
      );
      return entries.sort((a, b) => a.id.localeCompare(b.id));
    },

    /**
     * @param {{ id?: string, title: string, body: string, tags?: string[], agents?: string[] }} input
     * @returns {Promise<MemoryEntry>}
     */
    async saveMemory(input) {
      assertNoSecrets(`${input.title}\n${input.body}`, `Memory "${input.title}"`);
      let id = input.id ?? slugify(input.title);
      if (!input.id) {
        let n = 2;
        const stem = id;
        while (existsSync(join(memDir, `${id}.md`))) id = `${stem}-${n++}`;
      }
      const entry = {
        id,
        title: input.title.trim(),
        body: input.body.trim(),
        tags: input.tags ?? [],
        agents: input.agents ?? [],
        updatedAt: new Date().toISOString(),
      };
      await writeAtomic(
        join(memDir, `${id}.md`),
        stringifyFrontmatter({ title: entry.title, tags: entry.tags, agents: entry.agents, updatedAt: entry.updatedAt }, entry.body),
      );
      return entry;
    },

    /** @param {string} id */
    async deleteMemory(id) {
      const path = join(memDir, `${safeName(id)}.md`);
      if (!existsSync(path)) return false;
      await rm(path);
      return true;
    },

    /** @returns {Promise<Skill[]>} */
    async loadSkills() {
      /** @type {Skill[]} */
      const skills = [];
      let dirs = [];
      try {
        dirs = await readdir(skillDir, { withFileTypes: true });
      } catch {
        return skills;
      }
      for (const d of dirs) {
        if (!d.isDirectory()) continue;
        const file = join(skillDir, d.name, 'SKILL.md');
        if (!existsSync(file)) continue;
        const { data, body } = parseFrontmatter(await readFile(file, 'utf8'));
        // The folder name is the skill's name (as the Agent Skills spec requires),
        // so a crafted `name:` line can't point anywhere else.
        skills.push({
          name: d.name,
          description: typeof data.description === 'string' ? data.description : '',
          body: body.trim(),
        });
      }
      return skills.sort((a, b) => a.name.localeCompare(b.name));
    },

    /** @param {{ name: string, description: string, body: string }} skill */
    async saveSkill(skill) {
      const name = slugify(skill.name);
      assertNoSecrets(`${skill.description}\n${skill.body}`, `Skill "${name}"`);
      await writeAtomic(join(skillDir, name, 'SKILL.md'), stringifyFrontmatter({ name, description: skill.description }, skill.body));
      return name;
    },

    /** @param {string} name */
    async deleteSkill(name) {
      const dir = join(skillDir, safeName(name));
      if (!existsSync(dir)) return false;
      await rm(dir, { recursive: true });
      return true;
    },

    /** @param {string} name @returns {Promise<StepSpec[] | null>} */
    async loadPipeline(name) {
      const data = await readJson(join(pipeDir, `${safeName(name)}.json`), null);
      if (!data) return null;
      if (!Array.isArray(data.steps)) throw new Error(`Pipeline "${name}" has no steps array`);
      return data.steps;
    },

    /** @param {string} name @param {StepSpec[]} steps */
    async savePipeline(name, steps) {
      await writeAtomic(join(pipeDir, `${safeName(name)}.json`), `${JSON.stringify({ steps }, null, 2)}\n`);
    },

    async listPipelines() {
      return (await listFiles(pipeDir, '.json')).map((f) => f.replace(/\.json$/, ''));
    },

    /** @param {RunRecord} run */
    async saveRun(run) {
      await writeAtomic(join(runDir, `${run.id}.json`), `${JSON.stringify(run, null, 2)}\n`);
    },

    /** @param {string} id @returns {Promise<RunRecord | null>} */
    async loadRun(id) {
      if (id === 'last' || id === 'latest') {
        const [latest] = await this.listRunIds();
        if (!latest) return null;
        id = latest;
      }
      return readJson(join(runDir, `${safeName(id)}.json`), null);
    },

    /** Newest first. */
    async listRunIds() {
      return (await listFiles(runDir, '.json')).map((f) => f.replace(/\.json$/, '')).sort().reverse();
    },
  };
}

/** @param {string} home */
export function openHome(home) {
  const connFile = join(home, 'connections.json');
  const ledgerFile = join(home, 'ledger.jsonl');
  return {
    home,

    /** @returns {Promise<Connection[]>} */
    async loadConnections() {
      const data = await readJson(connFile, { version: 1, connections: [] });
      return Array.isArray(data.connections) ? data.connections : [];
    },

    /** @param {Connection[]} connections */
    async saveConnections(connections) {
      await writeAtomic(connFile, `${JSON.stringify({ version: 1, connections }, null, 2)}\n`, 0o600);
    },

    /** @returns {Promise<LedgerEntry[]>} */
    async readLedger() {
      let text = '';
      try {
        text = await readFile(ledgerFile, 'utf8');
      } catch (err) {
        if (/** @type {NodeJS.ErrnoException} */ (err).code === 'ENOENT') return [];
        throw err;
      }
      /** @type {LedgerEntry[]} */
      const out = [];
      for (const line of text.split('\n')) {
        if (!line.trim()) continue;
        try {
          out.push(JSON.parse(line));
        } catch {
          // A torn last line from a crash is skipped, not fatal.
        }
      }
      return out;
    },

    /** @param {LedgerEntry} entry */
    async appendLedger(entry) {
      await mkdir(home, { recursive: true });
      await appendFile(ledgerFile, `${JSON.stringify(entry)}\n`, { mode: 0o600 });
    },

    async ledgerSize() {
      try {
        return (await stat(ledgerFile)).size;
      } catch {
        return 0;
      }
    },

    /**
     * Note that this process is running agents, until the returned release()
     * is called. Agents that switchboard starts can see switchboard's MCP tools; this
     * registry is how those tools know not to start more agents (no loops).
     * @param {{ kind: string, task?: string }} info
     * @returns {Promise<() => Promise<void>>}
     */
    async registerActive(info) {
      const dir = join(home, 'active');
      await mkdir(dir, { recursive: true });
      const file = join(dir, `${process.pid}-${randomUUID()}.json`);
      const record = { pid: process.pid, kind: info.kind, task: (info.task ?? '').slice(0, 120), startedAt: new Date().toISOString() };
      await writeFile(file, `${JSON.stringify(record)}\n`, { mode: 0o600 });
      return async () => {
        await rm(file, { force: true });
      };
    },

    /**
     * Live registrations; entries left by crashed processes are cleaned up.
     * @returns {Promise<{ pid: number, kind: string, task: string, startedAt: string }[]>}
     */
    async listActive() {
      const dir = join(home, 'active');
      let names = [];
      try {
        names = await readdir(dir);
      } catch {
        return [];
      }
      const live = [];
      for (const name of names.filter((n) => n.endsWith('.json'))) {
        const file = join(dir, name);
        try {
          const record = JSON.parse(await readFile(file, 'utf8'));
          if (pidAlive(record.pid)) live.push(record);
          else await rm(file, { force: true });
        } catch {
          await rm(file, { force: true });
        }
      }
      return live;
    },
  };
}

/** @param {unknown} pid */
function pidAlive(pid) {
  if (typeof pid !== 'number' || !Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return /** @type {NodeJS.ErrnoException} */ (err).code === 'EPERM';
  }
}

/**
 * @param {string} dir
 * @param {string} ext
 */
async function listFiles(dir, ext) {
  try {
    return (await readdir(dir)).filter((f) => f.endsWith(ext) && !f.startsWith('.'));
  } catch {
    return [];
  }
}

/** @param {unknown} v @returns {string[]} */
function toList(v) {
  if (Array.isArray(v)) return v.map(String).filter(Boolean);
  if (typeof v === 'string' && v.trim()) return v.split(',').map((s) => s.trim()).filter(Boolean);
  return [];
}

/** Keep ids from escaping their folder. @param {string} name */
function safeName(name) {
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(name) || name.includes('..')) throw new UserError(`"${name}" isn't a valid name. Use letters, numbers, dots and dashes.`);
  return name;
}
