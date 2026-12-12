# Main CI autofix

When `CI - Build & Test` goes red on main, `.github/workflows/main-guard.yml`
reruns it once, then hands a persistent failure to a headless Claude Code agent
on a dedicated self-hosted runner (fleet-lin), which opens a fix PR. No human
tagging, no polling: it is driven by the `workflow_run` event.

## Flow

1. CI on main fails, attempt 1 -> `rerun` job reruns the failed jobs. Nothing else.
2. Rerun fails (attempt >= 2) -> `claim` job:
   a. opens a `main-red` issue (or comments on the open one);
   b. checks the skip rules below; if none apply, adds `autofix-in-progress`
      and posts a dispatch comment naming the run and branch.
3. `autofix` job on `[self-hosted, linux, apra-fleet-autofix]` checks out the
   failing main sha, creates `fix/main-ci-<run_id>`, and runs
   `claude -p` with `.github/autofix/prompt.md` (caps: 120 min wall clock,
   200 turns, `MAIN_AUTOFIX_MAX_USD` default 20; job timeout 150 min). The agent
   opens a PR with `Fixes #<issue>`; it never pushes to main or merges.
4. `release` job: if no PR was opened (agent failed, timed out, or judged the
   failure infrastructure), removes `autofix-in-progress` and says so on the issue.
5. CI on main succeeds (e.g. after the fix PR merges) -> `green` job closes
   open `main-red` issues and releases the claim.

Only main push runs of this repo are handled; PR, merge-queue and fork runs are
ignored, and only main's own head sha is ever checked out.

## Claim protocol (humans and other agents)

Before starting work on a red main, look for an open issue labelled `main-red`:

1. Label `autofix-in-progress` present -> the autofix agent owns it. Do not
   start a parallel fix. Watch the issue for its PR.
2. Issue has an assignee -> that person owns it. The workflow will not dispatch.
3. Neither -> to take it yourself, assign yourself to the issue first; that
   blocks further autofix dispatches. Link your PR with `Fixes #<issue>`.

To hand a claimed failure back to a human: close the autofix PR and assign the
issue. A claim older than 3h (`CLAIM_STALE_HOURS`) is treated as stale: the next
failure releases it and may re-dispatch.

## Skip rules (no dispatch, reason commented on the issue)

1. Repo variable `MAIN_AUTOFIX` is `off`.
2. main has moved past the failing sha (the newer run decides).
3. The issue is assigned, or a fresh (< 3h) `autofix-in-progress` claim exists.
4. An open PR from a `fix/main-ci-*` branch exists.
5. Daily cap reached: `MAIN_AUTOFIX_MAX_PER_DAY` (default 3) dispatches per 24h.

Only one `autofix` job runs at a time (`concurrency: main-autofix`, no cancel).

## One-time owner setup

1. GitHub App for the agent's identity. Either reuse the fleet's GitHub App
   (docs/github-app-setup.md) or create a dedicated one. It needs repository
   permissions Contents: write, Pull requests: write, Issues: write,
   Actions: read, Metadata: read, installed on this repo. Add repo secrets
   `AUTOFIX_APP_ID` and `AUTOFIX_APP_PRIVATE_KEY`.
2. Runner on fleet-lin: register a NEW runner for this repo (do not reuse the
   existing runners on that box), with labels `self-hosted,linux,apra-fleet-autofix`,
   in its own directory, e.g.
   `./config.sh --url https://github.com/<owner>/<repo> --token <reg token> --labels apra-fleet-autofix --name fleet-lin-autofix --work _work`.
   Run it as a user-level service (systemd `--user` unit running `run.sh`,
   plus `loginctl enable-linger <user>`), not with `svc.sh install`, which
   creates a system service.
3. Runner prerequisites on fleet-lin: `git`, `gh`, `node`/`npm` (repo's
   version), and the `claude` CLI on the service's PATH.
4. Claude auth: put `CLAUDE_CODE_OAUTH_TOKEN=...` in the new runner's `.env`
   file (the runner exports it into every job). The service does not read
   `~/.bashrc`. The preflight step fails loudly if it is missing.
5. Optional repo variables: `MAIN_AUTOFIX_MAX_PER_DAY`, `MAIN_AUTOFIX_MAX_USD`.

The labels `main-red` and `autofix-in-progress` are created by the workflow.

## Disable

1. Soft: set repo variable `MAIN_AUTOFIX=off` (reruns and issue tracking continue).
2. Hard: disable the "Main guard" workflow in the Actions tab, or stop the
   fleet-lin runner (dispatched jobs then queue and the claim goes stale).
