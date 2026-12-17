# Contributing to switchboard

Thanks for helping. Switchboard is small on purpose, and a few rules keep it trustworthy.

## Run it

```sh
git clone https://github.com/bhnsadhu/switchboard
cd switchboard
npm test                     # node:test, no install step
node src/cli.js demo         # three mock agents, no accounts
```

Node 22 or newer. There are no dependencies, so there is nothing to `npm install`.

## The rules

1. **No dependencies.** Use Node's standard library. If you think something truly needs a package, open an issue first.
2. **Never guess numbers.** If an agent doesn't report a value, it stays unknown. Totals say "at least" when any part is unknown. Estimates are labelled as estimates.
3. **Never spend money by surprise.** Paid usage is off unless the user turns it on for one connection. Fallbacks never pick a paid agent. Environment variables that switch a CLI to paid billing are removed from agents.
4. **Never touch credentials.** Switchboard doesn't sign in, doesn't read tokens, and refuses to save anything that looks like a key to shared memory.
5. **Official, documented invocation only.** Adapters call each vendor's CLI the way the vendor documents for scripted use. Record what you verified, with links and the date, in `src/core/catalog.js` and `docs/integrations.md`, and say plainly what you couldn't verify.
6. **`src/core` stays browser-safe.** No Node imports there; `test/portable.test.js` checks it. The website runs this code.

## Adding or fixing an agent adapter

See [docs/integrations.md](docs/integrations.md#adding-an-agent). Every adapter needs a fake CLI in `test/fixtures/bin/` that prints what the real one prints, and tests for success, usage parsing, quota errors, signed-out and not-installed.

## Pull requests

- One change per pull request, with tests.
- `npm test` passes on Node 22, 24 and 26 (CI runs all three).
- Write commit messages that say what changed and why, in plain words.
- User-facing text is short, plain and specific: say what happened and what to do next.

## Reporting problems

Bugs and ideas: [open an issue](https://github.com/bhnsadhu/switchboard/issues/new/choose). Security problems: see [SECURITY.md](SECURITY.md), not a public issue.

## License

Switchboard is released under the [MIT License](LICENSE). By sending a contribution, you agree it is released under the same license.
