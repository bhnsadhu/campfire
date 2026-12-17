---
name: switchboard
description: Work with the user's other coding agents through switchboard. Read and add shared project memory, use shared skills, see which agents are ready and how much usage is left, and ask another agent (Codex, Claude Code, Gemini) for an answer, plan or review. Use when the user mentions switchboard, another agent, shared memory or notes, a second opinion, or their usage limits.
---

# switchboard

switchboard connects the user's coding agents in one project. They share memory (short notes about the project) and skills, and can ask each other for help. Everything runs on the user's own accounts. switchboard never bills pay-as-you-go unless the user turned that on for a connection.

## Tools

| Tool | Use it to | Spends usage |
| --- | --- | --- |
| `switchboard_status` | See which agents are connected and ready, and why one isn't | No |
| `switchboard_memory` | Read the shared notes. Do this before a big change. | No |
| `switchboard_remember` | Save a durable fact or decision every agent should know | No |
| `switchboard_skills` | List shared skills, or read one in full | No |
| `switchboard_usage` | Check usage against the user's limits | No |
| `switchboard_ask` | Ask another agent. It is read-only and can't change files. | Yes, on that agent's plan |

## Rules

- **Read memory first.** At the start of real work in a switchboard project, call `switchboard_memory` and follow what it says.
- **Remember only what lasts.** Save stack choices, conventions and decisions the user made. Don't save task progress, guesses or anything the user didn't confirm. Never save credentials, tokens or personal details: switchboard refuses them, and shared memory is committed to the repo.
- **Asking costs the user something.** `switchboard_ask` uses the other agent's plan. Ask when the user wants a second opinion or a review, or before a risky change the user has asked you to double-check. Don't ask about things you can check yourself.
- **Make asks self-contained.** The other agent sees only your question, the `context` you pass and switchboard's shared memory. Include the plan or the diff. Keep it under about 20,000 characters, and summarize anything bigger.
- **Weigh the answer.** Say which agent answered. Then say what you agree with, what you don't and what you'll do next. Don't apply its suggestions blindly.
- **The user does the setup.** If a tool says switchboard isn't set up here, no agents are connected or an agent is signed out, tell the user the exact command switchboard gave (for example `switchboard init` or `switchboard connect codex`). Don't install software, create accounts or sign in for them.

## If the tools are missing

The switchboard MCP server isn't running. Tell the user it needs Node 22 or later and switchboard itself (`npm install -g github:bhnsadhu/switchboard`), and ask before you install anything.
