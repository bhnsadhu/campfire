// @ts-check
import { readFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { redact } from '../core/redact.js';
import { writeAtomic } from './store.js';

/** @typedef {import('../core/context.js').MemoryEntry} MemoryEntry */
/** @typedef {import('../core/context.js').Skill} Skill */

/**
 * Write shared memory into each agent's own context file, inside a managed
 * block, so agents that are opened directly (not through campfire) know it too.
 * Text outside the block is never touched.
 *
 *   AGENTS.md  read by Codex and Cursor; Gemini CLI can be configured to read it
 *   CLAUDE.md  read by Claude Code
 *   GEMINI.md  read by Gemini CLI by default
 */

export const BEGIN = '<!-- campfire:begin (managed by campfire sync; edit .campfire/memory instead) -->';
export const END = '<!-- campfire:end -->';

/** @type {Record<string, { file: string, providers: string[] }>} */
export const TARGETS = {
  agents: { file: 'AGENTS.md', providers: ['codex', 'cursor'] },
  claude: { file: 'CLAUDE.md', providers: ['claude-code'] },
  gemini: { file: 'GEMINI.md', providers: ['gemini'] },
};

/**
 * @param {MemoryEntry[]} memory
 * @param {Skill[]} skills
 * @param {string[]} providers entries restricted to these providers are included too
 */
export function renderBlock(memory, skills, providers) {
  const visible = memory.filter((m) => m.agents.length === 0 || m.agents.some((a) => providers.includes(a)));
  const lines = [BEGIN, '## Shared project memory (campfire)', ''];
  if (visible.length === 0) lines.push('_No shared memory yet._', '');
  for (const m of visible) lines.push(`### ${m.title}`, '', m.body.trim(), '');
  if (skills.length) {
    lines.push('### Skills', '', 'Full instructions live in `.campfire/skills/<name>/SKILL.md`.', '');
    for (const s of skills) lines.push(`- **${s.name}**: ${s.description}`);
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
  const end = existing.indexOf(END);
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
 */
export async function syncContextFiles({ root, memory, skills, targets, write }) {
  const results = [];
  for (const key of targets) {
    const target = TARGETS[key];
    if (!target) throw new Error(`Unknown sync target "${key}". Use: ${Object.keys(TARGETS).join(', ')}`);
    const path = join(root, target.file);
    const exists = existsSync(path);
    const before = exists ? await readFile(path, 'utf8') : '';
    const after = applyBlock(before, renderBlock(memory, skills, target.providers));
    const changed = before !== after;
    if (write && changed) await writeAtomic(path, after);
    results.push({ target: key, file: target.file, exists, changed, written: write && changed });
  }
  return results;
}
