# switchboard inside your agents (MCP)

`switchboard mcp` serves switchboard's tools to any MCP client, so Claude Code, Codex and others can use them mid-session without leaving the chat.

| Tool | What it does | Spends usage? |
| --- | --- | --- |
| `switchboard_status` | Which agents are connected and ready | No |
| `switchboard_memory` | Read the project's shared notes (filter by tag or text) | No |
| `switchboard_remember` | Add a note every agent will see. Credentials are refused. | No |
| `switchboard_skills` | List shared skills or read one | No |
| `switchboard_usage` | Usage and limits per agent | No |
| `switchboard_ask` | Ask another connected agent for a review, plan or answer. Read-only: it can't change files. | Yes, on that agent's own plan |

## Set up

### As a plugin (easiest)

The repo is a plugin for both agents. It brings the MCP server and two skills: `switchboard`, which teaches the agent the tools and the rules above, and `second-opinion`, which asks the other agent to review your plan or diff.

**Claude Code**

```sh
claude plugin marketplace add bhnsadhu/switchboard
claude plugin install switchboard@switchboard
```

Or inside a session: `/plugin marketplace add bhnsadhu/switchboard`, then `/plugin install switchboard@switchboard`. The plugin runs its own copy of switchboard, so Node 22 or later is all it needs. Use the skill as `/switchboard:second-opinion`.

**Codex**

```sh
codex plugin marketplace add bhnsadhu/switchboard
codex plugin add switchboard@switchboard
```

Codex can't point a plugin's server at the plugin's own files, so the plugin starts switchboard with `npx github:bhnsadhu/switchboard mcp`. Node 22 or later is all it needs, nothing is installed globally, and the first start takes a few seconds while npx downloads it. The plugin also raises Codex's 60-second tool limit to 15 minutes for `switchboard_ask`. Use the skill as `$second-opinion`.

Start a new session after installing, so the agent loads the skills.

### By hand

Install switchboard once, so the MCP server starts quickly:

```sh
npm install -g github:bhnsadhu/switchboard
```

**Claude Code**

```sh
claude mcp add --scope user switchboard -- switchboard mcp
```

`--scope user` makes it available in every project. Claude Code tells the server which project you're in (`CLAUDE_PROJECT_DIR`).

**Codex**

```sh
codex mcp add switchboard -- switchboard mcp
```

Codex stops a tool call after 60 seconds by default, and asking another agent usually takes longer. Raise the limit in `~/.codex/config.toml`:

```toml
[mcp_servers.switchboard]
command = "switchboard"
args = ["mcp"]
tool_timeout_sec = 900
```

Every project tool also takes a `cwd` argument, for clients that start servers outside your project folder.

Then run `switchboard init` in your project if you haven't, and connect the agents you want to ask (`switchboard connect claude`, `switchboard connect codex`).

## How asking stays safe

- **Your rules still apply.** An ask is a one-step relay: the same limits, billing checks and no-paid-fallback rules as `switchboard run`. It shows up in `switchboard usage` and `switchboard report`.
- **Not yourself.** By default an ask from Claude Code goes to an agent that isn't Claude Code (and the same for Codex). Name one with `agent` to choose.
- **No loops.** Every agent switchboard starts gets `SWITCHBOARD_AGENT=1`, and running relays are listed in `~/.switchboard/active/`. While either is true, `switchboard_ask` refuses, so agents can't keep calling each other. Reading and adding memory still work.
- **Scoped memory stays scoped.** A note limited to some agents (`switchboard memory add … --agents codex`) is only shown to those agents.
- **Your client still asks you.** MCP clients ask before running a tool unless you've allowed it. Allowing `switchboard_ask` permanently means agents can spend the other agent's usage without asking each time.

## Protocol notes

Newline-delimited JSON-RPC 2.0 over stdio, with the `initialize` handshake (revisions 2024-11-05 through 2025-11-25). Clients on the 2026-07-28 revision probe `server/discover` first; switchboard answers "method not found" and they fall back to `initialize`, as that revision's spec describes. Logs go to stderr only. Replies over 40,000 characters are trimmed, with a pointer to `switchboard report`.
