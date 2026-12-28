# crispy-factory

Local AI coding factory: a Bun CLI + local daemon that turns work items into reviewed commits and GitHub pull requests using ACP coding agents (`agy` / `omp`).

## Prerequisites

- **Bun** (1.4+): `bun --version`
- **Git**: `git --version`
- **GitHub CLI** logged in and configured for git HTTPS:
  ```sh
  gh auth login
  gh auth setup-git
  ```
- Git identity configured:
  ```sh
  git config --global user.name "Your Name"
  git config --global user.email "you@example.com"
  ```
- At least one ACP provider installed and logged in:
  - **Antigravity**: install the `agy` CLI and complete its login flow; executable name `agy`.
  - **OMP / Oh My Pi**: install `omp`, run `omp`, then `/login` inside it; executable name `omp`.

## Install

**Windows (PowerShell):**

```powershell
irm https://raw.githubusercontent.com/kolcrispy/crispy-factory/main/scripts/install.ps1 | iex
```

**macOS / Linux:**

```sh
curl -fsSL https://raw.githubusercontent.com/kolcrispy/crispy-factory/main/scripts/install.sh | sh
```

The installer installs Bun automatically if missing, downloads the latest signed-checksum GitHub Release archive into `~/.crispy-factory/versions/<tag>`, links `crispy` via shims in `~/.crispy-factory/bin`, adds that folder to your PATH, enables login auto-start, and starts the daemon immediately on fresh installs (skip with `CRISPY_SKIP_AUTOSTART=1` / `CRISPY_SKIP_START=1`).

Pin a specific release:

```powershell
$env:CRISPY_VERSION="v0.1.0"; irm https://raw.githubusercontent.com/kolcrispy/crispy-factory/main/scripts/install.ps1 | iex
```

```sh
CRISPY_VERSION=v0.1.0 curl -fsSL https://raw.githubusercontent.com/kolcrispy/crispy-factory/main/scripts/install.sh | sh
```

After installing, open a new shell if needed and verify prerequisites (`git`, `gh`, `agy`/`omp`):

```sh
crispy doctor
```

## Daemon & Auto-Start

```sh
crispy start                # start the daemon in the background (logs -> $CRISPY_HOME/logs/server.log)
crispy stop                 # stop the running daemon
crispy autostart status     # check login auto-start status
crispy autostart enable     # register login auto-start (Windows HKCU Run / macOS LaunchAgents / Linux systemd --user)
crispy autostart disable    # remove login auto-start
```

## Update & Uninstall

```sh
crispy update --check       # check GitHub Releases for a newer version
crispy update               # install latest release (auto-restarts daemon if it was running)
crispy update v0.1.0        # pin or roll back to a specific release
crispy uninstall            # remove versions, shims, auto-start entry, and PATH entry (keeps user data)
crispy uninstall --purge    # also delete crispy.db, projects/, worktrees/, and logs/
```

`crispy update` keeps the previous version so rollback is instant and prunes older versions automatically. Set `CRISPY_INSTALL_DIR` to separate binary storage from `CRISPY_HOME` data.

Fallback uninstall scripts (if the CLI cannot run):

```powershell
irm https://raw.githubusercontent.com/kolcrispy/crispy-factory/main/scripts/uninstall.ps1 | iex
```

```sh
curl -fsSL https://raw.githubusercontent.com/kolcrispy/crispy-factory/main/scripts/uninstall.sh | sh
```

## Run from source (development)

```sh
bun install
bun run crispy serve          # foreground daemon on 127.0.0.1:4317
# or: bun run serve --port 4317
```

## Releasing

```sh
bun run release 0.2.0           # sync all 6 package.json files, test, commit, and tag v0.2.0
bun run release 0.2.0 --push    # also push HEAD and tag to trigger GitHub Actions release
```

Pushing any `v*` tag triggers `.github/workflows/release.yml`, which verifies all package versions match the tag, runs `typecheck` and `bun test`, packages `crispy-factory-<tag>.tar.gz` + `SHA256SUMS.txt`, and publishes the GitHub Release.

