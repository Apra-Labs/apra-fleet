# Main CI autofix

When `CI - Build & Test` goes red on main, `.github/workflows/main-guard.yml`
re-runs a real failure once, then hands a persistent failure to a headless
Claude Code agent on a GitHub-hosted runner of the OS that failed. The agent
proposes a fix; a separate, audited job turns it into a PR. No human tagging,
no polling, no self-hosted runner: it is driven by the `workflow_run` event.

## Flow

1. `route` (`scripts/ci/main-guard-route.mjs`, tested in
   `tests/main-guard-route.test.ts`) reads the run's jobs and decides:
   - only macOS runner-capacity loss (a macOS job cancelled before any step
     ran, plus the `build-and-test (<os>)` aggregators it failed): do nothing.
     `macos-capacity-retry.yml` owns those re-runs, with the same definitions
     (`scripts/ci/capacity-retry.mjs`), so the two never both re-run a run;
   - a first real failure: re-run the failed jobs once (flakes);
   - the same jobs failed for real again: dispatch, on the GitHub-hosted runner
     label of a failed job, Linux first, then Windows, then macOS. Several
     failed OSes still get ONE agent and ONE PR; the PR's own 3-OS CI checks
     the others.
2. `claim` opens a `main-red` issue (or comments on the open one) and checks
   the skip rules below; if none apply, adds `autofix-in-progress` and posts a
   dispatch comment naming the run, the failed jobs and the runner.
3. `autofix` runs on that runner: checks out the failing main sha, collects the
   failed-job logs, and runs `claude -p` with `.github/autofix/prompt.md`
   (caps: 200 turns, `MAIN_AUTOFIX_MAX_USD` default 20, 125 min step, 150 min
   job). The agent commits locally and writes a verdict
   (`fixed` / `infrastructure` / `gave_up`) and a report. It cannot push or
   comment (see Safety model). The result is uploaded as a 3-day artifact.
4. `publish` applies a `fixed` patch to a fresh checkout of the failing sha
   and validates what git applied with `scripts/ci/main-guard-validate.mjs`
   from the default branch (see Safety model). Only a passing change is
   re-committed as the App, pushed as `fix/main-ci-<run id>` and opened as a
   PR (`Fixes #<issue>`, root cause, what was verified), with a review request
   to `MAIN_AUTOFIX_NOTIFY`. Anything else (infrastructure, gave up, refused
   change, agent failure) becomes an issue comment that @mentions
   `MAIN_AUTOFIX_NOTIFY`, the `needs-human` label, and a released claim. The
   job summary of every run shows the verdict and the report.
5. CI on main succeeds (e.g. after the fix PR merges) -> `green` closes open
   `main-red` issues and removes the claim and `needs-human` labels.

Only main push runs of this repo are handled; PR, merge-queue and fork runs are
ignored, and only main's own head sha is ever checked out.

## What needs you

| Outcome | Where you see it | Your action |
|---|---|---|
| Fixed | PR with root cause, review requested from you | Review and merge (the agent never merges) |
| Infrastructure | Issue comment @mentioning you, `needs-human` | Fix the infrastructure, re-run CI |
| Gave up / refused patch / agent failed | Issue comment @mentioning you, `needs-human` | Assign yourself and fix it |
| Skipped (cap, open fix PR, assigned, main moved) | Issue comment with the reason | Depends on the reason |
| Only macOS capacity loss | Nothing from main-guard | None (`macos-capacity-retry.yml` re-runs) |

## Safety model

This is a public repository; the design assumes the agent's output may be
wrong or, through text in logs, code or commit messages, manipulated.

1. The agent job holds no token that can write to GitHub: its permissions are
   `actions: read, contents: read`, the checkout stores no credentials
   (`persist-credentials: false`), and the read-only token is given only to
   the log-collection step. The agent's only secret is
   `CLAUDE_CODE_OAUTH_TOKEN`, and dependencies are installed (`npm ci`) in an
   earlier step, before that secret is in the job, so package install scripts
   never see it.
