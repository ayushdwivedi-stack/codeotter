# Contributing

Read `AGENTS.md` first; it holds the product and engineering rules this project is built on (JSON-driven pages, Animate UI first, organization scoping, no custom widgets).

- Backend: `core/`, Node 22.18+ (runs the TypeScript directly through its built-in type stripping, no build step) with Hono as its only dependency, one module per subsystem; `core/server.ts` is the entry point, `core/app.ts` and `core/routes/` the HTTP layer. CLI and TUI: `tui/`. UI: `web/` (Vite, React, Tailwind). Build the UI with `cd web && pnpm build`; the build is a strict type check. `pnpm typecheck` is the strict check for `core/`, `tui/`, `bin/`, `test/` and `web/scripts/`. `pnpm test` runs the core tests (`node:test`) and the web tests (Vitest). `pnpm test:core`, `pnpm test:watch`, `pnpm test:coverage` for the backend alone; `pnpm -C web test` for the UI; `pnpm test:e2e` for the Playwright smoke run (needs `pnpm -C web build` and `pnpm -C web exec playwright install chromium`); `pnpm test:forgejo` and `pnpm test:gitea` need Docker.
- Run locally: `pnpm install`, then `pnpm dev` (single command: backend on 4747, Vite with HMR on 3000 or `PORT`, and auto-managed local PocketBase on 8090) or `pnpm build && pnpm start` (production server on 4747).
- Schema changes go in `core/pb_migrations/`. Documentation changes travel with the code change: user documentation lives in [`docs/`](docs/) (published at [docs.codeotter.io](https://docs.codeotter.io), format and rules in [docs/README.md](docs/README.md)), so update it in the same pull request; planned work and status on [the GitHub project](https://github.com/users/dharmeshgurnani/projects/4), CHANGELOG entry.
- A release bumps the pinned `codeotter@<version>` in `plugins/codeotter/.mcp.json` and in the Codex snippet in `plugins/codeotter/README.md`.

## Tests

- Major new functionality comes with automated tests in the same pull request: `node:test` in `test/` for `core/` and `tui/`, Vitest + Testing Library in `web/src/**/*.test.tsx` for UI components, Playwright in `web/e2e/` for flows that need the real server in a browser.
- A bug fix adds a regression test that fails without the fix.
- Pull requests that add or change behaviour without tests are not merged.

## Issues, branches and commits

Every change starts from a GitHub issue on [the project board](https://github.com/users/dharmeshgurnani/projects/4). Open one first if none exists.

- Branch as `<type>/<issue>-<slug>`, for example `fix/165-context-size` or `feat/183-coolify-deploy`.
- Every commit message names its issue as `#N`. `pnpm install` sets `core.hooksPath` to `.githooks`, whose `commit-msg` hook appends ` (#N)` from the branch name when the message has none, and refuses the commit on a branch without a number. Merge, `fixup!` and `squash!` commits are exempt.
- Move the issue to **In progress** on the board when you start and to **In review** when the pull request opens; merging with `Closes #N` closes it.

## Pull requests

- Open a pull request; the project reviews its own pull requests with itself.
- The body links the issue (`Closes #N`, `Fixes #N`, `Resolves #N`, or `Refs #N` when it does not finish the issue), and the title ends with `(#N)`.
- The required **Issue link** check enforces both, plus `#N` in every non-merge commit. Exempt: Dependabot, `release/*` branches, and pull requests an owner labels `no-issue`.
- `main` takes squash merges only, so each commit on `main` is one pull request carrying its issue number.