## Data directory

`crispy start` launches the daemon in the background and writes logs to `$CRISPY_HOME/logs/server.log`. `crispy serve` runs the same server in the foreground (useful for debugging and tests), writes `$CRISPY_HOME/server.json` (default `~/.crispy-factory`, mode `0600` best-effort on Windows), creates the SQLite database, runs migrations, spawns the runner process, and starts the 5-second tick loop. Stop with `crispy stop` (or Ctrl+C for `crispy serve`); `server.json` is removed on clean shutdown.

Data directory (`CRISPY_HOME` overrides `~/.crispy-factory`):

```text
~/.crispy-factory/
+-- crispy.db
+-- server.json
+-- projects/<slug>/        # cloned GitHub projects
+-- worktrees/<slug>/<id>/  # builder + detached review worktrees
+-- logs/
```

## Using `agy` and `omp`

- The server/runner auto-detects `agy` and `omp` on `PATH`.
- Optional executable overrides (useful for custom installs or tests):
  ```sh
  export CRISPY_ANTIGRAVITY_BIN=/path/to/agy
  export CRISPY_OMP_BIN=/path/to/omp
  ```
- `builderProvider` and `reviewerProvider` accept `auto`, `antigravity`, or `omp`. Default is `auto`: the reviewer prefers a different installed provider from the builder, and falls back to a separate session on the same provider if only one is available.
- `gh` can be overridden with `CRISPY_GH_BIN` for offline/fake tests.

## Quickstart

```sh
# 1. Start the daemon in the background (skip if the installer already started it)
crispy start

# 2. Register a local Git repo (must have a GitHub origin remote)
bun run crispy project add --local /path/to/repo --slug my-repo

# Or clone a GitHub repo through gh
bun run crispy project add --github owner/repo --slug my-repo

# 3. Configure global settings (global > project > item precedence)
bun run crispy settings set builderProvider=auto reviewerProvider=auto
bun run crispy settings set protectedPaths='[".github/workflows/**","prisma/migrations/**"]'
bun run crispy settings set autoMerge=false requireReviewer=true requireCi=true

 # 4. Create work items
 bun run crispy item add --project my-repo --title "Fix crash on startup" --body "Steps to reproduce..." --type bug
 bun run crispy item add --project my-repo --title "Add CSV export" --body "Export rows" --type feature
 echo "Document the setup" | bun run crispy item add --project my-repo --title "Document setup" --body-file - --type docs
 bun run crispy item add --issue https://github.com/owner/my-repo/issues/42 --type bug

# 5. Inspect progress
bun run crispy status
bun run crispy item list --project my-repo
bun run crispy item show <id>
bun run crispy item logs <id> --follow
bun run crispy item wait <id> --json
```

Workflow per item: queue/backlog -> builder works in its worktree and calls `crispy_finish`/tool contracts over MCP -> local snapshot commit -> independent pre-PR reviewer on a detached worktree at `headSha` -> on `pass`, server pushes the branch and creates/updates the PR -> merge checks (`protected_paths`, `review`, `ci`, `mergeable`, `pr_open`) -> `ready` or auto-merge when `autoMerge=true`. CI failures or merge conflicts return the item to the builder within `maxRevisionRounds`; protected paths never auto-merge.

## Item controls

```sh
bun run crispy item retry <id>     # retry blocked (resumes per resumeAction) or rejected items; --feedback routes to backlog/review
bun run crispy item retry <id> --feedback "Use the v2 API"
bun run crispy item revise <id> --feedback "Add regression tests"  # ready -> building/reviewing with operator feedback
bun run crispy item cancel <id>    # stops active sessions, cancels non-terminal item, keeps PR/builder worktree
bun run crispy item cleanup <id>   # remove builder + reviewer worktrees (terminal or blocked items; prunes, keeps branch/PR)
```

All item commands support `--json`. Exit codes: `0` success, `1` general error, `2` usage/validation, `3` server unreachable, `4` not found, `5` state conflict/not allowed.

## Settings and overrides

