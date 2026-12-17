// @ts-check
import { runProcess } from './process.js';

export const DIFF_CAP = 12_000;

/**
 * The commit the project is on, or null outside a git repo or before the first commit.
 * @param {string} cwd
 * @returns {Promise<string | null>}
 */
export async function headCommit(cwd) {
  const p = await runProcess('git', ['rev-parse', '--verify', '--quiet', 'HEAD'], { cwd, timeoutMs: 15_000 });
  const sha = p.stdout.trim();
  return p.code === 0 && /^[0-9a-f]{40,64}$/.test(sha) ? sha : null;
}

/**
 * What an edit step changed, for the next agent's handoff. Read-only git commands
 * only. With `base` (the commit before the step), commits the agent made itself are
 * included too. Returns null outside a git repo or when nothing changed.
 * @param {string} cwd
 * @param {string | null} [base]
 * @returns {Promise<string | null>}
 */
export async function workingTreeChanges(cwd, base = null) {
  const status = await runProcess('git', ['status', '--porcelain', '--untracked-files=all'], { cwd, timeoutMs: 15_000 });
  if (status.code !== 0 || status.spawnError) return null;
  const files = status.stdout.trim();
  const head = base ? await headCommit(cwd) : null;
  const moved = Boolean(base && head && head !== base);
  let commits = '';
  if (moved) {
    const log = await runProcess('git', ['--no-pager', 'log', '--oneline', '--no-decorate', '--no-color', `${base}..${head}`], { cwd, timeoutMs: 15_000 });
    commits = log.code === 0 ? log.stdout.trim() : '';
  }
  if (!files && !moved) return null;
  const against = moved && base ? base : 'HEAD';
  const diff = await runProcess('git', ['--no-pager', 'diff', '--no-color', '--no-ext-diff', against], { cwd, timeoutMs: 30_000 });
  let body = diff.code === 0 ? diff.stdout : '';
  let note = '';
  if (body.length > DIFF_CAP) {
    body = body.slice(0, DIFF_CAP);
    note = `\n…diff truncated at ${DIFF_CAP.toLocaleString('en-US')} characters`;
  }
  /** @type {string[]} */
  const parts = [];
  if (commits) parts.push('Commits made during this step:', '```', commits, '```');
  if (files) parts.push(...(parts.length ? [''] : []), moved ? 'Uncommitted files (git status):' : 'Files changed (git status):', '```', files, '```');
  if (body.trim()) {
    const label = moved ? `Diff since the step started (from ${against.slice(0, 7)}, committed and uncommitted, tracked files):` : 'Diff against HEAD (tracked files):';
    parts.push('', label, '```diff', body.trimEnd() + note, '```');
  }
  return parts.join('\n');
}
