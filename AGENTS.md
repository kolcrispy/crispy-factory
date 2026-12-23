# AGENTS.md

Bun workspaces monorepo (TypeScript strict, SQLite + Prisma, Valibot — **never add Zod**) powering `crispy-factory`, a local CLI-first AI coding factory using ACP agents (`agy acp` / `omp acp`).

## Package boundaries

- `packages/contracts`: Valibot schemas and shared DTOs only; no runtime dependency other than `valibot`.
- `packages/providers`: generic ACP stdio client and `antigravity`/`omp` adapters; never imports server, DB, or CLI.
- `apps/server`: owns SQLite/Prisma, HTTP API, `/mcp`, factory tick loop, and `gh` CLI calls; talks to `apps/runner` strictly over JSON-RPC 2.0 NDJSON stdio (never imports runner runtime code).
- `apps/runner`: local Git/worktree ops and ACP session host only; no SQLite, no `gh`, no workflow/merge decisions.
- `apps/cli`: thin HTTP client (`server.json` bearer auth) plus offline `help`/`version`/`doctor`/`update`/`uninstall`; never opens SQLite or spawns agents directly.

## Core invariants

- **Pre-PR review:** builders never commit, push, open PRs, or merge. On `crispy_finish(done)` the server snapshots a commit, runs an independent reviewer on a detached worktree at `headSha`, and only pushes/creates/updates the PR after reviewer `pass` (or `requireReviewer=false`).
- **Strict pipeline gates:** `crispy_finish(done)` rejects `bug` items without `reproductionJson` and `feature` items without `specText`.
- **No auto-evidence:** no `evidenceJson`, `item evidence` command, `test_results` merge check, or `testCommand`/`evidenceCommand` settings. Builders may submit optional PR evidence via `crispy_finish(done)`: validated images and notes are stored under `$CRISPY_HOME/evidence/<projectSlug>/<itemId>/`, bound to `headSha` in `manifest.json`, and published with `gh pr create/edit --attach` (graceful fallback without images on attach failure).
- **Soft-delete projects:** removing a project sets `archivedAt` so item/session history stays intact while active slugs can be reused.
- **Separated dirs:** `CRISPY_INSTALL_DIR` (`versions/`, `current`, `bin/` shims) and `CRISPY_HOME` (`crispy.db`, `server.json`, `projects/`, `worktrees/`, `evidence/`, `logs/`) are independent. Shims resolve relative to their own install dir, never `CRISPY_HOME`.
- **Role prompts:** optional `builderSkills`/`reviewerSkills` settings are injected into role prompts via `apps/server/src/prompts/`; heuristic classification maps `refactor`/`chore` titles to `feature` (after title `docs`, before `bug`).

## Security & cross-platform gotchas

- Bind the HTTP server to `127.0.0.1` only.
- Pass all `git`/`gh` arguments as arrays (never shell strings).
- Never leak tokens, `Authorization` headers, secrets, or local absolute paths into logs, `SessionEvent`, `ItemEvent`, or PR bodies.
- **Windows console popups:** keep `detached: true` in `apps/cli/src/commands/serve.ts` (so the server survives abrupt launcher termination to unlink `server.json`) and pass `windowsHide: true` on every runtime child `Bun.spawn` (`gh`, `git`, `prisma`, `runner`, ACP, `doctor`, `install`).
- PowerShell 5.1 spawned from Bun may lack `Get-FileHash`; keep `.NET` `SHA256` in `scripts/install.ps1`.

## Verification, CI & releases

- Verify changes with:
  ```sh
  bun run typecheck
  bun test
  ```
- Tests must stay 100% offline: use temp `CRISPY_HOME`, `CRISPY_RELEASE_BASE_URL=off` (or a local mock server), `CRISPY_SKIP_PATH_EDIT=1`, `CRISPY_SKIP_AUTOSTART=1`, `CRISPY_SKIP_START=1`, fake `CRISPY_GH_BIN`, and fake ACP scripts. When seeding an item with `prNumber` against a running server, also seed `FAKE_GH_PR_STATE_FILE` so background `processBlockedWithPr` ticks do not flip it to `pr_not_found`.
- `.github/workflows/ci.yml` runs job `check` on `ubuntu-latest`; `protect-main` requires `check` (Repository Admin bypass enabled).
- Release with `bun run release <x.y.z> [--push]` (keeps all 6 workspace `package.json` versions in sync). Pushing `v*` triggers `.github/workflows/release.yml`, and `v*` tags are immutable (`protect-release-tags` ruleset).
