# Main CI autofix

When `CI - Build & Test` goes red on a push to main, or a watched nightly goes
red on its scheduled run on main, `.github/workflows/main-guard.yml` re-runs a
real failure once, then hands a persistent failure to a headless Claude Code
agent on a GitHub-hosted runner of the OS that failed. The agent proposes a
fix; a separate, audited job turns it into a PR. No human tagging, no polling,
no self-hosted runner: it is driven by the `workflow_run` event.

Watched nightlies (the `workflow_run.workflows` list in main-guard.yml):
`Regression - install/upgrade proof`, `Regression - nightly real-bd suite`
and `macOS Apple silicon - full lane nightly` (two independent jobs, the full
test lane and the installer build; each is judged by its own job name).

## Flow

1. `route` (`scripts/ci/main-guard-route.mjs`, tested in
   `tests/main-guard-route.test.ts`) reads the run's jobs and decides:
   - only macOS runner-capacity loss (a macOS job cancelled before any step
     ran, plus the `build-and-test (<os>)` aggregators it failed): do nothing.
     `macos-capacity-retry.yml` owns those re-runs, with the same definitions
     (`scripts/ci/capacity-retry.mjs`), so the two never both re-run a run.
     A nightly that stays red and would end here gets the red-streak alert (see
     "A nightly that stays red");
   - a first attempt of `Regression - install/upgrade proof` whose failed jobs
     all ran on macOS: do nothing; `regression-macos-retry.yml` re-runs it;
   - a nightly whose real failure also failed for real (same job name) in that
     workflow's previous scheduled run on main: dispatch at once;
   - a first real failure: re-run the failed jobs once (flakes);
   - the same jobs failed for real again: dispatch, on the GitHub-hosted runner
     label of a failed job, Linux first, then Windows, then macOS. Several
     failed OSes still get ONE agent and ONE PR; the PR's own CI checks
     Linux and Windows. macOS runs only after the merge: check a macOS fix on
     its branch first (`gh workflow run ci.yml --ref <branch>`).
2. `claim` finds the workflow's open `main-red` issue (or opens one) and
   comments on it, posts the streak alert if due, and checks the skip rules
   below; if none apply, adds `autofix-in-progress` and posts a dispatch
   comment naming the workflow, the run, the failed jobs and the runner.
   There is one open issue per workflow: `CI - Build & Test` keeps its
   `main CI red at <sha>` issue; a nightly gets `nightly red: <workflow name>`
   with the labels `main-red` and `nightly`. Issues are matched on a hidden
   marker in the body written by the workflow itself
   (`<!-- main-guard:workflow=<name> -->`), never on the title; a bot-opened
   `main-red` issue without any marker (from before the marker existed)
   counts as CI's.
