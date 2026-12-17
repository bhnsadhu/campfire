// @ts-check
/**
 * Minimal frontmatter for Markdown files (memory entries, SKILL.md).
 * Supports `key: value`, `key: [a, b]`, block lists (`- item`), quoted strings,
 * true/false, numbers and block text (`key: >` or `key: |` with indented lines,
 * as many SKILL.md descriptions use). Anything fancier stays a string.
 */

/** @typedef {string | number | boolean | string[]} FrontValue */

/**
 * @param {string} raw
 * @returns {FrontValue}
 */
function parseScalar(raw) {
  const v = raw.trim();
  if (v === 'true') return true;
  if (v === 'false') return false;
  if (/^-?\d+(\.\d+)?$/.test(v)) return Number(v);
  if (v.startsWith('[') && v.endsWith(']')) {
    const inner = v.slice(1, -1).trim();
    if (inner === '') return [];
    return inner.split(',').map((s) => unquote(s.trim())).filter((s) => s !== '');
  }
  return unquote(v);
}

/** @param {string} v */
function unquote(v) {
  if ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'"))) {
    const body = v.slice(1, -1);
    return v.startsWith('"') ? body.replace(/\\"/g, '"').replace(/\\\\/g, '\\') : body.replace(/''/g, "'");
  }
  return v;
}

/**
 * @param {string} text
 * @returns {{ data: Record<string, FrontValue>, body: string }}
 */
export function parseFrontmatter(text) {
  const normalized = text.replace(/\r\n/g, '\n');
  if (!normalized.startsWith('---\n')) return { data: {}, body: normalized };
  const end = normalized.indexOf('\n---', 4);
  if (end === -1) return { data: {}, body: normalized };
  const head = normalized.slice(4, end);
  let body = normalized.slice(end + 4);
  if (body.startsWith('\n')) body = body.slice(1);
  /** @type {Record<string, FrontValue>} */
  const data = {};
  /** @type {string | null} */
  let listKey = null;
  const lines = head.split('\n');
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (line.trim() === '' || line.trimStart().startsWith('#')) continue;
    const item = /^\s+-\s+(.*)$/.exec(line) ?? /^-\s+(.*)$/.exec(line);
    if (item && listKey) {
      const arr = data[listKey];
      if (Array.isArray(arr)) arr.push(unquote(item[1].trim()));
      continue;
    }
    const kv = /^([A-Za-z0-9_-]+):\s*(.*)$/.exec(line);
    if (!kv) continue;
    const [, key, value] = kv;
    const block = /^([>|])[+-]?\d?\s*(?:#.*)?$/.exec(value.trim());
    if (block) {
      /** @type {string[]} */
      const text = [];
      while (i + 1 < lines.length && (lines[i + 1].trim() === '' || /^\s/.test(lines[i + 1]))) text.push(lines[++i]);
      data[key] = blockText(text, block[1] === '>');
      listKey = null;
      continue;
    }
    if (value.trim() === '') {
      data[key] = [];
      listKey = key;
    } else {
      data[key] = parseScalar(value);
      listKey = null;
    }
  }
  return { data, body };
}

/**
 * The text of a YAML block scalar: indentation removed, and for `>` lines
 * folded into one paragraph per blank-line-separated group.
 * @param {string[]} lines
 * @param {boolean} folded
 */
function blockText(lines, folded) {
  const indents = lines.filter((l) => l.trim()).map((l) => /^\s*/.exec(l)?.[0].length ?? 0);
  const cut = indents.length ? Math.min(...indents) : 0;
  const plain = lines.map((l) => l.slice(cut).trimEnd());
  if (!folded) return plain.join('\n').trim();
  return plain
    .join('\n')
    .split(/\n{2,}/)
    .map((para) => para.split('\n').join(' ').trim())
    .filter(Boolean)
    .join('\n')
    .trim();
}

/** @param {string} s */
function quoteIfNeeded(s) {
  if (s === '' || /^[\s]|[\s]$|[:#\[\]{},"']|^(true|false|-?\d+(\.\d+)?)$/.test(s)) {
    return `"${s.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`;
  }
  return s;
}

/**
 * @param {Record<string, FrontValue | undefined>} data
 * @param {string} body
 */
export function stringifyFrontmatter(data, body) {
  const lines = ['---'];
  for (const [key, value] of Object.entries(data)) {
    if (value === undefined) continue;
    if (Array.isArray(value)) lines.push(`${key}: [${value.map((v) => quoteIfNeeded(String(v))).join(', ')}]`);
    else if (typeof value === 'string') lines.push(`${key}: ${quoteIfNeeded(value.replace(/\n/g, ' '))}`);
    else lines.push(`${key}: ${String(value)}`);
  }
  lines.push('---', '');
  return `${lines.join('\n')}${body.endsWith('\n') ? body : `${body}\n`}`;
}
