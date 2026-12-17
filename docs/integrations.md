# Agent integrations

What switchboard knows about each agent service, how it was checked, and what is still unverified. Checked on 2026-12-17. The same facts live in [`src/core/catalog.js`](../src/core/catalog.js), which `switchboard suggest` reads.

Switchboard only uses each vendor's official CLI, the way the vendor documents for scripted use. It never signs in for you, never creates accounts, and never reads or stores tokens. You sign in with the agent's own CLI; switchboard asks that CLI whether you're signed in and how you're billed.

**How sure we are**

- **Tested locally**: run against the real CLI on a developer machine (version noted), plus tests against a recorded fake.
- **Source-checked**: flags and output read from the vendor's open-source code; tested against a fake built from that source, not the real binary.
- **Docs only**: built from official docs; fields the docs don't specify are read defensively and reported as unknown when absent.

## Claude Code (Anthropic): tested locally

| | |
| --- | --- |
| Run | `claude -p --output-format json`, in the project folder, with the prompt on stdin (with no prompt argument, `-p` reads stdin; the CLI says so when stdin is empty) |
| Edits | build/fix steps: `--permission-mode acceptEdits`; other steps: `--permission-mode default --allowedTools Read,Grep,Glob --disallowedTools Edit,Write,NotebookEdit` |
| Signed in? Billing? | `claude auth status` (JSON): `loggedIn`, `authMethod`, `subscriptionType`. Switchboard keeps those three and drops the rest, including email and organization. |
| Usage | Tokens per model (`modelUsage`) and `total_cost_usd`, which is a client-side estimate at list price. On a subscription, switchboard shows it as an estimate and the billed amount as your plan, not as money spent. |
| Free tier | None listed. Plans: Pro, Max, Ultra, Team, Enterprise, or Console API keys. |
| Paid-route guard | In `-p` mode Claude Code uses `ANTHROPIC_API_KEY` whenever it's set. Switchboard removes it (and `ANTHROPIC_AUTH_TOKEN`, `CLAUDE_CODE_USE_BEDROCK`, `CLAUDE_CODE_USE_VERTEX`, `CLAUDE_CODE_USE_FOUNDRY`) unless the connection is pay-as-you-go with paid use allowed. |
| Caps | `--max-budget-usd` is passed when you set a per-step budget. It is measured at list price, so on a plan it caps usage, not money. A step re-sends Claude Code's whole setup (your CLAUDE.md, hooks, skills, MCP tools) on every turn, so even a small step can use tens of thousands of tokens. |
| Policy | Anthropic's terms say developers must not collect, store or intermediate Claude.ai credentials. Switchboard runs your own unmodified `claude` binary, signed in by you, and never touches its credentials. |
| Errors | A usage limit or sign-in problem is read from the CLI's error text, never from the model's answer. Running out of turns (`error_max_turns`) is a plain failure. |
| Tested with | Claude Code 2.1.185 on a Pro plan, 2026-12-17: `connect`, `doctor`, and a live plan → build → review relay with Codex (plan and review steps). Detected billing: subscription. A small plan step used about 47,000 input tokens. The test suite itself never calls a model. |

