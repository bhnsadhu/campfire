// @ts-check
import { headroom } from './budget.js';
import { billingLabel } from './usage.js';

/** @typedef {import('./budget.js').Connection} Connection */
/** @typedef {import('./budget.js').BudgetStatus} BudgetStatus */
/** @typedef {import('./adapter.js').Availability} Availability */

/**
 * @typedef {object} Candidate
 * @property {string} id
 * @property {boolean} eligible
 * @property {number} score
 * @property {string[]} reasons
 */

/**
 * @typedef {object} Route
 * @property {Connection | null} connection
 * @property {Candidate[]} candidates
 * @property {string} summary   one line a person can read
 */

const COST_RANK = { free: 0, subscription: 1, 'api-key': 2, unknown: 3 };
const TIER_SCORE = { free: 30, subscription: 20, 'api-key': 10, unknown: 0 };

/**
 * @param {Connection} c
 * @param {string} role
 */
export function takesRole(c, role) {
  return !c.roles || c.roles.length === 0 || c.roles.includes('*') || c.roles.includes(role);
}

/**
 * Can this connection take this step right now, and why not?
 * @param {Connection} c
 * @param {Availability} a
 * @param {BudgetStatus} b
 * @param {string} role
 * @returns {{ eligible: boolean, reasons: string[] }}
 */
export function eligibility(c, a, b, role) {
  /** @type {string[]} */
  const reasons = [];
  if (!c.enabled) reasons.push('disabled');
  if (!takesRole(c, role)) reasons.push(`not set up for the ${role} role`);
  if (a.installed === false) reasons.push('CLI not installed');
  if (a.signedIn === 'no') reasons.push('CLI is signed out');
  for (const p of a.problems) reasons.push(p);

  const detected = a.detectedBilling;
  if (detected !== 'unknown' && COST_RANK[detected] > COST_RANK[c.billing] && !c.allowPaid) {
    reasons.push(
      `CLI would bill ${billingLabel(detected)} but this connection is set to ${billingLabel(c.billing)}; switchboard never switches to paid usage silently`,
    );
  }
  if (detected === 'unknown' && (c.billing === 'free' || c.billing === 'subscription') && !c.billingConfirmed && c.provider !== 'mock') {
    reasons.push("can't verify billing from the CLI; check it yourself, then run `switchboard connect <id> --confirm-billing`");
  }
  if (b.state === 'blocked') for (const r of b.reasons) reasons.push(r);
  return { eligible: reasons.length === 0, reasons };
}

/**
 * @typedef {object} PastStep a step already routed in this run
 * @property {string} connectionId
 * @property {string} role
 * @property {boolean} edited  it could change files
 */

/** A review by the agent that made the change is the last resort within a billing tier. */
const OWN_WORK_PENALTY = 6;
/** Each earlier step an agent took in this run, so equal agents share the work. */
const SPREAD_PENALTY = 1;

/**
 * Pick the connection for a step. Prefers free over subscription over paid,
 * then the most known headroom, then a second opinion and an even share of the
 * run, then the user's own ordering. Billing tier always wins: switchboard never
 * picks a costlier plan just to get a different reviewer.
 * @param {object} input
 * @param {{ agent: string, role: string, fallback: 'none'|'free' }} input.step
 * @param {Connection[]} input.connections in user preference order
 * @param {Record<string, Availability>} input.availability
 * @param {Record<string, BudgetStatus>} input.budgets
 * @param {Set<string>} [input.exclude] connection ids already tried
 * @param {PastStep[]} [input.history] earlier steps of this run, in order
 * @returns {Route}
 */
export function routeStep({ step, connections, availability, budgets, exclude = new Set(), history = [] }) {
  /** @type {Candidate[]} */
  const candidates = [];
  const pinned = step.agent !== 'auto' ? connections.find((c) => c.id === step.agent) : undefined;
  const builder = step.role === 'review' ? [...history].reverse().find((h) => h.edited)?.connectionId : undefined;

  if (step.agent !== 'auto' && !pinned) {
    return { connection: null, candidates, summary: `no connection named "${step.agent}"` };
  }

  const pool = pinned && step.fallback === 'none' ? [pinned] : connections;
  pool.forEach((c, index) => {
    if (exclude.has(c.id)) {
      candidates.push({ id: c.id, eligible: false, score: 0, reasons: ['already tried this step'] });
      return;
    }
    const a = availability[c.id];
    const b = budgets[c.id];
    if (!a || !b) {
      candidates.push({ id: c.id, eligible: false, score: 0, reasons: ['not checked'] });
      return;
    }
    const { eligible, reasons } = eligibility(c, a, b, step.role);
    // A fallback never reaches for money: not when a pinned agent is out, and
    // not when an auto step moves on after a quota error.
    const isFallback = (pinned && c.id !== pinned.id) || exclude.size > 0;
    if (eligible && isFallback && (c.billing === 'api-key' || c.billing === 'unknown')) {
      candidates.push({ id: c.id, eligible: false, score: 0, reasons: ['fallback only uses free or subscription accounts'] });
      return;
    }
    const h = headroom(b);
    const pinBonus = pinned && c.id === pinned.id ? 1000 : 0;
    const ownWork = builder !== undefined && c.id === builder;
    const used = history.filter((x) => x.connectionId === c.id).length;
    const score = pinBonus + TIER_SCORE[c.billing] + (h === null ? 0.5 : h) * 5 - (ownWork ? OWN_WORK_PENALTY : 0) - used * SPREAD_PENALTY - index * 0.01;
    const why = [...reasons];
    if (eligible) {
      why.push(billingLabel(c.billing));
      why.push(h === null ? 'headroom unknown' : `${Math.round(h * 100)}% of tightest limit left`);
      if (ownWork) why.push('reviewing its own change');
      else if (builder !== undefined) why.push(`second opinion on ${builder}'s change`);
    }
    candidates.push({ id: c.id, eligible, score: eligible ? score : 0, reasons: why });
  });

  const best = candidates.filter((c) => c.eligible).sort((x, y) => y.score - x.score)[0];
  if (!best) {
    const why = candidates.map((c) => `${c.id}: ${c.reasons.join('; ')}`).join(' | ');
    return { connection: null, candidates, summary: why ? `no agent can take this step (${why})` : 'no agents connected' };
  }
  const connection = /** @type {Connection} */ (connections.find((c) => c.id === best.id));
  let summary = `${connection.id} (${best.reasons.join(', ')})`;
  if (pinned && connection.id !== pinned.id) {
    const pinnedWhy = candidates.find((c) => c.id === pinned.id)?.reasons.join('; ') ?? 'unavailable';
    summary = `${connection.id} instead of ${pinned.id}, because ${pinned.id} ${pinnedWhy}`;
  }
  return { connection, candidates, summary };
}
