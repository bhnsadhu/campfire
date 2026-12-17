import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtemp, rm, readFile, writeFile, mkdir } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, delimiter } from 'node:path';
import { fileURLToPath } from 'node:url';

const CLI = fileURLToPath(new URL('../src/cli.js', import.meta.url));
const BIN = fileURLToPath(new URL('./fixtures/bin/', import.meta.url));

/**
 * @param {string[]} args
 * @param {{ cwd: string, env: NodeJS.ProcessEnv, input?: string }} o
 * @returns {Promise<{ code: number | null, stdout: string, stderr: string }>}
 */
function cli(args, o) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [CLI, ...args], { cwd: o.cwd, env: o.env, stdio: ['pipe', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (d) => (stdout += d));
    child.stderr.on('data', (d) => (stderr += d));
    child.on('close', (code) => resolve({ code, stdout, stderr }));
    child.stdin.end(o.input ?? '');
  });
}

async function sandbox() {
  const dir = await mkdtemp(join(tmpdir(), 'switchboard-cli-'));
  const project = join(dir, 'project');
  await mkdir(project, { recursive: true });
  const env = {
    PATH: `${BIN}${delimiter}${process.env.PATH}`,
    HOME: dir,
    SWITCHBOARD_HOME: join(dir, 'home'),
    FAKE_LOG: join(dir, 'calls.jsonl'),
    NO_COLOR: '1',
  };
  const run = (args, input) => cli(args, { cwd: project, env, input });
  return { dir, project, env, run, cleanup: () => rm(dir, { recursive: true, force: true }) };
}

test('help, version and unknown commands', async () => {
  const s = await sandbox();
  try {
    const help = await s.run(['help']);
    assert.equal(help.code, 0);
    assert.match(help.stdout, /switchboard demo/);
    assert.match((await s.run(['--version'])).stdout, /^switchboard \d+\.\d+\.\d+/);
    const bad = await s.run(['frobnicate']);
    assert.equal(bad.code, 2);
    assert.match(bad.stderr, /Unknown command/);
    const badFlag = await s.run(['run', '--nope']);
    assert.equal(badFlag.code, 2);
  } finally {
    await s.cleanup();
  }
});

test('demo runs end to end with mock agents and leaves nothing behind', async () => {
  const s = await sandbox();
  try {
    const r = await s.run(['demo', '--json']);
    assert.equal(r.code, 0, r.stderr);
    const run = JSON.parse(r.stdout);
    assert.equal(run.status, 'completed');
    assert.deepEqual(run.steps.map((x) => x.connectionId), ['alpha', 'bravo', 'charlie']);
    assert.equal(existsSync(join(s.dir, 'home')), false, 'demo must not touch your real switchboard home');
  } finally {
    await s.cleanup();
  }
});

