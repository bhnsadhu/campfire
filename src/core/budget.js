// @ts-check
import { known, sumMeasured } from './measure.js';
import { tokensOf } from './usage.js';

/** @typedef {import('./usage.js').Usage} Usage */
/** @typedef {import('./usage.js').Billing} Billing */
/** @typedef {import('./measure.js').Total} Total */

/**
 * A limit the user sets on a connection, over a rolling window.
 * @typedef {object} Limit
 * @property {'runs'|'tokens'|'costUsd'} metric
 * @property {number} max
 * @property {number} windowHours  e.g. 5, 24, 168 (week), 720 (30 days)
 */

/**
 * A connected agent account. Holds no credentials: the agent's own CLI keeps those.
 * @typedef {object} Connection
 * @property {string} id
 * @property {string} provider       adapter id: claude-code | codex | gemini | cursor | mock
 * @property {string} label
 * @property {Billing} billing       what the user says this account is
 * @property {string} [plan]         free-text plan name, user-declared
 * @property {Limit[]} limits
 * @property {boolean} allowPaid     must be true before switchboard runs anything that can cost money
 * @property {boolean} [billingConfirmed] user confirmed billing where the CLI cannot report it
 * @property {boolean} enabled
 * @property {string[]} roles        roles it may take; empty or ['*'] = any
 * @property {string} [model]
 * @property {Record<string, unknown>} [options]
 */

/**
 * One row of the usage ledger (no prompts, no output, just numbers).
 * @typedef {object} LedgerEntry
 * @property {string} ts ISO time
 * @property {string} runId
 * @property {string} stepId
 * @property {string} connectionId
 * @property {string} provider
 * @property {Billing} billing
 * @property {'ok'|'failed'|'quota'|'cancelled'} outcome
 * @property {Usage} usage
 * @property {string} [resetsAt] when a quota error says the limit resets
 */

/**
 * @typedef {object} LimitStatus
 * @property {Limit} limit
 * @property {Total} used
 * @property {'ok'|'exhausted'|'unknown'} state
 * @property {number | null} remaining  null when usage is not fully known
 */

/**
 * @typedef {object} BudgetStatus
 * @property {'ok'|'blocked'|'unknown'} state
 * @property {string[]} reasons
 * @property {LimitStatus[]} limits
 * @property {string | null} blockedUntil
 */

export const QUOTA_COOLDOWN_MINUTES = 60;

/**
 * @param {LedgerEntry} entry
 * @param {Limit['metric']} metric
 */
function metricOf(entry, metric) {
  if (metric === 'runs') return known(1, 'counted');
  if (metric === 'tokens') return tokensOf(entry.usage);
  return entry.usage.costUsd;
}

/**
 * @param {Limit} limit
 * @param {LedgerEntry[]} entries entries for this connection
 * @param {number} now ms
 * @returns {LimitStatus}
 */
export function evaluateLimit(limit, entries, now) {
  const since = now - limit.windowHours * 3600_000;
  const inWindow = entries.filter((e) => Date.parse(e.ts) >= since);
  const used = sumMeasured(inWindow.map((e) => metricOf(e, limit.metric)));
  if (used.value >= limit.max) return { limit, used, state: 'exhausted', remaining: 0 };
  if (!used.complete) return { limit, used, state: 'unknown', remaining: null };
  return { limit, used, state: 'ok', remaining: limit.max - used.value };
}

/**
 * Is it safe and within budget to run this connection now?
 * Paid or possibly-paid accounts are blocked unless the user allowed paid usage.
 * @param {Connection} connection
 * @param {LedgerEntry[]} ledger all entries (filtered here)
 * @param {number} now ms
 * @param {{ cooldownMinutes?: number }} [opts]
 * @returns {BudgetStatus}
 */
export function evaluateBudget(connection, ledger, now, opts = {}) {
  const entries = ledger.filter((e) => e.connectionId === connection.id);
  /** @type {string[]} */
  const reasons = [];
  let state = /** @type {BudgetStatus['state']} */ ('ok');
  /** @type {string | null} */
  let blockedUntil = null;

  if ((connection.billing === 'api-key' || connection.billing === 'unknown') && !connection.allowPaid) {
    state = 'blocked';
    reasons.push(
      connection.billing === 'api-key'
        ? 'pay-as-you-go account and paid usage is off'
        : 'billing unknown, so it could cost money, and paid usage is off',
    );
  }

  const lastQuota = [...entries].reverse().find((e) => e.outcome === 'quota');
  if (lastQuota) {
    const cooldown = (opts.cooldownMinutes ?? QUOTA_COOLDOWN_MINUTES) * 60_000;
    const until = lastQuota.resetsAt ? Date.parse(lastQuota.resetsAt) : Date.parse(lastQuota.ts) + cooldown;
    if (Number.isFinite(until) && until > now) {
      state = 'blocked';
      blockedUntil = new Date(until).toISOString();
      reasons.push(
        lastQuota.resetsAt
          ? `agent reported its usage limit; resets ${blockedUntil}`
          : `agent reported its usage limit; waiting ${opts.cooldownMinutes ?? QUOTA_COOLDOWN_MINUTES} min before retrying`,
      );
    }
  }

  const limits = connection.limits.map((l) => evaluateLimit(l, entries, now));
  for (const ls of limits) {
    if (ls.state === 'exhausted') {
      state = 'blocked';
      reasons.push(`${ls.limit.metric} limit reached (${ls.used.value} of ${ls.limit.max} in ${ls.limit.windowHours}h)`);
    } else if (ls.state === 'unknown' && state === 'ok') {
      state = 'unknown';
      reasons.push(`${ls.limit.metric} used in the last ${ls.limit.windowHours}h is not fully known (${ls.used.unknownCount} runs did not report it)`);
    }
  }
  return { state, reasons, limits, blockedUntil };
}

/**
 * Fraction of the tightest known limit still free (1 = untouched). null if nothing is known.
 * @param {BudgetStatus} status
 */
export function headroom(status) {
  let best = /** @type {number | null} */ (null);
  for (const ls of status.limits) {
    if (ls.remaining === null) continue;
    const fraction = ls.limit.max > 0 ? ls.remaining / ls.limit.max : 0;
    best = best === null ? fraction : Math.min(best, fraction);
  }
  return best;
}

/**
 * Parse "runs:20/24h", "tokens:200000/5h", "cost:2/720h".
 * @param {string} spec
 * @returns {Limit}
 */
export function parseLimit(spec) {
  const m = /^(runs|tokens|cost|costUsd):(\d+(?:\.\d+)?)\/(\d+)(h|d|w)$/i.exec(spec.trim());
  if (!m) throw new Error(`Bad limit "${spec}". Use metric:max/window, e.g. runs:20/24h, tokens:200000/5h, cost:2/30d`);
  const metric = m[1].toLowerCase() === 'runs' ? 'runs' : m[1].toLowerCase() === 'tokens' ? 'tokens' : 'costUsd';
  const n = Number(m[3]);
  const unit = m[4].toLowerCase();
  const windowHours = unit === 'h' ? n : unit === 'd' ? n * 24 : n * 168;
  return { metric, max: Number(m[2]), windowHours };
}

/** @param {Limit} l */
export function formatLimit(l) {
  const metric = l.metric === 'costUsd' ? 'cost' : l.metric;
  const win = l.windowHours % 168 === 0 ? `${l.windowHours / 168}w` : l.windowHours % 24 === 0 ? `${l.windowHours / 24}d` : `${l.windowHours}h`;
  return `${metric}:${l.max}/${win}`;
}