Sources: [headless](https://code.claude.com/docs/en/headless), [CLI reference](https://code.claude.com/docs/en/cli-reference), [authentication](https://code.claude.com/docs/en/authentication), [costs](https://code.claude.com/docs/en/costs), [legal and compliance](https://code.claude.com/docs/en/legal-and-compliance).

## Codex CLI (OpenAI): tested locally

| | |
| --- | --- |
| Run | `codex exec --json --sandbox <read-only or workspace-write> --cd <project> -`, with the prompt on stdin (`-p` is a profile flag in Codex, not a prompt) |
| Edits | build/fix steps: `workspace-write`; other steps: `read-only` |
| Signed in? Billing? | `codex login status` prints to stderr: "Logged in using ChatGPT", "API key configured …", or "Not logged in" |
| Usage | `turn.completed` events: `input_tokens` (includes cached), `cached_input_tokens`, `output_tokens` (includes reasoning). No cost field, so cost is unknown. |
| Free tier | Codex's pricing page lists a Free plan for "quick coding tasks", with no published allowance. |
| Paid-route guard | `OPENAI_API_KEY` and `CODEX_API_KEY` are removed unless paid use is allowed. |
| Note | Codex refuses to run outside a git repository or trusted folder; switchboard turns that error into a hint. Codex follows your own `~/.codex/AGENTS.md`, so if that file tells it to commit, it commits; switchboard's handoff diff covers commits made during the step. |
| Tested with | Codex CLI 0.178.0 signed in with ChatGPT, 2026-12-17: `connect`, `doctor`, a live relay build step (edited files, ran tests, committed), and a read-only `exec --json` call. Events seen: `thread.started`, `turn.started`, `item.completed` (`agent_message` with `text`), `turn.completed` with `input_tokens`, `cached_input_tokens`, `cache_write_input_tokens`, `output_tokens`, `reasoning_output_tokens`. |

Sources: [non-interactive mode](https://learn.chatgpt.com/docs/non-interactive-mode), [auth](https://learn.chatgpt.com/codex/auth), [pricing](https://learn.chatgpt.com/codex/pricing), [exec CLI source](https://github.com/openai/codex/blob/main/codex-rs/exec/src/cli.rs), [login source](https://github.com/openai/codex/blob/main/codex-rs/cli/src/login.rs).

## Gemini CLI (Google): docs only

| | |
| --- | --- |
| Run | `gemini -p "<prompt>" --output-format json`; exit codes 0 ok, 1 error, 42 bad input, 53 turn limit |
| Edits | build/fix steps add `--approval-mode auto_edit` (**unverified**) |
| Signed in? Billing? | No status command is documented. Switchboard asks you to confirm billing with `--confirm-billing`. |
| Usage | `stats` holds per-model token counts; exact field names are not documented, so switchboard reads them defensively. |
| Free tier | Changed: "Unpaid tier and Google One users: Gemini CLI was replaced by Antigravity CLI on June 18th, 2026." A Gemini API key free tier lists 250 requests/day (Flash only). |
| Paid-route guard | `GEMINI_API_KEY`, `GOOGLE_API_KEY`, `GOOGLE_GENAI_USE_VERTEXAI`, `GOOGLE_APPLICATION_CREDENTIALS` are removed unless paid use is allowed. |

Sources: [headless](https://geminicli.com/docs/cli/headless), [authentication](https://geminicli.com/docs/get-started/authentication/), [quota and pricing](https://geminicli.com/docs/resources/quota-and-pricing/).

**Not yet verified:** stats field names, `--approval-mode` values, whether a read-only mode exists for scripted runs.

## Cursor CLI, now Grok Build (SpaceX AI): docs only

cursor.com's docs now redirect to docs.grok.com, where the CLI is called Grok Build and the binary is `grok`. Switchboard tries `grok` first and falls back to the older `cursor-agent`.

| | |
| --- | --- |
| Run | `grok --no-auto-update -p "<prompt>" --output-format json --cwd <project>`; edit steps add `--always-approve` |
| Signed in? Billing? | No status command is documented. Switchboard asks you to confirm billing. |
| Usage | One JSON object whose fields aren't documented. Usage is unknown unless token fields are present. |
| Free tier | The Free plan lists "Limited Grok Build agent requests", no number. |
| Paid-route guard | `XAI_API_KEY` and `CURSOR_API_KEY` are removed unless paid use is allowed. |

Sources: [overview](https://docs.grok.com/build/overview), [headless scripting](https://docs.grok.com/build/cli/headless-scripting), [pricing](https://grok.com/pricing).

**Not yet verified:** JSON output fields, a read-only mode, and the legacy `cursor-agent` flags.

## Plugins

The repo root is a plugin for both agents: `.claude-plugin/plugin.json` for Claude Code, `.codex-plugin/plugin.json` for Codex, and one `.claude-plugin/marketplace.json` that both read (Codex looks there after `.agents/plugins/marketplace.json`, per its source). Each plugin bundles `skills/` and the MCP server.

- **Claude Code:** checked with `claude plugin validate .`, then installed into a throwaway config folder. Both skills loaded, and `claude mcp list` showed the server as connected. No model call.
- **Codex:** manifest fields and marketplace lookup come from the openai/codex source. Installed live with Codex CLI 0.178.0 into a throwaway `CODEX_HOME` (2026-12-17): `codex plugin marketplace add bhnsadhu/switchboard` and `codex plugin add switchboard@switchboard` worked, the plugin showed as installed and enabled, both skills were cached, and `codex mcp list` showed the server. Codex's plugin manifest can't point a server at the plugin's own files, so the server starts with `npx -y github:bhnsadhu/switchboard mcp`; that command answered an MCP handshake and listed all six tools (2.7 s on first start, about 1 s after).

## Where each agent reads skills

`switchboard sync --write` copies shared skills (`.switchboard/skills/<name>/SKILL.md`) into the folders agents read on their own, so a skill works even when you open the agent directly. Each copy carries a `switchboard:managed` comment; switchboard never overwrites or deletes a skill folder without it.

| Agent | Project folder | Source |
| --- | --- | --- |
| Claude Code | `.claude/skills/<name>/SKILL.md` (also read from parent folders up to the repository root) | [skills](https://code.claude.com/docs/en/skills) |
| Codex | `.agents/skills/<name>/SKILL.md`, from the working folder up to the repository root | [build skills](https://learn.chatgpt.com/docs/build-skills) |
| Gemini CLI | `.gemini/skills/` or the `.agents/skills/` alias (the alias wins) | [skills](https://geminicli.com/docs/cli/skills) |

Names follow the [Agent Skills spec](https://agentskills.io/specification): lowercase letters, numbers and single hyphens, up to 64 characters, matching the folder name. Descriptions are 1 to 1024 characters; skills without one are skipped.

## Planned

- **Antigravity CLI** (Google): named by Gemini CLI's docs as the replacement for its unpaid tier. Not investigated yet.

## Adding an agent

An adapter is one file in `src/adapters/` with two functions: `check(connection)` (installed? signed in? how is it billed? using only local CLI commands, no model calls) and `run(request)` (start the CLI, return text, usage and errors). Add a fake CLI in `test/fixtures/bin/` that prints what the real one prints, and tests in `test/adapters.test.js`. Record what you verified, and where, in `src/core/catalog.js` and here.
