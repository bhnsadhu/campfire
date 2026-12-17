---
name: second-opinion
description: Ask a different one of the user's coding agents to review your plan or your changes through switchboard, then weigh its answer. Use when the user asks for a second opinion, a cross-check, or a review by Codex, Claude Code or another agent.
---

# Second opinion

1. **Collect what to review.** For a plan, use the plan text. For changes, use `git diff` (add `--staged` if the work is staged). If the diff is over about 20,000 characters, send the riskiest files and a summary of the rest.
2. **Ask.** Call `switchboard_ask` with `role: "review"` (or `"plan"` for a plan). Write a self-contained `question` that says what the change is for and what you're unsure about, and pass the diff or plan as `context`. Leave `agent` empty to get the best free agent other than you, or set it if the user named one.
3. **Report back.** Say which agent answered and summarize its findings. For each one, say whether you agree and why. Then list what you'll change, and ask the user before you make changes they didn't request.
4. **If switchboard can't ask**, pass on its reason and the command it suggested (for example `switchboard connect codex`). Never work around a limit or a paid-usage block.
