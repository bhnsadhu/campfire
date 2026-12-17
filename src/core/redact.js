// @ts-check
/**
 * Secret detection. Shared memory refuses anything that looks like a credential,
 * and every context packet is scrubbed again before it leaves for an agent.
 */

/** @type {{ type: string, pattern: RegExp, group?: number, keep?: (m: string[]) => boolean }[]} */
const PATTERNS = [
  { type: 'private-key', pattern: /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g },
  { type: 'anthropic-key', pattern: /\bsk-ant-[A-Za-z0-9_-]{20,}/g },
  { type: 'openai-key', pattern: /\bsk-(?!ant-)(?:proj-|svcacct-|admin-)?[A-Za-z0-9_-]{20,}/g },
  { type: 'xai-key', pattern: /\bxai-[A-Za-z0-9_-]{20,}/g },
  { type: 'google-key', pattern: /\bAIza[0-9A-Za-z_-]{35}\b/g },
  { type: 'github-token', pattern: /\b(?:gh[pousr]_[A-Za-z0-9]{36,}|github_pat_[A-Za-z0-9_]{22,})/g },
  { type: 'aws-access-key', pattern: /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g },
  { type: 'slack-token', pattern: /\bxox[abposr]-[A-Za-z0-9-]{10,}/g },
  { type: 'jwt', pattern: /\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}/g },
  {
    // KEY=value style assignments: redact the value only. The name must end in
    // the keyword or continue with _more (GITHUB_TOKEN, SECRET_KEY_BASE, apiKey),
    // so counts like `inputTokens: 12345678` or `tokens:200000/5h` don't match.
    type: 'secret-assignment',
    pattern: /\b([A-Za-z0-9_]*?(?:API_?KEY|SECRET|TOKEN|PASSWORD|PASSWD)(?:_[A-Za-z0-9]+)*)(["']?\s*[:=]\s*["']?)([^\s"'`,;)]{8,})/gi,
    group: 3,
    keep: (m) => looksSecret(m[3]),
  },
];

/**
 * A value worth hiding, not a number or a reference to where the secret lives.
 * @param {string} value
 */
function looksSecret(value) {
  if (/^[\d.,_]+$/.test(value)) return false;
  if (/^(?:process\.env\.|import\.meta\.env\.|os\.environ|env\.|\$\{?|%\w+%$|<[^>]*>?$)/i.test(value)) return false;
  return true;
}

/**
 * @typedef {{ type: string, index: number }} SecretHit
 */

/**
 * @param {string} text
 * @returns {SecretHit[]}
 */
export function findSecrets(text) {
  /** @type {SecretHit[]} */
  const hits = [];
  for (const { type, pattern, keep } of PATTERNS) {
    pattern.lastIndex = 0;
    for (const match of text.matchAll(pattern)) {
      if (keep && !keep(match)) continue;
      hits.push({ type, index: match.index ?? 0 });
    }
  }
  return hits.sort((a, b) => a.index - b.index);
}

/**
 * @param {string} text
 * @returns {{ text: string, count: number, types: string[] }}
 */
export function redact(text) {
  let out = text;
  let count = 0;
  /** @type {Set<string>} */
  const types = new Set();
  for (const { type, pattern, group, keep } of PATTERNS) {
    pattern.lastIndex = 0;
    out = out.replace(pattern, (...args) => {
      if (keep && !keep(args)) return args[0];
      count += 1;
      types.add(type);
      if (group === 3) return `${args[1]}${args[2]}[redacted:${type}]`;
      return `[redacted:${type}]`;
    });
  }
  return { text: out, count, types: [...types] };
}

export class SecretDetectedError extends Error {
  /**
   * @param {string} where
   * @param {string[]} types
   */
  constructor(where, types) {
    super(
      `${where} looks like it contains a credential (${types.join(', ')}). ` +
        'Switchboard never stores credentials in shared memory. Remove it and keep secrets in your agent\'s own login or a secrets manager.',
    );
    this.name = 'SecretDetectedError';
    this.types = types;
  }
}

/**
 * @param {string} text
 * @param {string} where description used in the error message
 */
export function assertNoSecrets(text, where) {
  const hits = findSecrets(text);
  if (hits.length > 0) throw new SecretDetectedError(where, [...new Set(hits.map((h) => h.type))]);
}
