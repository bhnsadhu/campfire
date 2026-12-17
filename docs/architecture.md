# How switchboard is built

Switchboard is a small program that runs on your computer. It starts the coding agents you already use (Claude Code, Codex, Gemini CLI, Grok Build) through their official command-line tools, gives each one the shared project notes it should see, passes the work from one agent to the next, and records what each step used.

## Choices, and why

| Choice | Why |
| --- | --- |
| Plain JavaScript (ES modules) with JSDoc types, checked by the editor (`jsconfig.json`, `checkJs`) | No build step. The same files run in Node and, for `src/core`, in the browser. Node refuses to strip TypeScript types inside `node_modules`, so a TypeScript source would need a build to be installable from GitHub. |
| Node 22 or newer, zero runtime dependencies | Nothing to install, nothing to audit, nothing that can break on update. Tests use `node:test`. |
| Official CLIs only | Switchboard never calls model APIs itself, never sees a password or token, and only does what each vendor documents for scripted use. |
| Files, not a database | Shared memory and skills are Markdown in `.switchboard/`, so they're reviewable in a pull request and work with any editor. |
| Local first | Nothing leaves your machine except what the agents themselves send to their vendors. There is no switchboard server or account. |

## Layout

```
src/core/       browser-safe logic: no Node imports (a test enforces this)
  measure.js    values that are known or unknown, never guessed
  usage.js      per-step usage: tokens, list-price estimate, billed amount
  budget.js     your limits per agent over rolling windows, quota cooldowns
  router.js     picks an agent for each step and explains the choice
  context.js    builds the scoped context packet each agent gets
  relay.js      runs steps in order and passes handoffs along
  redact.js     finds and removes things that look like credentials
  catalog.js    what's known about each provider, with sources and dates
src/adapters/   one file per agent CLI: how to call it and read its output
src/node/       files, processes, git, the dashboard server, the MCP server
src/cli.js      the `switchboard` command
test/           node:test suites; fake CLIs in test/fixtures/bin
```

## Where things live

| Place | What | Commit it? |
| --- | --- | --- |
| `<project>/.switchboard/memory/*.md` | Notes every agent gets (or only some, via `agents:`) | Yes |
| `<project>/.switchboard/skills/<name>/SKILL.md` | Shared skills | Yes |
| `<project>/.switchboard/pipelines/*.json` | Relay definitions, e.g. plan → build → review | Yes |
| `<project>/.switchboard/runs/` | Run records with full replies | No (ignored) |
| `~/.switchboard/connections.json` | Which agents you connected and your limits. No credentials. Mode 0600. | No |
| `~/.switchboard/ledger.jsonl` | Usage per step, for budgets | No |
| `~/.switchboard/active/` | Relays running right now (loop guard for MCP asks) | No |

## A relay, step by step

1. **Route.** For each step the router keeps only agents that are enabled, installed, signed in, allowed to take the role, within your limits, and billed the way you allowed. It prefers free, then subscription, then pay-as-you-go (only if you turned that on for that connection), then the most headroom. Among equal agents it shares the run out, and a review goes to a different agent than the one that made the change, so with Claude Code and Codex on plans the default relay is Claude plans, Codex builds, Claude reviews. A second opinion never moves a step to a costlier tier. The reason is saved with the step.
2. **Scope the context.** The step gets the previous step's handoff, then the memory entries visible to that agent (filtered by tags), then the skill index, within a character budget. Anything that looks like a credential is redacted. The packet's manifest records what was included and what was held back, and why.
3. **Run.** The adapter starts the agent's CLI with no shell, the prompt on stdin, a timeout, cancellation, and an environment with paid-route variables removed (for example `ANTHROPIC_API_KEY` for Claude Code, `OPENAI_API_KEY` for Codex) unless the connection is pay-as-you-go with paid use allowed. Read-only steps run in the CLI's read-only mode; build and fix steps may edit files. On macOS and Linux each agent runs in its own process group, so a timeout or cancel also stops anything it started, and a background process that keeps the output open can't hold the step past the agent's exit.
4. **Measure.** Usage is whatever the CLI reports, for every attempt: one that hit a limit or was cancelled still counts toward your budgets and the run's totals. Values it doesn't report stay unknown, and totals say "at least" when any part is unknown. List-price estimates are labelled as estimates; subscription and free use are billed to your plan, not shown as money spent.
5. **Hand off.** Each agent ends with a `## Handoff` section. After an edit step switchboard appends the real `git status` and the diff since the step started, including commits the agent made itself, so the next agent sees what actually changed, not only what the last one said it changed.
6. **Out of usage.** If an agent reports a usage limit, it's paused until its reset time (or an hour) and an automatic step passes to the next eligible free or subscription agent, visibly. A fallback never moves to a pay-as-you-go account, even one you allowed for normal routing. A step pinned to one agent stops instead.
7. **Context limit.** When the packet would be too large, memory and skills are held back first. A handoff that alone is too big is trimmed from the end, with a note saying how much was cut.

## Two other ways in

- **`switchboard ui`** starts a dashboard server on `127.0.0.1` only. It checks the `Host` header, needs the session token from the link printed in the terminal (exchanged for a `SameSite=Strict`, `HttpOnly` cookie), refuses cross-site changes and sends no CORS headers. It runs one relay at a time and streams progress with server-sent events.
- **`switchboard mcp`** serves switchboard's tools to Claude Code, Codex and other MCP clients. See [mcp.md](mcp.md).

## Platforms

macOS and Linux with Node 22 or later are tested in CI. Windows is experimental and untested: there is no process-group cleanup, and an agent installed by npm as a `.cmd` launcher is run by starting Node on the script the launcher points to, since switchboard never runs agents through a shell.

## The website

switchboard.bhanusadhu.com is a static site. Its demo runs the real `src/core` relay in the browser with mock agents, so what visitors see is the same routing, context scoping and usage accounting the CLI uses. It has no backend and costs nothing to host on a free static tier. AI crawlers are blocked by name in `robots.txt` and at the host's firewall.
