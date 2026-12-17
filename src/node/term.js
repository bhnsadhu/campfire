// @ts-check
/**
 * Terminal styling. Quiet by default: one accent colour, dim for secondary text,
 * and nothing at all when output isn't a terminal or NO_COLOR is set.
 */

/** @param {NodeJS.WriteStream} stream */
export function supportsColor(stream = process.stdout) {
  if (process.env.NO_COLOR || process.env.TERM === 'dumb') return false;
  if (process.env.FORCE_COLOR && process.env.FORCE_COLOR !== '0') return true;
  return Boolean(stream.isTTY);
}

/** @param {boolean} on */
export function palette(on) {
  /** @param {string} open @param {string} close */
  const wrap = (open, close) => (/** @type {string} */ s) => (on ? `\x1b[${open}m${s}\x1b[${close}m` : s);
  return {
    on,
    bold: wrap('1', '22'),
    dim: wrap('2', '22'),
    ember: wrap('38;5;208', '39'),
    green: wrap('32', '39'),
    red: wrap('31', '39'),
    yellow: wrap('33', '39'),
    cyan: wrap('36', '39'),
  };
}

/** @typedef {ReturnType<typeof palette>} Palette */

export const FLAME = '🔥';

/**
 * @param {string} text
 * @param {number} width
 */
export function truncate(text, width) {
  const chars = [...text];
  return chars.length <= width ? text : `${chars.slice(0, Math.max(0, width - 1)).join('')}…`;
}

/** @param {string} s */
export function stripAnsi(s) {
  // eslint-disable-next-line no-control-regex
  return s.replace(/\x1b\[[0-9;]*m/g, '');
}

/**
 * Pad accounting for ANSI codes.
 * @param {string} s
 * @param {number} width
 */
export function pad(s, width) {
  const len = [...stripAnsi(s)].length;
  return len >= width ? s : s + ' '.repeat(width - len);
}

/**
 * @param {string} text
 * @param {string} indent
 */
export function indent(text, indent = '    ') {
  return text
    .split('\n')
    .map((l) => (l ? indent + l : l))
    .join('\n');
}
