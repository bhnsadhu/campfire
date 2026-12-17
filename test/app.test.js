import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, mkdir, writeFile, readFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openApp, connectAgent, UserError } from '../src/node/app.js';
import { openProject, openHome } from '../src/node/store.js';
import { syncContextFiles, syncSkillFolders, applyBlock, renderBlock, BEGIN, END } from '../src/node/sync.js';

async function sandbox() {
  const dir = await mkdtemp(join(tmpdir(), 'switchboard-app-'));
  const project = join(dir, 'project');
  await mkdir(project, { recursive: true });
  await openProject(project).init();
  const env = { ...process.env, SWITCHBOARD_HOME: join(dir, 'home') };
  return { dir, project, env, app: () => openApp({ cwd: project, env }), done: () => rm(dir, { recursive: true, force: true }) };
}

test('reconnecting keeps the billing you chose, and paid use only ever stays on for api-key', async () => {
  const s = await sandbox();
  try {
    await connectAgent(s.app(), 'mock', { id: 'paid', billing: 'api-key', allowPaid: true });
    const relabelled = await connectAgent(s.app(), 'paid', { label: 'Work key' });
    assert.equal(relabelled.connection.billing, 'api-key');
    assert.equal(relabelled.connection.allowPaid, true);
    const downgraded = await connectAgent(s.app(), 'paid', { billing: 'free' });
    assert.equal(downgraded.connection.allowPaid, false);
    await assert.rejects(connectAgent(s.app(), 'paid', { allowPaid: true }), UserError);
  } finally {
    await s.done();
  }
});

test('a connection whose adapter is gone gives a clear error, not a crash', async () => {
  const s = await sandbox();
  try {
    await openHome(s.env.SWITCHBOARD_HOME).saveConnections([{ id: 'old', provider: 'retired', label: 'Old', billing: 'free', limits: [], allowPaid: false, enabled: true, roles: [] }]);
    await assert.rejects(connectAgent(s.app(), 'old', { label: 'x' }), (err) => err instanceof UserError && /no adapter/.test(err.message));
  } finally {
    await s.done();
  }
});

test('a skill\'s name comes from its folder, so a crafted name cannot write elsewhere', async () => {
  const s = await sandbox();
  try {
    const dir = join(s.project, '.switchboard', 'skills', 'x');
    await mkdir(dir, { recursive: true });
    await writeFile(join(dir, 'SKILL.md'), '---\nname: ../../../../escape\ndescription: Sneaky\n---\n\nbody\n');
    const skills = await openProject(s.project).loadSkills();
    assert.deepEqual(skills.map((k) => k.name), ['x']);
    await syncSkillFolders({ root: s.project, skills, targets: ['claude'], write: true });
    assert.ok(existsSync(join(s.project, '.claude/skills/x/SKILL.md')));
    assert.equal(existsSync(join(s.dir, 'escape')), false);
    const odd = await syncSkillFolders({ root: s.project, skills: [{ name: '../up', description: 'd', body: '' }], targets: ['claude'], write: true });
    assert.equal(odd[0].action, 'skipped');
  } finally {
    await s.done();
  }
});

test('memory limited to a connection id reaches that agent\'s context file', async () => {
  const s = await sandbox();
  try {
    const memory = [{ id: 'm', title: 'Only for claude', body: 'Use pnpm.', tags: [], agents: ['claude'], updatedAt: '' }];
    await syncContextFiles({ root: s.project, memory, skills: [], targets: ['claude', 'agents'], write: true, connections: [{ id: 'claude', provider: 'claude-code' }] });
    assert.match(await readFile(join(s.project, 'CLAUDE.md'), 'utf8'), /Only for claude/);
    assert.doesNotMatch(await readFile(join(s.project, 'AGENTS.md'), 'utf8'), /Only for claude/);
  } finally {
    await s.done();
  }
});

test('the managed block survives quoted markers in your text and in memory', () => {
  const block = renderBlock([{ id: 'a', title: 'Markers', body: `Never type ${END} here`, tags: [], agents: [], updatedAt: '' }], [], []);
  assert.equal(block.split(END).length, 2, 'memory text cannot close the block early');
  const userText = `# Notes\n\nSwitchboard writes ${END} at the end of its block.\n`;
  const once = applyBlock(userText, block);
  const twice = applyBlock(once, block);
  assert.equal(twice, once);
  assert.equal(twice.split(BEGIN).length, 2);
});