2. On Linux the agent runs as a separate unprivileged user without sudo,
   docker, cron or at, in its own home (a copy of the checkout, logs and
   prompt). The hosted image ships world-writable trees (`/opt`,
   `/usr/share`, the tool cache, a PATH entry) where the agent could plant a
   binary the runner later executes, so before the user exists the job removes
   world-write everywhere except sticky directories such as `/tmp`. Before the
   agent starts, the job checks as that user that it can read neither the
   runner's temp dir nor its workspace, cannot write the runner's command
   files, any PATH directory, `node`, `git`, or anything under `/opt`, `/usr`,
   `/etc`, `/var/lib` or `/home` outside its own home, and has no sudo or
   docker; any failure stops the job. After the agent, runner-side commands
   use system paths only and a private copy of `node` made before it ran. The login token reaches it through the environment, never on a command
   line. Every process it started is killed (and checked gone) before
   packaging. Packaging reads the agent's files and runs `git format-patch`
   AS the agent user (with signatures, hooks and external diff disabled), with
   output redirected into runner-owned files, so a planted symlink or git
   setting can expose nothing the agent could not read itself. Afterwards its
   processes are killed again and the account is locked.
   Claude Code runs with `--setting-sources user --strict-mcp-config`, so the
   repository's own settings, hooks and MCP servers do not load.
3. Publishing runs in a separate job on a separate VM that never executes
   agent code. It applies the patch with plain `git am` to a fresh checkout of
   the failing sha and validates what git APPLIED, read back from git with
   `--raw -z --no-renames` and `--numstat -z` (never the patch text, which git
   interprets differently): no change under `.github/`, `scripts/ci/`,
   `.claude/`, `.husky/`, `.vscode/`, `.devcontainer/` or any `.git` path, and
   none to `CHANGELOG.md`, `.gitmodules`, `.gitattributes`, `CODEOWNERS`,
   `CLAUDE.md`, `AGENTS.md`, `AGY.md`, `.mcp.json`, `.npmrc`, `.lfsconfig`,
   any `.gitattributes`, or the test runner and lane selection
   (`scripts/run-all-tests.mjs`, `scripts/test-lanes.mjs`); paths are
   ASCII without control characters; only regular files (no new
   executables, symlinks or submodules, no mode changes); no binary files; at
   most 20 files and 600 changed lines; ASCII-only added lines; no
   credential-shaped strings in the change or its commit messages; no merge
   commits. Changes to `package.json`, `package-lock.json`, other `scripts/`
   files (build, release) and `tsconfig`/`vitest` config pass but are listed
   as warnings in the PR body. Tests feed it crafted patches that hide forbidden changes behind
   rename/copy headers, mismatched `---`/`+++` paths, headerless hunks, quoted
   or spaced paths, CRLF sections and mode lines
   (`tests/main-guard-validate.test.ts`).
4. Only after that does it mint the App token, with only `contents: write`
   and `pull-requests: write`. It squashes the change into one commit authored
   by the App with a fixed message (the agent's author, dates and messages are
   dropped) and pushes only `refs/heads/fix/main-ci-<run id>`: never main,
   never a force push, never over an existing branch. The token goes in an
   HTTP header, not the URL. The App must never be granted the `workflows`
   permission; that keeps a push touching `.github/workflows/` impossible even
   if every check above failed.
5. All agent text (report, refusal reasons) is size-capped, secret-scanned,
   and posted with @mentions and closing keywords (including `owner/repo#N`,
   URL and `GH-N` forms, and HTML entities or comments that could re-form them)
   defused, so it can neither ping anyone nor close issues.
   The secret scan is pattern-based and best-effort; it is a second line
   behind keeping secrets away from the agent in the first place.
6. Claim and daily-cap markers only count when posted by
   `github-actions[bot]`, so a comment from anyone else cannot block or
   exhaust autofix.
7. Secrets live in GitHub Environments restricted to the `main` branch:
   `main-autofix` (`CLAUDE_CODE_OAUTH_TOKEN`) and `main-autofix-publish`
   (`AUTOFIX_APP_ID`, `AUTOFIX_APP_PRIVATE_KEY`). A workflow on any other
   branch, or from a fork, cannot read them.
8. Third-party actions are pinned by commit SHA; the Claude Code CLI version is
   pinned (`CLAUDE_CODE_VERSION`). Caps: one autofix at a time,
   `MAIN_AUTOFIX_MAX_PER_DAY` (default 3) dispatches per 24h, the per-run
   budget and turn limits above.

Residual risks, stated plainly:

