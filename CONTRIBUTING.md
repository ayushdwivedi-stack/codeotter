# Contributing

Read `AGENTS.md` first; it holds the product and engineering rules this project is built on (JSON-driven pages, Animate UI first, organization scoping, no custom widgets).

- Backend: `core/`, Node 22.18+ (runs the TypeScript directly through its built-in type stripping, no build step) with Hono (HTTP) and Pi (the review agent) as its only dependencies, one module per subsystem; `core/server.ts` is the entry point, `core/app.ts` and `core/routes/` the HTTP layer. CLI and TUI: `tui/`. UI: `web/` (Vite, React, Tailwind). Build the UI with `cd web && pnpm build`; the build is a strict type check. `pnpm typecheck` is the strict check for `core/`, `tui/`, `bin/`, `test/` and `web/scripts/`. `pnpm test` runs the core tests (`node:test`) and the web tests (Vitest). `pnpm test:core`, `pnpm test:watch`, `pnpm test:coverage` for the backend alone; `pnpm -C web test` for the UI; `pnpm test:e2e` for the Playwright smoke run (needs `pnpm -C web build` and `pnpm -C web exec playwright install chromium`); `pnpm test:forgejo` and `pnpm test:gitea` need Docker.
- Run locally: `pnpm install`, then `pnpm dev` (single command: backend on 4747, Vite with HMR on 3000 or `PORT`, and auto-managed local PocketBase on 8090) or `pnpm build && pnpm start` (production server on 4747).
- Schema changes go in `core/pb_migrations/`. Documentation changes travel with the code change: user documentation lives in [`docs/`](docs/) (published at [docs.codeotter.io](https://docs.codeotter.io), format and rules in [docs/README.md](docs/README.md)), so update it in the same pull request; planned work and status on [the GitHub project](https://github.com/users/dharmeshgurnani/projects/4), CHANGELOG entry.
- A release bumps the pinned `codeotter@<version>` in `plugins/codeotter/.mcp.json` and in the Codex snippet in `plugins/codeotter/README.md`.

## How to contribute

Every pull request starts from an issue. No issue, no merge: the required **Issue link** check fails without one.

1. **Open an issue** with the [Bug report, Feature request or Task form](https://github.com/dharmeshgurnani/codeotter/issues/new/choose). Say what is wrong or what you want and why. A screenshot or short recording helps; drag it into the form. The issue lands on [the project board](https://github.com/users/dharmeshgurnani/projects/4) as Triage. Already an issue for it? Comment there that you are taking it.
2. **Branch** as `<type>/<issue>-<slug>`, for example `fix/165-context-size` or `feat/183-coolify-deploy`.
3. **Commit** with the issue number in every message: `fix: keep stdout clean for --json (#168)`. Run `pnpm install` once; its `commit-msg` hook appends ` (#N)` from the branch name when you leave it out, and refuses a commit on a branch without a number. Merge, `fixup!` and `squash!` commits are exempt.
4. **Open the pull request** with `Closes #N` in the body (`Fixes` and `Resolves` work too; `Refs #N` when it does not finish the issue) and `(#N)` at the end of the title. Merging closes the issue and moves it to Done.

Already opened a pull request without an issue? Open the issue, add `Closes #N` to the body and `(#N)` to the title, then reword the commits and force-push:

```bash
git commit --amend -m "fix: what changed (#N)"        # last commit only
git rebase -i origin/main                              # several: mark each "reword"
git push --force-with-lease
```

Exempt from the check: Dependabot, `release/*` branches, and pull requests a maintainer labels `no-issue`. Maintainers move cards to **In progress** and **In review** on the board.

## Tests

- Major new functionality comes with automated tests in the same pull request: `node:test` in `test/` for `core/` and `tui/`, Vitest + Testing Library in `web/src/**/*.test.tsx` for UI components, Playwright in `web/e2e/` for flows that need the real server in a browser.
- A bug fix adds a regression test that fails without the fix.
- Pull requests that add or change behaviour without tests are not merged.

## Pull requests

- The project reviews its own pull requests with itself.
- `main` takes squash merges only, so each commit on `main` is one pull request carrying its issue number.
