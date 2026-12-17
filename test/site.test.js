import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile, mkdtemp, rm, readdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildSite } from '../scripts/build-site.mjs';

const read = (/** @type {string} */ p) => readFile(new URL(`../${p}`, import.meta.url), 'utf8');

const BLOCKED_BOTS = [
  'GPTBot', 'meta-externalagent', 'meta-webindexer', 'FacebookBot', 'CCBot',
  'ClaudeBot', 'anthropic-ai', 'Bytespider', 'Amazonbot', 'Applebot-Extended',
  'Google-Extended', 'cohere-ai', 'Diffbot', 'ImagesiftBot', 'omgili',
];

test('robots.txt blocks AI training crawlers by name and query-string URLs for everyone', async () => {
  const robots = await read('site/robots.txt');
  const [blocked, rest] = robots.split('User-agent: *');
  for (const bot of BLOCKED_BOTS) assert.match(blocked, new RegExp(`^User-agent: ${bot}$`, 'm'), bot);
  assert.match(blocked, /^Disallow: \/$/m);
  assert.match(rest, /^Disallow: \/\*\?$/m);
  assert.match(rest, /^Sitemap: https:\/\/switchboard\.bhanusadhu\.com\/sitemap\.xml$/m);
});

test('llms.txt only mentions commands switchboard really has', async () => {
  const llms = await read('site/llms.txt');
  const cli = await read('src/cli.js');
  const commands = new Set([...cli.matchAll(/case '([a-z-]+)':/g)].map((m) => m[1]));
  const used = [...llms.matchAll(/`switchboard ([a-z-]+)/g)].map((m) => m[1]);
  assert.ok(used.length >= 5);
  for (const c of used) assert.ok(commands.has(c), `llms.txt mentions "switchboard ${c}"`);
});

test('the site build ships the browser core and a sitemap', async () => {
  const out = await mkdtemp(join(tmpdir(), 'switchboard-site-'));
  try {
    const { pages } = await buildSite(join(out, 'dist'));
    assert.ok(pages.includes(''));
    const files = await readdir(join(out, 'dist'));
    for (const f of ['robots.txt', 'llms.txt', 'sitemap.xml', 'core']) assert.ok(files.includes(f), f);
    const core = await readdir(join(out, 'dist', 'core'));
    assert.ok(core.includes('relay.js') && core.includes('mock-adapter.js'));
    const sitemap = await readFile(join(out, 'dist', 'sitemap.xml'), 'utf8');
    assert.match(sitemap, /<loc>https:\/\/switchboard\.bhanusadhu\.com\/<\/loc>/);
  } finally {
    await rm(out, { recursive: true, force: true });
  }
});

test('vercel.json sends security headers and builds without dependencies', async () => {
  const cfg = JSON.parse(await read('vercel.json'));
  assert.equal(cfg.buildCommand, 'node scripts/build-site.mjs');
  const all = cfg.headers.find((/** @type {any} */ h) => h.source === '/(.*)').headers.map((/** @type {any} */ h) => h.key);
  for (const k of ['Content-Security-Policy', 'X-Content-Type-Options', 'X-Frame-Options', 'Referrer-Policy']) assert.ok(all.includes(k), k);
});
