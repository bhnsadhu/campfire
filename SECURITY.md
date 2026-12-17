# Security

## Reporting a vulnerability

Please report security problems privately through GitHub: **Security → Report a vulnerability** on this repository. Don't open a public issue.

Include what you found, how to reproduce it, and what an attacker could do with it. You'll get a reply within a week.

## What switchboard protects

- **Credentials.** Switchboard never signs in to agent services and never reads or stores their tokens. Shared memory refuses text that looks like a credential, and context sent to agents is redacted.
- **Money.** Paid usage is blocked unless you allow it for a specific pay-as-you-go connection. Variables that would switch an agent CLI to paid billing are removed from its environment.
- **The dashboard.** `switchboard ui` listens on 127.0.0.1 only, checks the `Host` header, needs the session token from the terminal link, refuses cross-site changes and sends no CORS headers.
- **Agent loops.** Agents switchboard starts can't use switchboard's MCP tools to start more agents.

## What it doesn't

Agents you run through switchboard act with your permissions in your project folder: build and fix steps can edit files. Switchboard uses each CLI's own read-only mode for other steps, but it can't make an agent safer than its CLI. Review changes before you commit them.
