#!/usr/bin/env node
// Builds the static website: site/ plus the browser-safe core (src/core),
// which the in-page demo imports. No dependencies; output goes to dist/
// (or the folder given as the first argument).
import { cp, mkdir, readdir, rm, writeFile } from 'node:fs/promises';
import { join, relative, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const ORIGIN = 'https://switchboard.bhanusadhu.com';

/** @param {string} dir @returns {Promise<string[]>} */
async function walk(dir) {
  const out = [];
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) out.push(...(await walk(path)));
    else out.push(path);
  }
  return out;
}

export async function buildSite(outDir = join(ROOT, 'dist')) {
  await rm(outDir, { recursive: true, force: true });
  await mkdir(outDir, { recursive: true });
  await cp(join(ROOT, 'site'), outDir, { recursive: true });
  await cp(join(ROOT, 'src', 'core'), join(outDir, 'core'), { recursive: true });
  const pages = (await walk(outDir))
    .filter((p) => p.endsWith('.html'))
    .map((p) => relative(outDir, p).split(sep).join('/'))
    .map((p) => (p === 'index.html' ? '' : p.replace(/(?:\/index)?\.html$/, '')))
    .sort();
  if (!pages.includes('')) pages.unshift('');
  const urls = pages.map((p) => `  <url><loc>${ORIGIN}/${p}</loc></url>`).join('\n');
  await writeFile(join(outDir, 'sitemap.xml'), `<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n${urls}\n</urlset>\n`);
  return { outDir, pages };
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const { outDir, pages } = await buildSite(process.argv[2]);
  process.stdout.write(`Built ${pages.length} page(s) into ${outDir}\n`);
}
