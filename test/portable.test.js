import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

// The website's live demo runs src/core in the browser, unbundled.
// Keep it free of Node built-ins, process globals and npm imports.
test('src/core is browser-safe', async () => {
  const dir = fileURLToPath(new URL('../src/core/', import.meta.url));
  const files = (await readdir(dir)).filter((f) => f.endsWith('.js'));
  assert.ok(files.length > 5);
  for (const f of files) {
    const src = await readFile(join(dir, f), 'utf8');
    const imports = [...src.matchAll(/^\s*(?:import|export)\s[^'"]*?from\s+['"]([^'"]+)['"]/gm)].map((m) => m[1]);
    for (const spec of imports) assert.ok(spec.startsWith('./'), `${f} imports "${spec}"; core may only import ./ siblings`);
    assert.doesNotMatch(src, /\bprocess\.|\brequire\(|\bBuffer\b|__dirname/, `${f} uses a Node-only global`);
  }
});
