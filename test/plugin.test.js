import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile, readdir } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { join } from 'node:path';
import { parseFrontmatter } from '../src/core/frontmatter.js';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const json = async (path) => JSON.parse(await readFile(join(ROOT, path), 'utf8'));

test('the Claude Code and Codex plugins describe the same switchboard', async () => {
  const pkg = await json('package.json');
  const claude = await json('.claude-plugin/plugin.json');
  const codex = await json('.codex-plugin/plugin.json');
  for (const m of [claude, codex]) {
    assert.equal(m.name, 'switchboard');
    assert.equal(m.version, pkg.version, 'plugin versions follow package.json');
  }
  assert.equal(claude.description, codex.description);
});

test('the Claude Code plugin runs its own copy of switchboard', async () => {
  const claude = await json('.claude-plugin/plugin.json');
  const server = claude.mcpServers.switchboard;
  assert.equal(server.command, 'node');
  const script = server.args[0].replace('${CLAUDE_PLUGIN_ROOT}', ROOT);
  assert.ok(existsSync(script), `${script} exists`);
  assert.equal(server.args[1], 'mcp');
});

test('the Codex plugin starts switchboard with npx, with room for long asks', async () => {
  const pkg = await json('package.json');
  const codex = await json('.codex-plugin/plugin.json');
  const server = codex.mcpServers.switchboard;
  // Codex's plugin manifest can't point a server at the plugin's own files, so it
  // fetches switchboard from the repo with npx; nothing needs installing globally.
  assert.equal(server.command, 'npx');
  const spec = `github:${pkg.repository.url.match(/github\.com\/([^/]+\/[^/.]+)/)[1]}`;
  assert.deepEqual(server.args, ['-y', spec, 'mcp']);
  assert.ok(server.startup_timeout_sec >= 30, 'the first start downloads switchboard');
  assert.ok(server.tool_timeout_sec >= 600, 'Codex stops tools after 60s by default');
  assert.ok(codex.interface.defaultPrompt.length <= 3);
  assert.ok(codex.interface.defaultPrompt.every((p) => p.length <= 512));
  assert.ok(codex.skills.startsWith('./'));
});

test('one marketplace file serves both agents', async () => {
  const market = await json('.claude-plugin/marketplace.json');
  assert.equal(market.name, 'switchboard');
  assert.ok(market.owner?.name);
  assert.deepEqual(market.plugins.map((p) => [p.name, p.source]), [['switchboard', './']]);
  // A root .mcp.json would also prompt anyone who opens this repo in Claude Code.
  assert.equal(existsSync(join(ROOT, '.mcp.json')), false);
});

test('bundled skills follow the Agent Skills rules', async () => {
  const names = (await readdir(join(ROOT, 'skills'), { withFileTypes: true })).filter((d) => d.isDirectory()).map((d) => d.name);
  assert.ok(names.length >= 2);
  for (const name of names) {
    const { data, body } = parseFrontmatter(await readFile(join(ROOT, 'skills', name, 'SKILL.md'), 'utf8'));
    assert.equal(data.name, name, 'name matches its folder');
    assert.match(name, /^[a-z0-9]+(?:-[a-z0-9]+)*$/);
    assert.ok(name.length <= 64);
    assert.equal(typeof data.description, 'string');
    assert.ok(String(data.description).length > 0 && String(data.description).length <= 1024);
    assert.ok(body.trim().length > 0);
    for (const tool of body.match(/switchboard_[a-z]+/g) ?? []) {
      assert.match(await readFile(join(ROOT, 'src/node/mcp.js'), 'utf8'), new RegExp(`name: '${tool}'`), `${tool} is a real tool`);
    }
  }
});
