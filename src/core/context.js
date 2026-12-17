// @ts-check
import { redact } from './redact.js';

/**
 * Shared project memory and skills, and the scoped "context packet" each agent receives.
 */

/**
 * @typedef {object} MemoryEntry
 * @property {string} id
 * @property {string} title
 * @property {string} body
 * @property {string[]} tags
 * @property {string[]} agents   connection ids or provider ids allowed to see it; empty = everyone
 * @property {string} [updatedAt]
 */

/**
 * @typedef {object} Skill
 * @property {string} name
 * @property {string} description
 * @property {string} body
 */

/**
 * @typedef {object} ContextScope
 * @property {string[]} [memoryTags] only entries with one of these tags (default: all)
 * @property {'index'|'none'|string[]} [skills] 'index' = names + descriptions, string[] = full text of those skills
 * @property {number} [maxChars] hard cap on the packet size
 * @property {boolean} [memory] false = send no memory at all
 */

/**
 * @typedef {object} Audience
 * @property {string} connectionId
 * @property {string} provider
 */

/**
 * @typedef {object} ManifestItem
 * @property {'handoff'|'memory'|'skill'|'skill-index'} kind
 * @property {string} id
 * @property {string} title
 * @property {number} chars
 * @property {boolean} included
 * @property {number} redactions
 * @property {string} [reason] why it was left out or trimmed
 */

/**
 * @typedef {object} ContextPacket
 * @property {string} text
 * @property {ManifestItem[]} manifest
 * @property {number} chars
 * @property {boolean} truncated
 * @property {number} redactions
 */

export const DEFAULT_MAX_CHARS = 24000;

/**
 * Can this audience see this entry?
 * @param {MemoryEntry} entry
 * @param {Audience} audience
 */
export function visibleTo(entry, audience) {
  if (!entry.agents || entry.agents.length === 0) return true;
  return entry.agents.includes(audience.connectionId) || entry.agents.includes(audience.provider);
}

/**
 * @param {MemoryEntry[]} entries
 * @param {ContextScope} scope
 * @param {Audience} audience
 * @returns {{ selected: MemoryEntry[], skipped: { entry: MemoryEntry, reason: string }[] }}
 */
export function selectMemory(entries, scope, audience) {
  /** @type {MemoryEntry[]} */
  const selected = [];
  /** @type {{ entry: MemoryEntry, reason: string }[]} */
  const skipped = [];
  for (const entry of entries) {
    if (scope.memory === false) {
      skipped.push({ entry, reason: 'step sends no memory' });
    } else if (!visibleTo(entry, audience)) {
      skipped.push({ entry, reason: `restricted to ${entry.agents.join(', ')}` });
    } else if (scope.memoryTags && scope.memoryTags.length > 0 && !entry.tags.some((t) => scope.memoryTags?.includes(t))) {
      skipped.push({ entry, reason: `no tag in ${scope.memoryTags.join(', ')}` });
    } else {
      selected.push(entry);
    }
  }
  return { selected, skipped };
}

/**
 * @param {object} input
 * @param {MemoryEntry[]} input.memory
 * @param {Skill[]} input.skills
 * @param {ContextScope} input.scope
 * @param {Audience} input.audience
 * @param {{ fromStep: string, agent: string, summary: string } | null} input.handoff
 * @returns {ContextPacket}
 */
export function buildContextPacket({ memory, skills, scope, audience, handoff }) {
  const maxChars = scope.maxChars ?? DEFAULT_MAX_CHARS;
  /** @type {ManifestItem[]} */
  const manifest = [];
  /** @type {string[]} */
  const parts = [];
  let used = 0;
  let truncated = false;
  let redactions = 0;

  /**
   * @param {ManifestItem['kind']} kind
   * @param {string} id
   * @param {string} title
   * @param {string} raw
   */
  const add = (kind, id, title, raw) => {
    const clean = redact(raw);
    redactions += clean.count;
    const chars = clean.text.length;
    if (used + chars > maxChars) {
      truncated = true;
      // The handoff is what the next agent most needs: keep its start rather than drop it.
      const room = maxChars - used - 120;
      if (kind === 'handoff' && room >= 500) {
        const kept = `${clean.text.slice(0, room)}\n\n[switchboard trimmed ${chars - room} characters of this handoff to fit the context limit]\n`;
        used += kept.length;
        parts.push(kept);
        manifest.push({ kind, id, title, chars: kept.length, included: true, redactions: clean.count, reason: `trimmed from ${chars} characters` });
        return;
      }
      manifest.push({ kind, id, title, chars, included: false, redactions: clean.count, reason: 'context limit' });
      return;
    }
    used += chars;
    parts.push(clean.text);
    manifest.push({ kind, id, title, chars, included: true, redactions: clean.count });
  };

  if (handoff) {
    add('handoff', handoff.fromStep, `Handoff from ${handoff.agent}`, `## Handoff from ${handoff.agent} (step ${handoff.fromStep})\n\n${handoff.summary.trim()}\n`);
  }

  const { selected, skipped } = selectMemory(memory, scope, audience);
  for (const entry of selected) {
    const tags = entry.tags.length ? ` _(tags: ${entry.tags.join(', ')})_` : '';
    add('memory', entry.id, entry.title, `### ${entry.title}${tags}\n\n${entry.body.trim()}\n`);
  }
  for (const { entry, reason } of skipped) {
    manifest.push({ kind: 'memory', id: entry.id, title: entry.title, chars: 0, included: false, redactions: 0, reason });
  }

  const skillMode = scope.skills ?? 'index';
  if (skillMode === 'index' && skills.length > 0) {
    const index = skills.map((s) => `- **${s.name}**: ${s.description}`).join('\n');
    add('skill-index', 'skills', 'Skill index', `### Skills available in this project\n\n${index}\n`);
  } else if (Array.isArray(skillMode)) {
    for (const name of skillMode) {
      const skill = skills.find((s) => s.name === name);
      if (!skill) {
        manifest.push({ kind: 'skill', id: name, title: name, chars: 0, included: false, redactions: 0, reason: 'skill not found' });
        continue;
      }
      add('skill', skill.name, skill.name, `### Skill: ${skill.name}\n\n${skill.description}\n\n${skill.body.trim()}\n`);
    }
  }

  const text = parts.join('\n');
  return { text, manifest, chars: text.length, truncated, redactions };
}
