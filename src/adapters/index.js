// @ts-check
import { createMockAdapter } from '../core/mock-adapter.js';
import { createClaudeCode } from './claude-code.js';
import { createCodex } from './codex.js';
import { createGemini } from './gemini.js';
import { createCursor } from './cursor.js';

/** @typedef {import('../core/adapter.js').Adapter} Adapter */

/**
 * Every adapter switchboard ships, keyed by provider id.
 * @param {import('./common.js').AdapterDeps} [deps]
 * @returns {Record<string, Adapter>}
 */
export function createAdapters(deps = {}) {
  return {
    'claude-code': createClaudeCode(deps),
    codex: createCodex(deps),
    gemini: createGemini(deps),
    cursor: createCursor(deps),
    mock: createMockAdapter(),
  };
}

export const PROVIDER_IDS = ['claude-code', 'codex', 'gemini', 'cursor', 'mock'];

/** Friendly aliases people will type. */
/** @type {Record<string, string>} */
export const ALIASES = {
  claude: 'claude-code',
  'claude-code': 'claude-code',
  codex: 'codex',
  openai: 'codex',
  gemini: 'gemini',
  google: 'gemini',
  cursor: 'cursor',
  grok: 'cursor',
  'grok-build': 'cursor',
  mock: 'mock',
};