Global settings live in SQLite and are managed with:

```sh
bun run crispy settings get
bun run crispy settings set maxConcurrentSessions=2 requireCi=true
bun run crispy settings unset autoMerge

bun run crispy project set my-repo autoMerge=true
bun run crispy project unset my-repo autoMerge
```

 Supported keys: `builderProvider`, `reviewerProvider`, `builderSkills`, `reviewerSkills`, `requireReviewer`, `autoMerge`, `autoSyncBehind`, `requireCi`, `maxConcurrentSessions`, `maxActiveItems`, `maxRevisionRounds`, `sessionTimeoutMinutes`, `ciGraceMinutes`, `protectedPaths`, `issueIntakeEnabled`, `issuePollIntervalSeconds`, `issueLabel`, `prReviewIntakeEnabled`, `prPollIntervalSeconds`, `prReviewLabel`, `prHumanFeedbackEnabled`, `trustedAuthors`. Item overrides are limited to `builderProvider`, `reviewerProvider`, `builderSkills`, `reviewerSkills`, `requireReviewer`, `autoMerge`, `autoSyncBehind`, `requireCi`, `maxRevisionRounds`, `sessionTimeoutMinutes`, `ciGraceMinutes`, `prHumanFeedbackEnabled`; `protectedPaths`, `maxConcurrentSessions`, `maxActiveItems`, `issueIntakeEnabled`, `issuePollIntervalSeconds`, `issueLabel`, `prReviewIntakeEnabled`, `prPollIntervalSeconds`, `prReviewLabel`, and `trustedAuthors` are global/project only.

## GitHub issue intake

Factory can track GitHub issues as work items, either manually or through label-based polling:

```sh
# Manual intake by number or full URL. A full URL auto-detects the matching project.
bun run crispy item add --issue 42 --project my-repo
bun run crispy item add --issue https://github.com/owner/my-repo/issues/42 --type bug

# Intake settings (defaults shown)
bun run crispy settings set issueIntakeEnabled=true issuePollIntervalSeconds=60 issueLabel=factory
bun run crispy settings set trustedAuthors='["alice","bob"]'
```

- `issueIntakeEnabled` (default `true`) enables scheduled issue polling for active projects.
- `issuePollIntervalSeconds` (default `60`) is the per-project minimum interval between scheduled polls; running `crispy tick` manually polls immediately.
- `issueLabel` (default `factory`) is the trigger label base. Issues with `<issueLabel>` are queued for heuristic classification, while `<issueLabel>:bug`, `<issueLabel>:feature`, and `<issueLabel>:docs` map directly to that type. Multiple specific labels fall back to heuristic classification.
- `trustedAuthors` is an optional list of trusted GitHub usernames (case-insensitive, optional `@` prefix). The currently logged-in `gh` user is always trusted. Trigger-labeled issues from untrusted authors are skipped during polling. Manual `crispy item add --issue` bypasses the author gate and does not require a trigger label.
- Polling reads only issue `title` and `body` (no comments), rejects closed issues, deduplicates active items for the same issue, and records each item's trigger labels.
- PRs for issue-derived items include `Closes #<number>` so merging closes the issue on GitHub. When an item reaches a terminal stage (`merged`, `rejected`, or `cancelled`), the factory removes its trigger labels from the issue (retrying on transient `gh` failures). Re-adding a trigger label to the issue starts a new run after cleanup completes.
- The factory does not post status comments, create status labels, close issues for rejected/cancelled runs, or cancel active items when the GitHub issue is closed or unlabeled externally.

## GitHub PR review intake

Factory can review existing GitHub pull requests as `type: "review"` items, either manually or via label-based polling:

```sh
# Manual intake by number or full URL. A full URL auto-detects the matching project.
bun run crispy item add --pr 42 --project my-repo
bun run crispy item add --pr https://github.com/owner/my-repo/pull/42
bun run crispy item add --pr 42 --project my-repo --allow-fork

# Intake settings (defaults shown)
bun run crispy settings set prReviewIntakeEnabled=true prPollIntervalSeconds=60 prReviewLabel=factory:review
```

