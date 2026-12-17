// @ts-check
import { unknown, sumMeasured, formatTotal } from './measure.js';

/** @typedef {import('./measure.js').Measured} Measured */
/** @typedef {import('./measure.js').Total} Total */

/**
 * @typedef {'free'|'subscription'|'api-key'|'unknown'} Billing
 *   free          no payment method involved (free plan / free tier)
 *   subscription  flat plan the user already pays for; extra usage beyond it may bill
 *   api-key       pay-as-you-go: every token costs money
 *   unknown       switchboard cannot tell, so it treats it as possibly paid
 */

/**
 * Usage for one agent step. Fields the agent did not report stay unknown.
 * @typedef {object} Usage
 * @property {Measured} inputTokens
 * @property {Measured} outputTokens
 * @property {Measured} cachedInputTokens
 * @property {Measured} costUsd   list-price cost as the agent reports or estimates it
 * @property {Measured} billedUsd money actually charged for this step, when knowable
 * @property {Measured} durationMs
 * @property {string[]} notes     plain-language caveats shown next to the numbers
 */

export const USAGE_FIELDS = /** @type {const} */ ([
  'inputTokens',
  'outputTokens',
  'cachedInputTokens',
  'costUsd',
  'billedUsd',
  'durationMs',
]);

/** @typedef {typeof USAGE_FIELDS[number]} UsageField */

/**
 * @param {string} reason
 * @returns {Usage}
 */
export function emptyUsage(reason = 'not reported') {
  return {
    inputTokens: unknown(reason),
    outputTokens: unknown(reason),
    cachedInputTokens: unknown(reason),
    costUsd: unknown(reason),
    billedUsd: unknown(reason),
    durationMs: unknown(reason),
    notes: [],
  };
}

/**
 * Fill in any missing field with an explicit unknown.
 * @param {Partial<Usage>} partial
 * @param {string} reason
 * @returns {Usage}
 */
export function makeUsage(partial, reason = 'not reported') {
  const base = emptyUsage(reason);
  return { ...base, ...partial, notes: [...(partial.notes ?? [])] };
}

/**
 * @param {Usage[]} usages
 * @returns {Record<UsageField, Total>}
 */
export function totalUsage(usages) {
  /** @type {Partial<Record<UsageField, Total>>} */
  const out = {};
  for (const field of USAGE_FIELDS) out[field] = sumMeasured(usages.map((u) => u[field]));
  return /** @type {Record<UsageField, Total>} */ (out);
}

/**
 * Why `billedUsd` is unknown for a step on a flat plan. It is a known state, not a
 * missing report: the plan covers the usage, and only the provider sees any extra bill.
 */
export const COVERED_BY_PLAN = 'covered by your plan; any extra usage beyond it is billed by the provider and switchboard cannot see that bill';

/** @param {Measured} m */
export function coveredByPlan(m) {
  return !m.known && m.reason === COVERED_BY_PLAN;
}

/**
 * Billed money across usages, with plan-covered steps counted apart instead of
 * as unknown values.
 * @param {Usage[]} usages
 * @returns {{ total: Total, plan: number }}
 */
export function billedSummary(usages) {
  const billed = usages.map((u) => u.billedUsd);
  return { total: sumMeasured(billed.filter((m) => !coveredByPlan(m))), plan: billed.filter(coveredByPlan).length };
}

/**
 * "plan" when a flat plan covered everything, "$0.12 + plan" when some of it was
 * billed separately, otherwise the plain total.
 * @param {{ total: Total, plan: number }} s
 */
export function formatBilled(s) {
  if (!s.plan) return formatTotal(s.total, 'usd');
  if (s.total.knownCount === 0 && s.total.unknownCount === 0) return 'plan';
  return `${formatTotal(s.total, 'usd')} + plan`;
}

/**
 * Tokens used by a step (input + output), unknown if either side is unknown.
 * @param {Usage} u
 * @returns {Measured}
 */
export function tokensOf(u) {
  if (!u.inputTokens.known) return u.inputTokens;
  if (!u.outputTokens.known) return u.outputTokens;
  const source = u.inputTokens.source === 'estimated' || u.outputTokens.source === 'estimated' ? 'estimated' : 'reported';
  return { known: true, value: u.inputTokens.value + u.outputTokens.value, source };
}

/** Human label for a billing mode. */
/** @param {Billing} billing */
export function billingLabel(billing) {
  switch (billing) {
    case 'free':
      return 'free plan';
    case 'subscription':
      return 'subscription';
    case 'api-key':
      return 'pay-as-you-go';
    default:
      return 'billing unknown';
  }
}
