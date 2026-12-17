// @ts-check
/**
 * What switchboard knows about each agent service, with sources and the date it
 * was checked. Facts change; anything not confirmed in official docs says so.
 * Switchboard never creates accounts: it only tells you where to sign up.
 */

/**
 * @typedef {object} ProviderFacts
 * @property {string} id
 * @property {string} name
 * @property {string} vendor
 * @property {string[]} binaries        tried in order
 * @property {string} install           how to install (official command or docs link)
 * @property {string} signIn            how to sign in with the vendor's own CLI
 * @property {{ status: 'yes'|'limited'|'no'|'changed'|'unknown', note: string }} freeTier
 * @property {string} usageReporting    what the CLI's machine output includes
 * @property {string} billingCheck      how switchboard tells free/subscription from pay-as-you-go
 * @property {'tested-locally'|'source-checked'|'docs-only'|'planned'} adapter
 * @property {string[]} sources
 * @property {string} verifiedOn
 */

/** @type {ProviderFacts[]} */
export const PROVIDERS = [
  {
    id: 'claude-code',
    name: 'Claude Code',
    vendor: 'Anthropic',
    binaries: ['claude'],
    install: 'https://code.claude.com/docs/en/setup',
    signIn: 'claude auth login  (or run `claude` and use /login)',
    freeTier: {
      status: 'no',
      note: 'Docs list Pro, Max, Ultra, Team and Enterprise plans, Console API keys and cloud providers. No free plan is listed for Claude Code.',
    },
    usageReporting: '`claude -p --output-format json` reports tokens and total_cost_usd, a client-side estimate at list price (not your bill).',
    billingCheck: '`claude auth status` prints authMethod (claude.ai, api_key, ...) and subscriptionType. Switchboard keeps only those fields.',
    adapter: 'tested-locally',
    sources: [
      'https://code.claude.com/docs/en/headless',
      'https://code.claude.com/docs/en/cli-reference',
      'https://code.claude.com/docs/en/authentication',
      'https://code.claude.com/docs/en/costs',
      'https://code.claude.com/docs/en/legal-and-compliance',
    ],
    verifiedOn: '2026-12-17',
  },
  {
    id: 'codex',
    name: 'Codex CLI',
    vendor: 'OpenAI',
    binaries: ['codex'],
    install: 'curl -fsSL https://chatgpt.com/codex/install.sh | sh',
    signIn: 'codex login  (Sign in with ChatGPT)',
    freeTier: {
      status: 'limited',
      note: 'The Codex pricing page lists a Free plan ($0) for "quick coding tasks", with no published allowance.',
    },
    usageReporting: '`codex exec --json` emits turn.completed events with input, cached and output token counts. No cost field.',
    billingCheck: '`codex login status` says "Logged in using ChatGPT" or "API key configured". OPENAI_API_KEY and CODEX_API_KEY are removed from its environment unless paid usage is on.',
    adapter: 'tested-locally',
    sources: [
      'https://learn.chatgpt.com/docs/non-interactive-mode',
      'https://learn.chatgpt.com/codex/auth',
      'https://learn.chatgpt.com/codex/pricing',
      'https://github.com/openai/codex/blob/main/codex-rs/exec/src/cli.rs',
      'https://github.com/openai/codex/blob/main/codex-rs/cli/src/login.rs',
    ],
    verifiedOn: '2026-12-17',
  },
  {
    id: 'gemini',
    name: 'Gemini CLI',
    vendor: 'Google',
    binaries: ['gemini'],
    install: 'npm install -g @google/gemini-cli',
    signIn: 'gemini  (Sign in with Google), or set GEMINI_API_KEY',
    freeTier: {
      status: 'changed',
      note: 'Docs: "Unpaid tier and Google One users: Gemini CLI was replaced by Antigravity CLI on June 18th, 2026." A Gemini API key free tier is listed at 250 requests/day (Flash only).',
    },
    usageReporting: '`gemini -p --output-format json` returns response and stats (token usage per model). Exact field names are not documented; switchboard reads them defensively.',
    billingCheck: 'No status command is documented: switchboard asks you to confirm billing and removes API-key variables unless paid usage is on.',
    adapter: 'docs-only',
    sources: [
      'https://geminicli.com/docs/cli/headless',
      'https://geminicli.com/docs/get-started/authentication/',
      'https://geminicli.com/docs/resources/quota-and-pricing/',
    ],
    verifiedOn: '2026-12-17',
  },
  {
    id: 'cursor',
    name: 'Cursor CLI (now Grok Build)',
    vendor: 'SpaceX AI (formerly Anysphere)',
    binaries: ['grok', 'cursor-agent'],
    install: 'curl -fsSL https://x.ai/cli/unified/install.sh | bash',
    signIn: 'grok login  (or grok login --device-auth)',
    freeTier: {
      status: 'limited',
      note: 'cursor.com docs now redirect to docs.grok.com. The Free plan lists "Limited Grok Build agent requests" with no published number.',
    },
    usageReporting: '`grok -p --output-format json` returns one JSON object; its fields are not documented. Switchboard reports usage as unknown unless the output contains token fields.',
    billingCheck: 'No status command is documented: switchboard asks you to confirm billing and removes XAI_API_KEY / CURSOR_API_KEY unless paid usage is on.',
    adapter: 'docs-only',
    sources: ['https://docs.grok.com/build/overview', 'https://docs.grok.com/build/cli/headless-scripting', 'https://grok.com/pricing'],
    verifiedOn: '2026-12-17',
  },
  {
    id: 'antigravity',
    name: 'Antigravity CLI',
    vendor: 'Google',
    binaries: [],
    install: 'not checked yet',
    signIn: 'not checked yet',
    freeTier: { status: 'unknown', note: 'Named by Gemini CLI docs as the replacement for its unpaid tier. Not investigated yet.' },
    usageReporting: 'unknown',
    billingCheck: 'unknown',
    adapter: 'planned',
    sources: ['https://geminicli.com/docs/cli/headless'],
    verifiedOn: '2026-12-17',
  },
];

/**
 * Providers you haven't connected, free ones first. Switchboard never signs you up.
 * @param {{ provider: string }[]} connections
 */
export function suggest(connections) {
  const have = new Set(connections.map((c) => c.provider));
  const order = { yes: 0, limited: 1, changed: 2, unknown: 3, no: 4 };
  return PROVIDERS.filter((p) => !have.has(p.id)).sort((a, b) => order[a.freeTier.status] - order[b.freeTier.status]);
}

/** @param {string} id */
export function providerFacts(id) {
  return PROVIDERS.find((p) => p.id === id) ?? null;
}