- What reaches the agent is merged main code, its commit history (including
  squash-merge messages written by contributors in PR titles and bodies) and
  its CI logs (which include output from dependencies and the network). Text
  in any of these could try to mislead the agent.
- GitHub-hosted runners have open network egress and the agent can run shell
  commands, so a misled agent could try to send `CLAUDE_CODE_OAUTH_TOKEN`
  elsewhere. If that token is ever exposed, revoke it in your Claude account
  and set a new one.
- On Windows and macOS the agent runs as the runner user (no separate user).
  A misled agent there could leave a process or environment change behind for
  the job's later steps, e.g. to read the job's Actions runtime token during
  the artifact upload and write Actions cache entries on main. The publish
  gate still decides what is pushed, but a poisoned cache could affect later
  CI runs. Accepted for now; most failures route to Linux.
- Branch protection on main (pull requests and checks required, no force
  push, updates restricted to maintainers) is the backstop for everything
  else.

## Claim protocol (humans and other agents)

Before starting work on a red main, look for an open issue labelled `main-red`:

1. Label `autofix-in-progress` present -> the autofix agent owns it. Do not
   start a parallel fix. Watch the issue for its PR.
2. Issue has an assignee -> that person owns it. The workflow will not dispatch.
3. Neither -> to take it yourself, assign yourself to the issue first; that
   blocks further autofix dispatches. Link your PR with `Fixes #<issue>`.

To hand a claimed failure back to a human: close the autofix PR and assign the
issue. Closing the PR alone does not release the claim: a claim older than 3h
(`CLAIM_STALE_HOURS`) is treated as stale, and the next failure releases it and
may re-dispatch.

## Skip rules (no dispatch, reason commented on the issue)

1. Repo variable `MAIN_AUTOFIX` is `off` (any case; `false`, `no`, `0` and `disabled` also work).
2. main has moved past the failing sha (the newer run decides).
3. The issue is assigned, or a fresh (< 3h) `autofix-in-progress` claim exists.
4. An open PR from a `fix/main-ci-*` branch exists.
5. Daily cap reached: `MAIN_AUTOFIX_MAX_PER_DAY` (default 3) dispatches per 24h.

## One-time owner setup

1. Protect main with a branch ruleset (Settings -> Rules -> Rulesets, target
   `main`): require a pull request (0 approvals is fine for a single
   maintainer), require the `build-and-test (...)` checks, block force pushes
   and deletions, and turn on "Restrict updates" with only the maintainers
   (or the Repository admin role) on the bypass list. The autofix App must
   not be a bypass actor: it never merges, and with "Restrict updates" it
   cannot, even with a leaked key. If "Restrict updates" adds friction to
   your own merges, drop it; a leaked App key could then merge a CI-passing
   change, still never one under `.github/workflows/`.
2. GitHub App for the agent's PRs: create a dedicated App (or reuse the
   fleet's, docs/github-app-setup.md) with repository permissions Contents:
   write, Pull requests: write, Metadata: read, installed on this repository
   only. Never give it the Workflows permission.
3. Claude login token: run `claude setup-token` on your machine and copy the
   token it prints.
4. Environments (Settings -> Environments), each with "Deployment branches and
   tags" set to the `main` branch only:
   - `main-autofix`: secret `CLAUDE_CODE_OAUTH_TOKEN`;
   - `main-autofix-publish`: secrets `AUTOFIX_APP_ID`, `AUTOFIX_APP_PRIVATE_KEY`.
5. Repository variables: `MAIN_AUTOFIX_NOTIFY` (your GitHub login, for review
   requests and @mentions); optional `MAIN_AUTOFIX_MAX_PER_DAY`,
   `MAIN_AUTOFIX_MAX_USD`, `MAIN_AUTOFIX` (`off`, in any case, to disable; unset or any other value is on).
6. Keep secret scanning and push protection on (Settings -> Code security).

The labels `main-red`, `autofix-in-progress` and `needs-human` are created by
the workflow. Agent runs draw on the Claude plan behind the token; GitHub-hosted
runner minutes are free for public repositories.

## Disable

1. Soft: set repo variable `MAIN_AUTOFIX=off` (re-runs and issue tracking continue).
2. Hard: disable the "Main guard" workflow in the Actions tab, or delete the
   `CLAUDE_CODE_OAUTH_TOKEN` secret (the agent step then fails loudly and the
   issue is flagged `needs-human`).
