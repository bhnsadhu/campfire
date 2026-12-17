import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseFrontmatter, stringifyFrontmatter } from '../src/core/frontmatter.js';
import { buildContextPacket, selectMemory } from '../src/core/context.js';
import { extractHandoff, makeHandoff } from '../src/core/handoff.js';
import { composePrompt } from '../src/core/prompt.js';

test('frontmatter round-trips the subset switchboard writes', () => {
  const text = stringifyFrontmatter({ title: 'Use: pnpm', tags: ['build', 'tooling'], agents: [], pinned: true, n: 3 }, 'Body here.');
  const { data, body } = parseFrontmatter(text);
  assert.deepEqual(data, { title: 'Use: pnpm', tags: ['build', 'tooling'], agents: [], pinned: true, n: 3 });
  assert.equal(body, 'Body here.\n');
});

test('frontmatter reads block lists and SKILL.md style headers', () => {
  const { data, body } = parseFrontmatter('---\nname: deploy\ndescription: "Ship it, carefully"\ntags:\n  - ops\n  - release\n---\n# Steps\n');
  assert.deepEqual(data, { name: 'deploy', description: 'Ship it, carefully', tags: ['ops', 'release'] });
  assert.equal(body, '# Steps\n');
  assert.deepEqual(parseFrontmatter('no frontmatter').data, {});
});

const memory = [
  { id: 'stack', title: 'Stack', body: 'Node 24, no deps.', tags: ['build'], agents: [] },
  { id: 'style', title: 'Style', body: 'Small functions.', tags: ['review'], agents: [] },
  { id: 'claude-only', title: 'Claude tips', body: 'Prefer plan mode.', tags: ['build'], agents: ['claude-code'] },
];
const skills = [{ name: 'release', description: 'How to cut a release', body: '1. Bump version\n2. Tag' }];
const audience = { connectionId: 'codex-free', provider: 'codex' };

test('memory is scoped by tag and by audience', () => {
  const { selected, skipped } = selectMemory(memory, { memoryTags: ['build'] }, audience);
  assert.deepEqual(selected.map((m) => m.id), ['stack']);
  assert.deepEqual(skipped.map((s) => s.entry.id).sort(), ['claude-only', 'style']);
  const claude = selectMemory(memory, {}, { connectionId: 'claude-pro', provider: 'claude-code' });
  assert.ok(claude.selected.some((m) => m.id === 'claude-only'));
});

test('packet puts the handoff first, lists skills by default and records a manifest', () => {
  const packet = buildContextPacket({
    memory,
    skills,
    scope: {},
    audience,
    handoff: { fromStep: '1-plan', agent: 'claude-pro', summary: 'Plan: do X' },
  });
  assert.ok(packet.text.startsWith('## Handoff from claude-pro'));
  assert.match(packet.text, /\*\*release\*\*: How to cut a release/);
  assert.doesNotMatch(packet.text, /Bump version/);
  assert.deepEqual(
    packet.manifest.filter((m) => m.included).map((m) => m.kind),
    ['handoff', 'memory', 'memory', 'skill-index'],
  );
  const held = packet.manifest.find((m) => m.id === 'claude-only');
  assert.equal(held?.included, false);
  assert.match(held?.reason ?? '', /restricted/);
});

test('packet sends full skills on request and respects the size cap', () => {
  const full = buildContextPacket({ memory: [], skills, scope: { skills: ['release', 'missing'] }, audience, handoff: null });
  assert.match(full.text, /Bump version/);
  assert.equal(full.manifest.find((m) => m.id === 'missing')?.reason, 'skill not found');

  const tiny = buildContextPacket({ memory, skills, scope: { maxChars: 40 }, audience, handoff: null });
  assert.equal(tiny.truncated, true);
  assert.ok(tiny.chars <= 40);
  assert.ok(tiny.manifest.some((m) => m.reason === 'context limit'));
});

test('packet redacts credentials that slipped into memory or a handoff', () => {
  const leaked = 'ghp_' + 'x'.repeat(36);
  const packet = buildContextPacket({
    memory: [{ id: 'oops', title: 'Oops', body: `token ${leaked}`, tags: [], agents: [] }],
    skills: [],
    scope: { skills: 'none' },
    audience,
    handoff: { fromStep: '1', agent: 'a', summary: `use ${leaked}` },
  });
  assert.doesNotMatch(packet.text, /ghp_x/);
  assert.equal(packet.redactions, 2);
});

test('extractHandoff takes the last Handoff section', () => {
  const text = 'Work...\n\n## Handoff\nold\n\nMore.\n\n## Handoff\n- Done: X\n- Next: Y\n\n## Appendix\nnoise';
  assert.deepEqual(extractHandoff(text), { summary: '- Done: X\n- Next: Y', derived: false });
});

test('extractHandoff falls back to the tail and says so', () => {
  const long = 'a'.repeat(5000);
  const h = extractHandoff(long);
  assert.equal(h.derived, true);
  assert.ok(h.summary.startsWith('…'));
  assert.equal(makeHandoff({ stepId: '2', role: 'build', connectionId: 'c', text: 'short reply' }).summary, 'short reply');
});

test('prompt starts with "# ", names the step and asks for a handoff', () => {
  const prompt = composePrompt({
    task: 'Add a dark mode toggle',
    step: { id: '1-plan', role: 'plan', permissions: 'read-only' },
    index: 0,
    total: 3,
    agentLabel: 'Claude (Pro)',
    contextText: '',
    crew: ['plan: Claude', 'build: Codex', 'review: auto'],
  });
  assert.ok(prompt.startsWith('# Switchboard relay: step 1 of 3 (plan)'));
  assert.match(prompt, /read-only/);
  assert.match(prompt, /## Handoff/);
  assert.doesNotMatch(prompt, /## Shared context/);
});

test('an oversized handoff is trimmed to fit, not dropped', () => {
  const summary = 'Changed the parser. '.repeat(2000);
  const packet = buildContextPacket({
    memory,
    skills,
    scope: { maxChars: 6000 },
    audience,
    handoff: { fromStep: '1-plan', role: 'plan', agent: 'claude-pro', summary, derived: false },
  });
  const item = packet.manifest.find((m) => m.kind === 'handoff');
  assert.equal(item?.included, true);
  assert.match(item?.reason ?? '', /trimmed/);
  assert.equal(packet.truncated, true);
  assert.ok(packet.chars <= 6000);
  assert.match(packet.text, /Handoff from claude-pro/);
  assert.match(packet.text, /switchboard trimmed \d+ characters of this handoff/);
});

test('frontmatter reads folded and literal block descriptions', () => {
  const folded = parseFrontmatter('---\nname: deploy\ndescription: >-\n  Deploys the app\n  to staging.\n\n  Asks first.\ntags: [ops]\n---\nbody\n');
  assert.equal(folded.data.description, 'Deploys the app to staging.\nAsks first.');
  assert.deepEqual(folded.data.tags, ['ops']);
  const literal = parseFrontmatter('---\ndescription: |\n  line one\n    indented\nname: x\n---\n');
  assert.equal(literal.data.description, 'line one\n  indented');
  assert.equal(literal.data.name, 'x');
});
