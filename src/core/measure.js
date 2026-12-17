// @ts-check
/**
 * Measured values. Every number switchboard shows carries where it came from,
 * and a value nobody reported stays "unknown" instead of becoming 0.
 *
 * Browser-safe: no Node imports in src/core.
 */

/**
 * @typedef {'counted'|'reported'|'declared'|'estimated'} MeasureSource
 *   counted   switchboard counted it itself (runs, characters)
 *   reported  the agent's CLI printed it (token counts)
 *   declared  the user told switchboard (plan limits, free tier)
 *   estimated a client-side estimate (e.g. Claude Code's total_cost_usd)
 * @typedef {{ known: true, value: number, source: MeasureSource }} KnownValue
 * @typedef {{ known: false, reason: string }} UnknownValue
 * @typedef {KnownValue | UnknownValue} Measured
 * @typedef {{ value: number, complete: boolean, knownCount: number, unknownCount: number, source: MeasureSource | null }} Total
 */

/** Weakest source last: a total is only as strong as its weakest part. */
const STRENGTH = /** @type {const} */ ({ counted: 3, reported: 3, declared: 2, estimated: 1 });

/**
 * @param {number} value
 * @param {MeasureSource} source
 * @returns {KnownValue}
 */
export function known(value, source) {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    throw new TypeError(`known() needs a finite number, got ${String(value)}`);
  }
  return { known: true, value, source };
}

/**
 * @param {string} reason why the value is not available
 * @returns {UnknownValue}
 */
export function unknown(reason) {
  return { known: false, reason };
}

/**
 * A number from untrusted CLI output: known if it is a finite, non-negative number.
 * @param {unknown} value
 * @param {MeasureSource} source
 * @param {string} reason used when the value is missing or malformed
 * @returns {Measured}
 */
export function fromMaybe(value, source, reason) {
  if (typeof value === 'number' && Number.isFinite(value) && value >= 0) return known(value, source);
  return unknown(reason);
}

/**
 * Add measured values without pretending unknowns are zero.
 * @param {Measured[]} values
 * @returns {Total}
 */
export function sumMeasured(values) {
  let value = 0;
  let knownCount = 0;
  let unknownCount = 0;
  /** @type {MeasureSource | null} */
  let source = null;
  for (const m of values) {
    if (m.known) {
      value += m.value;
      knownCount += 1;
      if (source === null || STRENGTH[m.source] < STRENGTH[source]) source = m.source;
    } else {
      unknownCount += 1;
    }
  }
  return { value, complete: unknownCount === 0, knownCount, unknownCount, source };
}

/**
 * Add two measured values (unknown wins).
 * @param {Measured} a
 * @param {Measured} b
 * @returns {Measured}
 */
export function addMeasured(a, b) {
  if (!a.known) return a;
  if (!b.known) return b;
  const source = STRENGTH[a.source] <= STRENGTH[b.source] ? a.source : b.source;
  return known(a.value + b.value, source);
}

/** @typedef {'tokens'|'usd'|'ms'|'count'} Unit */

/**
 * @param {number} n
 * @param {Unit} unit
 */
function formatNumber(n, unit) {
  if (unit === 'usd') {
    if (n === 0) return '$0';
    if (n < 0.01) return `$${n.toFixed(4)}`;
    return `$${n.toFixed(2)}`;
  }
  if (unit === 'ms') {
    if (n < 1000) return `${Math.round(n)}ms`;
    const s = n / 1000;
    if (s < 60) return `${s.toFixed(1)}s`;
    const whole = Math.round(s);
    return `${Math.floor(whole / 60)}m ${whole % 60}s`;
  }
  return Math.round(n).toLocaleString('en-US');
}

/**
 * @param {Measured} m
 * @param {Unit} unit
 */
export function formatMeasured(m, unit) {
  if (!m.known) return 'unknown';
  const text = formatNumber(m.value, unit);
  return m.source === 'estimated' ? `~${text}` : text;
}

/**
 * "1,234" when complete, "≥ 1,234" when some parts are unknown, "unknown" when all are.
 * @param {Total} t
 * @param {Unit} unit
 */
export function formatTotal(t, unit) {
  if (t.knownCount === 0 && t.unknownCount > 0) return 'unknown';
  const text = formatNumber(t.value, unit);
  const prefix = t.source === 'estimated' ? '~' : '';
  return t.complete ? `${prefix}${text}` : `≥ ${prefix}${text}`;
}
