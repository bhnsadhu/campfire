// @ts-check
import { runProcess } from './process.js';

export const DIFF_CAP = 12_000;

/**
 * What changed in the working tree, for the next agent's handoff. Read-only git
 * commands only. Returns null outside a git repo or when nothing changed.
 * @param {string} cwd
 * @returns {Promise<string | null>}
 */
export async function workingTreeChanges(cwd) {
  const status = await runProcess('git', ['status', '--porcelain', '--untracked-files=all'], { cwd, timeoutMs: 15_000 });
  if (status.code !== 0 || status.spawnError) return null;
  const files = status.stdout.trim();
  if (!files) return null;
  const diff = await runProcess('git', ['--no-pager', 'diff', '--no-color', '--no-ext-diff', 'HEAD'], { cwd, timeoutMs: 30_000 });
  let body = diff.code === 0 ? diff.stdout : '';
  let note = '';
  if (body.length > DIFF_CAP) {
    body = body.slice(0, DIFF_CAP);
    note = `\n…diff truncated at ${DIFF_CAP.toLocaleString('en-US')} characters`;
  }
  const parts = ['Files changed (git status):', '```', files, '```'];
  if (body.trim()) parts.push('', 'Diff against HEAD (tracked files):', '```diff', body.trimEnd() + note, '```');
  return parts.join('\n');
}
