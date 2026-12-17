// @ts-check
/**
 * The contract every agent adapter implements. Adapters for real CLIs live in
 * src/adapters (Node only); the mock adapter lives in src/core (browser-safe).
 */

/** @typedef {import('./usage.js').Usage} Usage */
/** @typedef {import('./usage.js').Billing} Billing */
/** @typedef {import('./budget.js').Connection} Connection */

/**
 * What switchboard could learn about a connection without spending anything.
 * @typedef {object} Availability
 * @property {boolean | null} installed     null = not checked
 * @property {string | null} version
 * @property {'yes'|'no'|'unknown'} signedIn
 * @property {Billing} detectedBilling      what the CLI says it bills to; 'unknown' if it can't say
 * @property {string | null} plan           plan name if the CLI reports one
 * @property {string[]} notes
 * @property {string[]} problems            anything that stops a run
 */

/**
 * @typedef {object} RunRequest
 * @property {string} prompt
 * @property {string} cwd
 * @property {'read-only'|'edit'} permissions
 * @property {Connection} connection
 * @property {string} [model]
 * @property {number} [maxTurns]
 * @property {number} [maxBudgetUsd]
 * @property {number} [timeoutMs]
 * @property {AbortSignal} [signal]
 * @property {(chunk: string) => void} [onOutput]
 */

/**
 * @typedef {'quota'|'auth'|'not-installed'|'timeout'|'cancelled'|'blocked'|'failed'} ErrorKind
 * @typedef {{ kind: ErrorKind, message: string, resetsAt?: string }} AgentError
 */

/**
 * @typedef {object} AgentResult
 * @property {boolean} ok
 * @property {string} text
 * @property {Usage} usage
 * @property {AgentError | null} error
 * @property {string | null} sessionId
 * @property {string[]} warnings
 */

/**
 * @typedef {object} Adapter
 * @property {string} id
 * @property {string} name
 * @property {(connection: Connection) => Promise<Availability>} check
 * @property {(req: RunRequest) => Promise<AgentResult>} run
 */

/**
 * @param {Partial<Availability>} partial
 * @returns {Availability}
 */
export function availability(partial) {
  return {
    installed: null,
    version: null,
    signedIn: 'unknown',
    detectedBilling: 'unknown',
    plan: null,
    notes: [],
    problems: [],
    ...partial,
  };
}

/** Patterns CLIs print when a plan's usage limit is hit. */
export const QUOTA_PATTERN =
  /(usage limit|rate limit|rate_limit|quota|too many requests|\b429\b|out of (?:extra )?usage|credits? (?:exhausted|depleted|used up)|resource_exhausted|(?:5-hour|weekly|daily|monthly|session|plan) limit)/i;

/**
 * @param {string} text
 * @returns {string | undefined} ISO time if the message names a reset time we can parse
 */
export function parseResetsAt(text) {
  const epoch = /resets?(?:_at|At)?["':\s]+(\d{10})\b/i.exec(text);
  if (epoch) return new Date(Number(epoch[1]) * 1000).toISOString();
  // Only a time with a zone: one without would be read in this machine's zone and could be hours off.
  const iso = /resets?\s+(?:at\s+)?(\d{4}-\d{2}-\d{2}T[\d:.]+(?:Z|[+-]\d{2}:?\d{2}))/i.exec(text);
  if (iso && Number.isFinite(Date.parse(iso[1]))) return new Date(iso[1]).toISOString();
  return undefined;
}
