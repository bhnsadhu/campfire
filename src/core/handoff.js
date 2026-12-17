// @ts-check
/**
 * Handoffs: what one agent leaves for the next.
 * Agents are asked to end with a "## Handoff" section; if they don't,
 * switchboard falls back to the tail of their reply and says so.
 */

/**
 * @typedef {object} Handoff
 * @property {string} fromStep
 * @property {string} role
 * @property {string} agent      connection id
 * @property {string} summary
 * @property {boolean} derived   true when the agent wrote no Handoff section
 */

export const HANDOFF_FALLBACK_CHARS = 2000;

/**
 * @param {string} text
 * @returns {{ summary: string, derived: boolean }}
 */
export function extractHandoff(text) {
  const normalized = text.replace(/\r\n/g, '\n');
  const re = /^#{1,3}\s*handoff\b[^\n]*$/gim;
  let last = -1;
  let headingEnd = -1;
  for (const m of normalized.matchAll(re)) {
    last = m.index ?? -1;
    headingEnd = last + m[0].length;
  }
  if (last >= 0) {
    const rest = normalized.slice(headingEnd);
    const next = rest.search(/^#{1,2}\s+\S/m);
    const summary = (next === -1 ? rest : rest.slice(0, next)).trim();
    if (summary) return { summary, derived: false };
  }
  const tail = normalized.trim();
  if (tail.length <= HANDOFF_FALLBACK_CHARS) return { summary: tail, derived: true };
  return { summary: `…${tail.slice(-HANDOFF_FALLBACK_CHARS)}`, derived: true };
}

/**
 * @param {{ stepId: string, role: string, connectionId: string, text: string }} input
 * @returns {Handoff}
 */
export function makeHandoff({ stepId, role, connectionId, text }) {
  const { summary, derived } = extractHandoff(text);
  return { fromStep: stepId, role, agent: connectionId, summary, derived };
}
