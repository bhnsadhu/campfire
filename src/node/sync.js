// @ts-check
import { readFile, readdir, rm, rmdir } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { redact } from '../core/redact.js';
import { stringifyFrontmatter } from '../core/frontmatter.js';
import { writeAtomic } from './store.js';
import { UserError } from './errors.js';

/** @typedef {import('../core/context.js').MemoryEntry} MemoryEntry */
/** @typedef {import('../core/context.js').Skill} Skill */

/**
 * Write shared memory into each agent's own context file, inside a managed
 * block, so agents that are opened directly (not through switchboard) know it too.
 * Text outside the block is never touched.
 *
 *   AGENTS.md  read by Codex and Cursor; Gemini CLI can be configured to read it
 *   CLAUDE.md  read by Claude Code
 *   GEMINI.md  read by Gemini CLI by default
 */

export const BEGIN = '<!-- switchboard:begin (managed by switchboard sync; edit .switchboard/memory instead) -->';
export const END = '<!-- switchboard:end -->';

/**
 * skills: the folder that agent reads Agent Skills from (checked 2026-12-17):
 * Claude Code reads .claude/skills; Codex reads .agents/skills; Gemini CLI reads
 * .gemini/skills or its .agents/skills alias.
 * @type {Record<string, { file: string, providers: string[], skills: string }>}
 */
export const TARGETS = {
  agents: { file: 'AGENTS.md', providers: ['codex', 'cursor'], skills: '.agents/skills' },
  claude: { file: 'CLAUDE.md', providers: ['claude-code'], skills: '.claude/skills' },
  gemini: { file: 'GEMINI.md', providers: ['gemini'], skills: '.agents/skills' },
};

/** Marks a skill folder switchboard wrote, so it never overwrites one you wrote. */
export const SKILL_MARK = '<!-- switchboard:managed (copied from .switchboard/skills by switchboard sync; edit it there) -->';
const MAX_DESCRIPTION = 1024;
const SKILL_NAME = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;

/** Text from memory can't close or open switchboard's block. */
const unmark = (/** @type {string} */ text) => text.replace(/switchboard:(begin|end|managed)/g, 'switchboard-$1');

/**
 * @param {MemoryEntry[]} memory
 * @param {Skill[]} skills
 * @param {string[]} audience provider ids and connection ids that read this file;
 *   entries restricted to any of them are included too
 */
export function renderBlock(memory, skills, audience) {
  const visible = memory.filter((m) => m.agents.length === 0 || m.agents.some((a) => audience.includes(a)));
  const lines = [BEGIN, '## Shared project memory (switchboard)', ''];
  if (visible.length === 0) lines.push('_No shared memory yet._', '');
  for (const m of visible) lines.push(`### ${unmark(m.title)}`, '', unmark(m.body.trim()), '');
  if (skills.length) {
    lines.push('### Skills', '', 'Full instructions live in `.switchboard/skills/<name>/SKILL.md`.', '');
    for (const s of skills) lines.push(`- **${s.name}**: ${unmark(s.description)}`);
    lines.push('');
  }
  lines.push(END);
  return redact(lines.join('\n')).text;
}

/**
 * @param {string} existing
 * @param {string} block
 */
export function applyBlock(existing, block) {
  const start = existing.indexOf(BEGIN);
  const end = start === -1 ? -1 : existing.indexOf(END, start + BEGIN.length);
  if (start !== -1 && end > start) return existing.slice(0, start) + block + existing.slice(end + END.length);
  const sep = existing.length === 0 ? '' : existing.endsWith('\n\n') ? '' : existing.endsWith('\n') ? '\n' : '\n\n';
  return `${existing}${sep}${block}\n`;
}

/**
 * @param {object} input
 * @param {string} input.root
 * @param {MemoryEntry[]} input.memory
 * @param {Skill[]} input.skills
 * @param {string[]} input.targets keys of TARGETS
 * @param {boolean} input.write
 * @param {{ id: string, provider: string }[]} [input.connections] so memory limited to a connection id reaches its file
 */
