import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtemp, rm, writeFile, realpath } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { headCommit, workingTreeChanges } from '../src/node/git.js';

const git = (cwd, ...args) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', '-c', 'commit.gpgsign=false', ...args], { cwd, stdio: 'pipe' }).toString();

async function repo() {
  const dir = await realpath(await mkdtemp(join(tmpdir(), 'switchboard-git-')));
  git(dir, 'init', '-q');
  return dir;
}

test('headCommit is null before the first commit and outside a repo', async () => {
  const dir = await repo();
  try {
    assert.equal(await headCommit(dir), null);
    await writeFile(join(dir, 'a.js'), 'one\n');
    git(dir, 'add', '-A');
    git(dir, 'commit', '-qm', 'init');
    assert.match((await headCommit(dir)) ?? '', /^[0-9a-f]{40}/);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
  const plain = await mkdtemp(join(tmpdir(), 'switchboard-nogit-'));
  try {
    assert.equal(await headCommit(plain), null);
    assert.equal(await workingTreeChanges(plain), null);
  } finally {
    await rm(plain, { recursive: true, force: true });
  }
});

test('the handoff diff shows uncommitted edits, and nothing when nothing changed', async () => {
  const dir = await repo();
  try {
    await writeFile(join(dir, 'a.js'), 'one\n');
    git(dir, 'add', '-A');
    git(dir, 'commit', '-qm', 'init');
    const base = await headCommit(dir);
    assert.equal(await workingTreeChanges(dir, base), null);
    await writeFile(join(dir, 'a.js'), 'one\ntwo\n');
    const text = (await workingTreeChanges(dir, base)) ?? '';
    assert.match(text, /Files changed \(git status\)/);
    assert.match(text, /\+two/);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('the handoff diff still shows the change when the agent committed it', async () => {
  const dir = await repo();
  try {
    await writeFile(join(dir, 'a.js'), 'one\n');
    git(dir, 'add', '-A');
    git(dir, 'commit', '-qm', 'init');
    const base = await headCommit(dir);
    // The agent edits, commits, then leaves one more edit uncommitted.
    await writeFile(join(dir, 'a.js'), 'one\ntwo\n');
    git(dir, 'commit', '-qam', 'Add two');
    await writeFile(join(dir, 'b.js'), 'new\n');
    const text = (await workingTreeChanges(dir, base)) ?? '';
    assert.match(text, /Commits made during this step:/);
    assert.match(text, /Add two/);
    assert.match(text, /Uncommitted files \(git status\):[\s\S]*b\.js/);
    assert.match(text, /Diff since the step started/);
    assert.match(text, /\+two/);
    // Without a base, a committed change is invisible: that was the bug.
    assert.doesNotMatch((await workingTreeChanges(dir)) ?? '', /\+two/);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