3. `autofix` runs on that runner: checks out the base sha (the failing sha for
   a push failure; main's current head for a nightly, where the agent first
   confirms the failure still reproduces and otherwise gives up with "no
   longer reproduces"), collects the failed-job logs, and runs `claude -p`
   with `.github/autofix/prompt.md`
   (caps: 200 turns, `MAIN_AUTOFIX_MAX_USD` default 20, 125 min step, 150 min
   job). The agent commits locally and writes a verdict
   (`fixed` / `infrastructure` / `gave_up`) and a report. It cannot push or
   comment (see Safety model). The result is uploaded as a 3-day artifact.
4. `publish` applies a `fixed` patch to a fresh checkout of the base sha
   and validates what git applied with `scripts/ci/main-guard-validate.mjs`
   from the default branch (see Safety model). Only a passing change is
   re-committed as the App, pushed as `fix/main-ci-<run id>` and opened as a
   PR (`Fixes #<issue>`, root cause, what was verified), with a review request
   to `MAIN_AUTOFIX_NOTIFY`. Anything else (infrastructure, gave up, refused
   change, agent failure) becomes an issue comment that @mentions
   `MAIN_AUTOFIX_NOTIFY`, the `needs-human` label, and a released claim. The
   job summary of every run shows the verdict and the report.
   - Nightly fix PR: the `verify-nightly` job runs the failing workflow on the
     fix branch and comments the run link on the PR and the issue. It uses
     its own job-scoped `GITHUB_TOKEN` (`actions: write`, `issues: write`),
     not the App: `workflow_dispatch` is one of the two events a
     `GITHUB_TOKEN` can trigger that still create a run (GitHub Actions docs,
     "Triggering a workflow from a workflow"). The dispatch gate
     (`scripts/ci/main-guard-dispatch-gate.mjs`, tested in
     `tests/main-guard-dispatch-gate.test.ts`) fails closed. It dispatches
     only a workflow file on its allowlist (the three watched nightlies)
     whose DEFAULT-BRANCH copy parses with a YAML parser into a shape it
     fully recognises:
     - a `workflow_dispatch` trigger;
     - a top-level `permissions` mapping of only `read`/`none` scopes, and
       no job permissions beyond that;
     - every `runs-on` a label from the gate's exact list of GitHub-hosted
       labels (`HOSTED_LABELS`; a prefix such as `ubuntu-` is not enough,
       since a self-hosted runner can carry any custom label), a list of
       them, or `${{ matrix.<key> }}` whose every value is one;
     - no reusable workflow, no `environment`, no `id-token`;
     - no `secrets` (except `secrets.GITHUB_TOKEN`) or `vars` context
       anywhere in the file outside plain comments, checked on the raw text
       and on every decoded key and value (so YAML escapes such as
       `\u0073ecrets` or an escaped line break cannot hide one).
     Anything else, including a file that does not parse, is refused, and
     the comment gives the reason and the exact
     `gh workflow run <file> --repo <repo> --ref fix/main-ci-<run id>`
     command to run after reviewing the PR.
   - Workflow change: a fix whose ONLY changes are under
     `.github/workflows/`, and whose only refusal reason is that, is refused
     like any other forbidden path (the App can never push it). The
     needs-human comment then carries the applied diff (`main-guard-validate.mjs
     proposal`, secret-scanned, capped, in a code block) for a human to
     review and apply. A workflow change mixed with anything else gets the
     plain needs-human refusal, with no diff to apply. Tested in
     `tests/main-guard-validate.test.ts`.
5. The workflow succeeds on main (e.g. after the fix PR merges) -> `green`
   closes that workflow's open `main-red` issues (by marker) and removes the
   claim and `needs-human` labels. Other workflows' issues stay open.

Streak alert: when a nightly has failed 2 or more consecutive scheduled runs
on main and no fix PR for it is open, `claim` @mentions `MAIN_AUTOFIX_NOTIFY`
on its issue, once per issue (so once per streak; the issue closes on green),
unless the red-streak alert below already did.
The alert is posted before the skip rules, so it fires even when the dispatch
is skipped.

Only push runs (CI) and scheduled runs (nightlies) on main of this repo are
handled; PR, merge-queue, manual-dispatch and fork runs are ignored. The
agent and publish jobs check out only main's own commits; the one exception
is the nightly verification run, which runs the fix branch (see Residual
risks).

## When GitHub has no Mac

A macOS job that no runner picks up is cancelled before any step starts. That
is not a code failure: no agent is dispatched and no cap is used.

Recovery (`macos-capacity-retry.yml`): the macOS Apple silicon nightly is
re-run at once, and the regression nightly's first attempt by
`regression-macos-retry.yml`; both also re-run a `cancelled` run. A scheduled
sweep then tries again hours later, up to attempt 6, on the newest scheduled
run on main of each watched nightly. It re-runs only a run that concluded
`failure`, has been idle for 2h, is younger than 20h and lost jobs to capacity
and nothing else, and only while no run of that workflow on main is queued,
pending or running. A real failure is never re-run by the sweep: for a lost
job, the newest attempt in which it ran to a verdict decides. Where that was a
failure, the run stays red, and the red-streak alert names it once the nightly
has been red for 2 runs.

A job over its `timeout-minutes` concludes `cancelled`, as does a job a person
cancels, so a job cancelled after it started counts as a failure.

A re-run may still be going when the next night starts. Scheduled regression
runs do not cancel one another, so the new night waits for it. The wait has no
single bound: GitHub lets each queued job wait up to 24h, and a run can queue
for more than one job. Only one run waits per group: a further one replaces it.
A manual run on main still cancels what is running there.

See "A nightly that stays red" for the alert.

A real failure that first shows at attempt 3 or later (after capacity re-runs)
is dispatched without a flake re-run.

## A nightly that stays red

A nightly red for 2 or more consecutive scheduled runs on main is meant to end
in an autofix dispatch or one visible alert, whatever the mix of causes. Limits:

- an API error in main-guard fails that main-guard run and posts nothing, so
  the alert can wait for the nightly's next run (a night);
- while an autofix PR is open, a new dispatch is skipped with an issue comment
  that mentions no one;
- if someone closes the alerted issue by hand, the streak stays muted: no new
  issue and no new mention until a green run ends it.

`red-alert` (main-guard.yml) covers the runs that would otherwise end in
nothing: capacity loss, a run with no failed job, and a run that concluded
other than `failure` (`cancelled`, which is also what a job over its time
limit gets), which main-guard and the sweep
never re-run or dispatch (the immediate macOS retries may re-run a `cancelled`
one). It waits while an immediate re-run of the attempt is pending, but
not for the sweep's later ones. The nightly's one `main-red` + `nightly`
issue (opened if needed) gets a comment that @mentions
`MAIN_AUTOFIX_NOTIFY` and lists:

- jobs that got no Mac (in a cancelled run: were cancelled before starting),
  and the first run each missed;
- macOS jobs skipped because a job they need did not run;
- jobs that failed in their steps and whose re-run then got no Mac (job,
  attempt, link), stated as not disproved;
- other unsuccessful jobs, and earlier runs of the streak whose failures were
  not a shortage.

There is one such comment per streak; later attempts and nights edit it. It and
the streak alert of `claim` count for each other, so a streak mentions you once.

## What needs you

| Outcome | Where you see it | Your action |
|---|---|---|
| Fixed | PR with root cause, review requested from you | Review and merge (the agent never merges) |
| Infrastructure | Issue comment @mentioning you, `needs-human` | Fix the infrastructure, re-run CI |
| Gave up / refused patch / agent failed | Issue comment @mentioning you, `needs-human` | Assign yourself and fix it |
| Fixed, nightly | PR plus a comment with the nightly's run on the fix branch (or the command to start it) | Check that run, then review and merge |
| Fix needs a workflow change | Issue comment with the proposed diff, @mentioning you, `needs-human` | Review the diff and apply it yourself |
| Nightly red 2+ nights, no fix PR | Issue comment @mentioning you, once per streak | Look at the issue |
| Skipped (cap, open fix PR, assigned, main moved, newer green nightly) | Issue comment with the reason | Depends on the reason |
| Only macOS capacity loss, one night (or CI) | Nothing from main-guard | None (`macos-capacity-retry.yml` re-runs) |
| Nightly red 2+ scheduled runs, nothing dispatched | Issue comment @mentioning you, once per streak | Read the list; check any job that failed before its re-run was lost |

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
   and `pull-requests: write`, and squashes the change into one commit authored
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
6. Claim, daily-cap, streak-alert and red-alert markers, and the issues themselves, only
   count when posted by `github-actions[bot]`, so a comment or issue from
   anyone else cannot block or exhaust autofix.
7. Secrets live in GitHub Environments restricted to the `main` branch:
   `main-autofix` (`CLAUDE_CODE_OAUTH_TOKEN`) and `main-autofix-publish`
   (`AUTOFIX_APP_ID`, `AUTOFIX_APP_PRIVATE_KEY`). A workflow on any other
   branch, or from a fork, cannot read them.
8. Third-party actions are pinned by commit SHA; the Claude Code CLI version is
   pinned (`CLAUDE_CODE_VERSION`). Caps: one autofix at a time,
   `MAIN_AUTOFIX_MAX_PER_DAY` (default 3) CI dispatches and
   `MAIN_AUTOFIX_NIGHTLY_MAX_PER_DAY` (default 2) nightly dispatches per 24h,
   the per-run budget and turn limits above.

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
- The nightly verification run (`verify-nightly`) executes the fix branch's
  agent-written, gate-passed but unreviewed code with that nightly's own
  token and runners. The dispatch gate fails closed (allowlisted files only,
  parsed and checked against a recognised read-only, GitHub-hosted, secret-
  and vars-free shape), so what is left is a read-only `GITHUB_TOKEN` on a
  GitHub-hosted runner, its open network egress, and the fix branch's own
  copies of local composite actions and scripts, which the run executes
  like any other fix-branch code. Adding a secret, a write scope, an
  environment or a custom runner label to a nightly, or a new nightly that
  is not on the allowlist, turns its automatic verification off, not on;
  the PR and issue then get the reason and the command to run by hand.
- The gate reads the default-branch copy of the workflow. The run itself
  uses the fix branch's copy, which can differ only through a change the
  publish gate already refuses (`.github/` is forbidden there).
- Branch protection on main (pull requests and checks required, no force
  push, updates restricted to maintainers) is the backstop for everything
  else.

## Claim protocol (humans and other agents)

Before starting work on a red main or a red nightly, look for the open issue
labelled `main-red` for that workflow (nightlies: title `nightly red: <name>`,
label `nightly`). Each workflow's issue is claimed on its own:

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
2. Push failure: main has moved past the failing sha (the newer run decides).
   Nightly: a newer run of the same workflow on main has already succeeded
   (main moving on alone does not skip a nightly; the agent works from current
   main instead).
3. The workflow's issue is assigned, or a fresh (< 3h) `autofix-in-progress`
   claim exists on it.
4. An open PR from a `fix/main-ci-<run id>` branch exists for the same
   workflow (the run id in the branch name says which workflow it fixes; a
   branch whose run cannot be read blocks every workflow).
5. Daily cap reached: `MAIN_AUTOFIX_MAX_PER_DAY` (default 3) CI dispatches, or
   `MAIN_AUTOFIX_NIGHTLY_MAX_PER_DAY` (default 2) nightly dispatches, per 24h.
   The dispatch marker's `kind=push|nightly` field tells them apart; markers
   without it count as CI.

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
   only. Never give it the Workflows or Actions permission.
3. Claude login token: run `claude setup-token` on your machine and copy the
   token it prints.
4. Environments (Settings -> Environments), each with "Deployment branches and
   tags" set to the `main` branch only:
   - `main-autofix`: secret `CLAUDE_CODE_OAUTH_TOKEN`;
   - `main-autofix-publish`: secrets `AUTOFIX_APP_ID`, `AUTOFIX_APP_PRIVATE_KEY`.
5. Repository variables: `MAIN_AUTOFIX_NOTIFY` (your GitHub login, for review
   requests and @mentions); optional `MAIN_AUTOFIX_MAX_PER_DAY`,
   `MAIN_AUTOFIX_NIGHTLY_MAX_PER_DAY`, `MAIN_AUTOFIX_MAX_USD`, `MAIN_AUTOFIX` (`off`, in any case, to disable; unset or any other value is on).
6. Keep secret scanning and push protection on (Settings -> Code security).

The labels `main-red`, `nightly`, `autofix-in-progress` and `needs-human` are created by
the workflow. Agent runs draw on the Claude plan behind the token; GitHub-hosted
runner minutes are free for public repositories.

## Disable

1. Soft: set repo variable `MAIN_AUTOFIX=off` (re-runs and issue tracking continue).
2. Hard: disable the "Main guard" workflow in the Actions tab, or delete the
   `CLAUDE_CODE_OAUTH_TOKEN` secret (the agent step then fails loudly and the
   issue is flagged `needs-human`).