- `prReviewIntakeEnabled` (default `true`) enables scheduled polling of open PRs labeled `prReviewLabel` (case-insensitive exact match). Polling reuses `trustedAuthors` (plus the authenticated `gh` user) and skips draft and fork PRs.
- Manual `crispy item add --pr` allows draft PRs (never merged while still a draft) and rejects fork PRs unless `--allow-fork` is passed.
- Before starting a reviewer session, the factory checks CI (`requireCi`, `ciGraceMinutes`) and mergeability (`CONFLICTING` blocks immediately without invoking the reviewer; `protectedPaths` is checked at the merge gate after review).
- PR review items always run the independent reviewer (even if `requireReviewer=false`), fetch `pull/<n>/head`, and post the sanitized review via `gh pr review` (`--approve` / `--request-changes`, falling back to `--comment` on self-PRs) at most once per `headSha`.
 - Passing reviews enter `ready` (merging automatically when `autoMerge=true`); `request_changes` blocks without invoking a builder. New commits pushed to the PR trigger auto re-review up to `maxRevisionRounds`, and `crispy item retry` resets rounds and re-reviews the current head. Trigger labels are removed when the item reaches a terminal stage (`merged`, `rejected`, or `cancelled`).

## Human PR review feedback

For Crispy-created PRs (`type` is not `review`), formal GitHub `CHANGES_REQUESTED` reviews from `trustedAuthors` are sent back to the builder:

- `prHumanFeedbackEnabled` (default `true`, overridable per project and per item) enables human review feedback polling and the auto-merge hold.
- Each review ID triggers at most one revision round (stored per item for idempotency across ticks and restarts); `COMMENTED`, `APPROVED`, `DISMISSED`, plain comments, and untrusted authors are ignored. Revision rounds consume `maxRevisionRounds` and block with `revision_budget_exhausted` when exhausted.
- Sanitized review bodies plus matched inline review comments (`path:line - body`) are sent to the builder, capped at 12,000 characters.
- While GitHub reports `reviewDecision: CHANGES_REQUESTED`, `autoMerge` stays held in `ready` with a waiting note until the decision clears. Set `prHumanFeedbackEnabled=false` to disable both feedback polling and the auto-merge hold.

## Auto-sync with base branch

For Crispy-created PRs (`type` is not `review`), the factory can merge `origin/<baseBranch>` into the builder worktree with `git merge --no-edit` (never force-push):

- Sync is attempted when GitHub reports `mergeable: CONFLICTING`, when `mergeStateStatus: BEHIND` with `autoSyncBehind=true` (default `false`, overridable per project and per item), or when `gh pr merge` rejects because the branch is out-of-date.
- Clean merges clear review/check state and return the item to `reviewing` for pre-PR review before the normal non-force push and PR update; conflicts fall back to the builder revision flow.
- Clean auto-syncs are capped at 3 per item (excess blocks with `auto_sync_limit_reached`); `crispy item retry` and `crispy item revise` reset the counter. External PR review items (`type: review`) never auto-sync.

## Offline CLI

These do not need a running server:

```sh
bun run crispy --help
bun run crispy help item retry
bun run crispy --version
bun run crispy version --json
```

## Development

```sh
bun install
bun run typecheck
bun test
```

The test suite is fully offline: temporary `CRISPY_HOME`, fake `gh`, fake runner/ACP scripts, and temporary real Git repositories cover the end-to-end matrix, including reviewer/publish, merge checks/auto-merge, operator controls, and restart/runner-exit recovery.

Layout:

- `apps/cli` - thin CLI client (help/version offline, HTTP to server)
- `apps/server` - HTTP API, MCP endpoint, tick scheduler, reviewer/publish/merge pipeline, Prisma SQLite
- `apps/runner` - JSON-RPC child process: ACP session host + Git worktree/snapshot/push
- `packages/contracts` - Valibot schemas, settings, runner protocol, API/MCP DTOs
- `packages/providers` - ACP client + Antigravity/OMP provider definitions
