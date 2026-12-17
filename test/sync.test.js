import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, mkdir, writeFile, readFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { syncSkillFolders, SKILL_MARK } from '../src/node/sync.js';
import { parseFrontmatter } from '../src/core/frontmatter.js';

const skill = (name, description = `Use ${name}`, body = `Steps for ${name}.`) => ({ name, description, body });

async function tmp() {
  const root = await mkdtemp(join(tmpdir(), 'switchboard-sync-'));
  return { root, done: () => rm(root, { recursive: true, force: true }) };
}

test('skills become each agent\'s own skills, in the folders they read', async () => {
  const t = await tmp();
  try {
    const preview = await syncSkillFolders({ root: t.root, skills: [skill('test-first')], targets: ['agents', 'claude'], write: false });
    assert.deepEqual(preview.map((r) => `${r.dir}:${r.action}`), ['.agents/skills:create', '.claude/skills:create']);
    assert.equal(existsSync(join(t.root, '.claude')), false, 'preview writes nothing');
    await syncSkillFolders({ root: t.root, skills: [skill('test-first')], targets: ['agents', 'claude'], write: true });
    for (const dir of ['.agents/skills', '.claude/skills']) {
      const text = await readFile(join(t.root, dir, 'test-first', 'SKILL.md'), 'utf8');
      const { data, body } = parseFrontmatter(text);
      assert.equal(data.name, 'test-first');
      assert.equal(data.description, 'Use test-first');
      assert.ok(body.includes(SKILL_MARK));
      assert.match(body, /Steps for test-first/);
    }
    const again = await syncSkillFolders({ root: t.root, skills: [skill('test-first')], targets: ['agents', 'claude'], write: true });
    assert.ok(again.every((r) => r.action === 'up-to-date'));
  } finally {
    await t.done();
  }
});

test('Codex and Gemini share .agents/skills, so it is written once', async () => {
  const t = await tmp();
  try {
    const r = await syncSkillFolders({ root: t.root, skills: [skill('lint')], targets: ['agents', 'gemini'], write: false });
    assert.equal(r.length, 1);
    assert.equal(r[0].dir, '.agents/skills');
  } finally {
    await t.done();
  }
});

test('a skill you wrote yourself is never overwritten or removed', async () => {
  const t = await tmp();
  try {
    const mine = join(t.root, '.claude/skills/deploy');
    await mkdir(mine, { recursive: true });
    await writeFile(join(mine, 'SKILL.md'), '---\nname: deploy\ndescription: Mine\n---\n\nMy own steps.\n');
    const other = join(t.root, '.claude/skills/notes');
    await mkdir(other, { recursive: true });
    await writeFile(join(other, 'SKILL.md'), '---\nname: notes\ndescription: Also mine\n---\n');
    const r = await syncSkillFolders({ root: t.root, skills: [skill('deploy')], targets: ['claude'], write: true });
    assert.equal(r[0].action, 'kept-yours');
    assert.match(await readFile(join(mine, 'SKILL.md'), 'utf8'), /My own steps/);
    assert.ok(existsSync(join(other, 'SKILL.md')), 'unrelated skills stay');
  } finally {
    await t.done();
  }
});

test('changes and removals only touch copies switchboard wrote', async () => {
  const t = await tmp();
  try {
    await syncSkillFolders({ root: t.root, skills: [skill('a'), skill('b')], targets: ['claude'], write: true });
    const changed = await syncSkillFolders({ root: t.root, skills: [skill('a', 'Use a, now better')], targets: ['claude'], write: true });
    assert.deepEqual(changed.map((r) => `${r.skill}:${r.action}`), ['a:update', 'b:remove']);
    assert.equal(existsSync(join(t.root, '.claude/skills/b')), false);
    assert.match(await readFile(join(t.root, '.claude/skills/a/SKILL.md'), 'utf8'), /now better/);
  } finally {
    await t.done();
  }
});

test('skills without a usable description are skipped with a reason', async () => {
  const t = await tmp();
  try {
    const r = await syncSkillFolders({ root: t.root, skills: [skill('empty', ''), skill('long', 'x'.repeat(1100))], targets: ['agents'], write: true });
    assert.deepEqual(r.map((x) => x.action), ['skipped', 'skipped']);
    assert.match(r[0].reason ?? '', /description/);
    assert.equal(existsSync(join(t.root, '.agents/skills/empty')), false);
  } finally {
    await t.done();
  }
});
