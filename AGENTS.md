# Working on switchboard

Instructions for coding agents (and people) changing this repository.

- Plain ES modules with JSDoc types and `// @ts-check`. Node 22+. No dependencies, no build step.
- Run `npm test` before you finish. Add tests for every change; adapters are tested against fake CLIs in `test/fixtures/bin/`.
- `src/core/` must not import Node modules (the website runs it in the browser).
- Never treat an unknown number as zero, never add a path that spends money without the user allowing it, and never read, store or log credentials.
- Adapter behaviour must come from the vendor's official docs or source. Record sources and the date in `src/core/catalog.js` and `docs/integrations.md`, and mark anything unverified.
- User-facing text: short, plain, specific. Say what happened and what to do next.