test('init → connect → memory → skills → run → report → usage', async () => {
  const s = await sandbox();
  try {
    const home0 = await s.run([]);
    assert.match(home0.stdout, /no switchboard in this folder yet/);

    const init = await s.run(['init']);
    assert.equal(init.code, 0, init.stderr);
    assert.match(init.stdout, /Set up switchboard/);
    assert.match(init.stdout, /switchboard connect claude/, 'detects the claude CLI on PATH');
    assert.ok(existsSync(join(s.project, '.switchboard', 'pipelines', 'relay.json')));
    assert.match(await readFile(join(s.project, '.switchboard', '.gitignore'), 'utf8'), /runs\//);

    const conn = await s.run(['connect', 'claude', '--roles', 'plan,review', '--limit', 'runs:10/24h']);
    assert.equal(conn.code, 0, conn.stderr);
    assert.match(conn.stdout, /joined the switchboard as claude/);
    assert.match(conn.stdout, /subscription \(reported by the CLI\)/);
    const saved = JSON.parse(await readFile(join(s.env.SWITCHBOARD_HOME, 'connections.json'), 'utf8'));
    assert.equal(saved.connections[0].billing, 'subscription');
    assert.doesNotMatch(JSON.stringify(saved), /person@example\.com/, 'no email stored');

    const codex = await s.run(['connect', 'codex', '--billing', 'free', '--roles', 'build']);
    assert.match(codex.stdout, /joined the switchboard as codex/);

    const mem = await s.run(['memory', 'add', 'Stack', 'Node 24 and no dependencies', '--tags', 'build']);
    assert.equal(mem.code, 0, mem.stderr);
    const fromStdin = await s.run(['memory', 'add', 'Style'], 'Small functions.');
    assert.equal(fromStdin.code, 0, fromStdin.stderr);
    const secret = await s.run(['memory', 'add', 'Oops', 'key ' + 'sk-ant-' + 'a'.repeat(40)]);
    assert.equal(secret.code, 2);
    assert.match(secret.stderr, /never stores credentials/);
    const list = JSON.parse((await s.run(['memory', 'list', '--json'])).stdout);
    assert.deepEqual(list.map((m) => m.id), ['stack', 'style']);

    await mkdir(join(s.project, '.claude', 'skills', 'deploy'), { recursive: true });
    await writeFile(join(s.project, '.claude', 'skills', 'deploy', 'SKILL.md'), '---\nname: deploy\ndescription: Ship safely\n---\nSteps here\n');
    const imp = await s.run(['skills', 'import', '.claude/skills/deploy']);
    assert.equal(imp.code, 0, imp.stderr);
    assert.match((await s.run(['skills', 'list'])).stdout, /deploy\s+Ship safely/);

    const dry = await s.run(['run', 'Add validation', '--dry-run', '--json']);
    assert.equal(dry.code, 0, dry.stderr);
    const planned = JSON.parse(dry.stdout);
    assert.equal(planned.status, 'planned');
    assert.deepEqual(planned.steps.map((x) => x.connectionId), ['claude', 'codex', 'claude']);
    assert.equal(existsSync(s.env.FAKE_LOG) && (await readFile(s.env.FAKE_LOG, 'utf8')).includes('"exec"'), false, 'dry run calls no agent');

    const real = await s.run(['run', 'Add validation', '--yes']);
    assert.equal(real.code, 0, real.stdout + real.stderr);
    assert.match(real.stdout, /✓ completed/);
    assert.match(real.stdout, /plan\s+claude/);
    assert.match(real.stdout, /build\s+codex/);

    const rep = await s.run(['report', '--handoffs']);
    assert.equal(rep.code, 0);
    assert.match(rep.stdout, /switchboard run .* completed/);
    assert.match(rep.stdout, /context sent: .*memory:stack/);
    assert.match(rep.stdout, /── 1-plan · claude → handoff/);

    const use = await s.run(['usage']);
    assert.match(use.stdout, /claude\s+subscription\s+2/);
    assert.match(use.stdout, /runs:10\/1d/);

    const runsList = await s.run(['runs', '--json']);
    assert.equal(JSON.parse(runsList.stdout).length, 1);

    const homeNow = await s.run([]);
    assert.match(homeNow.stdout, /● claude/);
    assert.match(homeNow.stdout, /2 memories · 1 skill/);
    assert.match(homeNow.stdout, /Last run/);
  } finally {
    await s.cleanup();
  }
});

test('blocked runs exit 3 and explain why; paid needs explicit opt-in', async () => {
  const s = await sandbox();
  try {
    await s.run(['init']);
    await s.run(['connect', 'gemini', '--billing', 'free']);
    const r = await s.run(['run', 'Review it', '--steps', 'review:gemini', '--yes']);
    assert.equal(r.code, 3);
    assert.match(r.stdout, /blocked/);
    assert.match(r.stdout, /confirm-billing/);

    const refuse = await s.run(['connect', 'codex', '--allow-paid']);
    assert.equal(refuse.code, 2);
    assert.match(refuse.stderr, /only applies to --billing api-key/);

    const fixed = await s.run(['connect', 'gemini', '--confirm-billing']);
    assert.match(fixed.stdout, /confirmed by you/);
    const ok = await s.run(['run', 'Review it', '--steps', 'review:gemini', '--yes']);
    assert.equal(ok.code, 0, ok.stdout);
  } finally {
    await s.cleanup();
  }
});

test('sync writes a managed block and keeps the rest of the file', async () => {
  const s = await sandbox();
  try {
    await s.run(['init']);
    await s.run(['memory', 'add', 'Stack', 'Node 24']);
    await writeFile(join(s.project, 'AGENTS.md'), '# My rules\n\nBe nice.\n');
    const preview = await s.run(['sync']);
    assert.match(preview.stdout, /AGENTS\.md\s+would update/);
    assert.match(preview.stdout, /CLAUDE\.md\s+would create/);
    assert.equal(existsSync(join(s.project, 'CLAUDE.md')), false);
    await s.run(['sync', '--write']);
    const agents = await readFile(join(s.project, 'AGENTS.md'), 'utf8');
    assert.match(agents, /^# My rules\n\nBe nice\.\n/);
    assert.match(agents, /switchboard:begin[\s\S]*### Stack\n\nNode 24[\s\S]*switchboard:end/);
    await s.run(['memory', 'add', 'Tests', 'Run npm test']);
    await s.run(['sync', '--write']);
    const again = await readFile(join(s.project, 'AGENTS.md'), 'utf8');
    assert.equal(again.match(/switchboard:begin/g)?.length, 1);
    assert.match(again, /### Tests/);
    assert.match((await s.run(['sync'])).stdout, /up to date/);
    await s.run(['skills', 'add', 'test-first', '--description', 'Write the failing test first', '--body', '1. Reproduce.']);
    assert.match((await s.run(['sync'])).stdout, /\.claude\/skills\/test-first\s+would create/);
    await s.run(['sync', '--write']);
    assert.match(await readFile(join(s.project, '.claude/skills/test-first/SKILL.md'), 'utf8'), /name: test-first/);
    assert.ok(existsSync(join(s.project, '.agents/skills/test-first/SKILL.md')));
  } finally {
    await s.cleanup();
  }
});

test('suggest, doctor, agents and disconnect', async () => {
  const s = await sandbox();
  try {
    const sug = await s.run(['suggest']);
    assert.match(sug.stdout, /Codex CLI/);
    assert.match(sug.stdout, /never creates accounts/);
    const doc = await s.run(['doctor', '--json'], undefined);
    const checks = JSON.parse(doc.stdout);
    assert.ok(checks.some((ch) => ch.check === 'Node.js' && ch.ok));
    await s.run(['connect', 'mock', '--id', 'tester']);
    const ag = await s.run(['agents']);
    assert.match(ag.stdout, /● tester/);
    const dis = await s.run(['disconnect', 'tester']);
    assert.match(dis.stdout, /left the switchboard/);
    assert.match((await s.run(['agents'])).stdout, /No agents on the board/);
  } finally {
    await s.cleanup();
  }
});

test('doctor flags paid-route variables without printing their values', async () => {
  const s = await sandbox();
  try {
    const value = 'sk-ant-' + 'k'.repeat(40);
    const r = await cli(['doctor'], { cwd: s.project, env: { ...s.env, ANTHROPIC_API_KEY: value } });
    assert.match(r.stdout, /ANTHROPIC_API_KEY set: switchboard removes them/);
    assert.doesNotMatch(r.stdout, /kkkk/);
  } finally {
    await s.cleanup();
  }
});

test('your home folder is not a project just because switchboard keeps settings there', async () => {
  const s = await sandbox();
  try {
    // Settings live in <home>/.switchboard, like a real install.
    const env = { ...s.env, SWITCHBOARD_HOME: join(s.dir, '.switchboard') };
    const inHome = (args) => cli(args, { cwd: s.project, env });
    const connect = await inHome(['connect', 'claude']);
    assert.equal(connect.code, 0, connect.stderr);
    const run = await inHome(['run', 'Fix the tests', '--yes']);
    assert.equal(run.code, 2);
    assert.match(run.stderr, /switchboard init/);
    const initHome = await cli(['init'], { cwd: s.dir, env });
    assert.equal(initHome.code, 2);
    assert.match(initHome.stderr, /can't be a project too/);
  } finally {
    await s.cleanup();
  }
});

test('bad budgets and missing skill files get a plain message', async () => {
  const s = await sandbox();
  try {
    await s.run(['init']);
    await s.run(['connect', 'claude']);
    for (const bad of ['--max-budget-usd=0', '--max-budget-usd=1,5', '--max-budget-usd=-2']) {
      const r = await s.run(['run', 'x', bad, '--yes']);
      assert.equal(r.code, 2, bad);
      assert.match(r.stderr, /Bad --max-budget-usd/);
    }
    const missing = await s.run(['skills', 'import', './skils/foo']);
    assert.equal(missing.code, 2);
    assert.match(missing.stderr, /No file or folder at/);
    assert.doesNotMatch(missing.stderr, /at .*\.js:\d+/, 'no stack trace');
    const noFile = await s.run(['skills', 'add', 'x', '--description', 'd', '--file', 'missing.md']);
    assert.equal(noFile.code, 2);
    assert.match(noFile.stderr, /No file at missing.md/);
  } finally {
    await s.cleanup();
  }
});

test('importing a SKILL.md names the skill after its folder and keeps a multi-line description', async () => {
  const s = await sandbox();
  try {
    await s.run(['init']);
    const folder = join(s.project, '.claude', 'skills', 'deploy');
    await mkdir(folder, { recursive: true });
    await writeFile(join(folder, 'SKILL.md'), '---\ndescription: >-\n  Deploys the app\n  to staging.\n---\n1. Build\n');
    const r = await s.run(['skills', 'import', join(folder, 'SKILL.md'), '--json']);
    assert.equal(r.code, 0, r.stderr);
    assert.equal(JSON.parse(r.stdout).name, 'deploy');
    const show = await s.run(['skills', 'show', 'deploy', '--json']);
    assert.equal(JSON.parse(show.stdout).description, 'Deploys the app to staging.');
  } finally {
    await s.cleanup();
  }
});

test('a dry run says it was not saved instead of pointing at an older run', async () => {
  const s = await sandbox();
  try {
    await s.run(['init']);
    await s.run(['connect', 'claude']);
    const r = await s.run(['run', 'Plan it', '--dry-run']);
    assert.equal(r.code, 0, r.stderr);
    assert.match(r.stdout, /Dry runs are not saved/);
    assert.doesNotMatch(r.stdout, /Details: switchboard report/);
  } finally {
    await s.cleanup();
  }
});