export async function syncContextFiles({ root, memory, skills, targets, write, connections = [] }) {
  const results = [];
  for (const key of targets) {
    const target = TARGETS[key];
    if (!target) throw new UserError(`Unknown sync target "${key}". Use: ${Object.keys(TARGETS).join(', ')}`);
    const path = join(root, target.file);
    const exists = existsSync(path);
    const before = exists ? await readFile(path, 'utf8') : '';
    const audience = [...target.providers, ...connections.filter((c) => target.providers.includes(c.provider)).map((c) => c.id)];
    const after = applyBlock(before, renderBlock(memory, skills, audience));
    const changed = before !== after;
    if (write && changed) await writeAtomic(path, after);
    results.push({ target: key, file: target.file, exists, changed, written: write && changed });
  }
  return results;
}

/**
 * @param {Skill} skill
 */
export function renderSkill(skill) {
  return redact(stringifyFrontmatter({ name: skill.name, description: skill.description.trim() }, `${SKILL_MARK}\n\n${skill.body.trim()}\n`)).text;
}

/**
 * Copy shared skills into each agent's own skills folder, so agents opened
 * directly can use them too. Only folders switchboard wrote are ever changed or
 * removed; a skill of yours with the same name is left alone and reported.
 * @param {object} input
 * @param {string} input.root
 * @param {Skill[]} input.skills
 * @param {string[]} input.targets keys of TARGETS
 * @param {boolean} input.write
 * @returns {Promise<{ dir: string, skill: string, action: 'create'|'update'|'remove'|'up-to-date'|'kept-yours'|'skipped', reason?: string, written: boolean }[]>}
 */
export async function syncSkillFolders({ root, skills, targets, write }) {
  const dirs = [...new Set(targets.map((key) => {
    const target = TARGETS[key];
    if (!target) throw new UserError(`Unknown sync target "${key}". Use: ${Object.keys(TARGETS).join(', ')}`);
    return target.skills;
  }))];
  /** @type {Awaited<ReturnType<typeof syncSkillFolders>>} */
  const results = [];
  for (const dir of dirs) {
    const base = join(root, dir);
    const wanted = new Set();
    for (const skill of skills) {
      if (!SKILL_NAME.test(skill.name) || skill.name.length > 64) {
        results.push({ dir, skill: skill.name, action: 'skipped', reason: 'name must be lowercase letters, numbers and single hyphens', written: false });
        continue;
      }
      const description = skill.description.trim();
      if (!description || description.length > MAX_DESCRIPTION) {
        results.push({ dir, skill: skill.name, action: 'skipped', reason: description ? `description is over ${MAX_DESCRIPTION} characters` : 'needs a description', written: false });
        continue;
      }
      wanted.add(skill.name);
      const file = join(base, skill.name, 'SKILL.md');
      const next = renderSkill(skill);
      const current = existsSync(file) ? await readFile(file, 'utf8') : null;
      if (current !== null && !current.includes(SKILL_MARK)) {
        results.push({ dir, skill: skill.name, action: 'kept-yours', reason: 'a skill with this name already exists and was not written by switchboard', written: false });
        continue;
      }
      if (current === null && existsSync(join(base, skill.name))) {
        results.push({ dir, skill: skill.name, action: 'kept-yours', reason: 'a folder with this name already exists', written: false });
        continue;
      }
      const action = current === null ? 'create' : current === next ? 'up-to-date' : 'update';
      if (write && action !== 'up-to-date') await writeAtomic(file, next);
      results.push({ dir, skill: skill.name, action, written: write && action !== 'up-to-date' });
    }
    // Copies of skills that were removed from .switchboard/skills.
    let entries = [];
    try {
      entries = await readdir(base, { withFileTypes: true });
    } catch {
      entries = [];
    }
    for (const e of entries) {
      if (!e.isDirectory() || wanted.has(e.name)) continue;
      const file = join(base, e.name, 'SKILL.md');
      if (skills.some((s) => s.name === e.name)) continue;
      const current = existsSync(file) ? await readFile(file, 'utf8') : '';
      if (!current.includes(SKILL_MARK)) continue;
      if (write) {
        await rm(file);
        await rmdir(join(base, e.name)).catch(() => {});
      }
      results.push({ dir, skill: e.name, action: 'remove', written: write });
    }
  }
  return results;
}
