# fleet-sprint: What It Does, What You Bring, and How You Watch It Work

*A first-look guide for teams that have a git repo, a backlog in Azure DevOps or
GitHub Issues, and Claude Code already working -- and have never touched
apra-fleet.*

**Contents**

1. [What fleet-sprint does](#1-what-fleet-sprint-does)
2. [What you need before you start](#2-what-you-need-before-you-start)
3. [How do I run it](#3-how-do-i-run-it)
4. [How do I know what's happening](#4-how-do-i-know-whats-happening)
5. [How do architecture decisions and conventions get communicated](#5-how-do-architecture-decisions-and-conventions-get-communicated)
6. [What fleet-sprint actually does for you vs. what you still own](#6-what-fleet-sprint-actually-does-for-you-vs-what-you-still-own)

---

## 1. What fleet-sprint does

fleet-sprint is a program that runs a full development cycle on your codebase
without a person driving each step. You give it a scoped batch of work (a set of
issues with clear acceptance criteria), a git branch to work on, and at least one
registered machine running an AI coding agent. It then runs, in a loop, until the
work is done or it hits a limit you set:

1. **Plan.** An AI "planner" reads your issues and breaks them into small,
   concrete tasks -- each with written acceptance criteria and an explicit
   dependency order. A second AI ("plan-reviewer") checks that plan for coverage,
   task size, and testability before anything is built. The plan is not a
   document; it is written directly into the issue tracker, so every later step
   reads the same source of truth.
2. **Develop and review.** An AI "doer" implements the tasks -- real code, real
   commits on your branch, one commit per task. After each round, a separate AI
   "reviewer" diffs the branch against the acceptance criteria and either
   approves or sends specific tasks back with reasons. The reviewer can reopen
   tasks; the engine (deterministic code, not an AI) applies every state change,
   so nothing is closed on an AI's say-so alone.
3. **Deploy and integration-test** (only if you provide the runbooks -- see
   Section 2). A "deployer" follows your written deploy instructions to stand the
   software up, and an "integration test runner" follows your written test
   playbook to verify features end-to-end against the running software. Features
   are only marked done on passing evidence; failures become new bug issues that
   feed the next cycle.
4. **Evaluate.** The engine looks at real issue-tracker state and decides: done,
   or run another cycle (up to a ceiling you set, default 5).

When the loop ends, a finalization pass runs: a reviewer renders an
evidence-based **PASS or FAIL verdict** for the whole sprint, a "harvester"
writes durable documentation and the sprint analysis, an optional
once-per-sprint regression pass runs your regression playbook, and the engine
pushes the branch and **opens a pull request** whose title and body state the
verdict plainly, with a cost breakdown. If the branch already has an open PR
(a relaunch, or a PR a human opened), the sprint updates it instead of opening
a second one, on GitHub, Bitbucket and Azure DevOps alike, and changes only
what fleet owns:

- Fleet owns only its engine-marked block of the description (between the
  hidden `<!-- fleet-sprint:pr-block v1 -->` and
  `<!-- /fleet-sprint:pr-block v1 -->` markers). Each sprint end replaces that
  block with the latest verdict and a short run history of earlier runs; text
  outside it is kept exactly as written, and a human-written description with
  no block keeps all its text with the block appended below it.
- A title fleet wrote is updated to the latest verdict; a human-written title
  is never changed. An aborted run's `[ABORTED]` status goes into the block.
- Fleet text that does not fit the provider's description limit (small on
  Bitbucket and Azure DevOps) is posted as engine-marked PR comments that the
  block links to; nothing is truncated away, and a relaunch updates those
  comments in place. Text outside the block is never cut to make room: when
  it leaves too little room, the block shrinks to the verdict and the link to
  the comments, and when not even that fits the description is left as it is
  and all fleet text goes to the comments.

It never merges the PR -- that is always a human decision.

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="../assets/marketing/fleet-sprint-pipeline-dark.svg">
  <img src="../assets/marketing/fleet-sprint-pipeline-light.svg" alt="One fleet-sprint run end to end: your inputs feed a plan, develop, deploy, integration test cycle that loops until the goal is met or max cycles is reached, then emits a final verdict, a regression pass, a harvest of docs and cost, and a pushed branch with an open pull request.">
</picture>

Concretely, after a run finishes, here is what has changed in your world:

- Your repo has a new branch with a series of reviewed commits and an open PR
  against the base branch you chose.
- Your issue tracker (beads -- see Section 2) has the sprint's issues decomposed,
  worked, and closed-with-evidence or left open with filed bugs explaining why.
- A sprint analysis document is written to the harvester member's working
  tree (`docs/sprint-analysis-<branch>-<hash>.md`: `/` in the branch name
  becomes `-`, plus an 8-character hash) but never committed -- the engine
  lists `docs/sprint-analysis-*.md` in that clone's `.git/info/exclude` so it
  never shows as a local change -- and the run's raw log is retained on
  disk. No `CHANGELOG.md` entry is written; the cost breakdown is in the PR body.

What it is *not*: it does not invent product scope (the planner is explicitly
forbidden from adding work beyond the issues you gave it), it does not merge its
own PRs, and it does not know how to deploy or verify your software unless you
write down how (Section 2).

---

## 2. What you need before you start

This is the honest part. fleet-sprint automates execution; it does not automate
knowing your project. Four things are yours to build first, and none of them are
generated for you.

### 2.1 Your Azure DevOps / GitHub Issues epics need equivalents in beads

fleet-sprint tracks all work in **beads** (`bd`), a git-friendly issue tracker:
the data lives in your repo clone and syncs through your existing git remote, no
extra server. That is where the sprint's plan gets written, where acceptance
criteria live, and where closure evidence is recorded. For this guide, that is
all you need to know about beads internals.

Before a sprint can run, the work in scope must exist there: one epic bead as the
sprint root, with the in-scope features/stories as its children (created or
linked with `--parent` -- the engine resolves a sprint's scope by following
parent links from the root id you launch with).

Getting your backlog in is better than we expected: beads ships native
integrations for **both** Azure DevOps and GitHub Issues, built on a common sync
engine.

**Azure DevOps.** `bd ado sync --pull-only` bulk-pulls work items from an
AzDevOps org/project, `bd ado pull` fetches specific items. Configured via
`bd config` or env vars: organization, project, PAT.

**GitHub Issues.** `bd github sync` synchronizes issues, and it is
**bidirectional by default** -- it pulls new/updated issues from GitHub into
beads *and* pushes local beads issues back to GitHub. Constrain the direction
explicitly until you know you want two-way traffic:

```bash
bd config set github.token  "$GITHUB_TOKEN"   # or env: GITHUB_TOKEN
bd config set github.owner  "your-org"        # or env: GITHUB_OWNER
bd config set github.repo   "your-repo"       # or env: GITHUB_REPO

bd github sync --pull-only        # GitHub -> beads only (start here)
bd github sync --dry-run          # show what would sync, change nothing
bd github pull  <refs...>         # fetch specific issues
bd github status                  # current config + sync status
```

Useful flags on `bd github sync`: `--issues` (comma-separated bead ids) and
`--parent` (limit a push to one bead and its descendants) to scope a sync, and
`--prefer-newer` (the default), `--prefer-github` or `--prefer-local` to settle
conflicts. GitHub Enterprise is supported via `github.url` / `GITHUB_API_URL`.

For anything else, the generic `bd import` accepts JSONL on a file or stdin
(`title` is the only required field; `external_ref` / `source_system` carry
cross-system ids). All of the above was checked against the installed `bd` CLI
(`bd github --help`, `bd github sync --help`, `bd ado --help`, `bd import --help`)
and the beads documentation.

Two honest caveats.

1. This is upstream **beads** functionality, not something apra-fleet adds or
   wraps -- apra-fleet knows Azure DevOps and GitHub only as git hosts (credential
   provisioning for push/PR). Validate the sync against your own org before
   relying on it, and prefer `--pull-only` / `--dry-run` on the first run, since
   `bd github sync` will otherwise push your beads back into GitHub.
2. An imported work item is not automatically sprint-ready: most AzDevOps and
   GitHub issues lack the concrete acceptance criteria every sprint role depends
   on -- the planner decomposes from them, the doer is instructed to *skip* beads
   without them rather than guess, and the reviewer diffs against them.

So the real work is curation, not transcription: parent the in-scope items under
one root and write down what "done" looks like for each. One epic with 3-8
well-described children is enough for a first sprint.

### 2.2 Write `deploy.md` -- fleet-sprint cannot write it for you

`deploy.md` lives at your repo root and is a literal runbook: the deployer agent
reads it and executes it, command by command. Its contract (from the deployer's
own role definition):

- `## Deploy` -- the commands to deploy/stand up the software, in order.
- `## Smoke test` -- one command; exit code 0 means healthy.
- `## Permissions` (optional but recommended) -- the command prefixes the agent
  needs allowed in its CLI permission settings. The deployer checks this *before
  running anything* and stops with a clear report if your allowlist is missing
  entries, rather than failing mid-deploy.
- `## Teardown` (optional, recommended; the sprint warns at start when it is
  missing) -- how to stop what a deploy started. The sprint engine itself runs
  it on the deployer's member, in its work folder, with a time limit: after
  every integration test (passed, failed or skipped), right after a deploy that
  failed, before the next deploy when an earlier teardown failed, and before a
  sprint reports its end (also after a stop). It is never run by an AI role and
  never taken from the sprint branch: the engine reads it from `deploy.md` on
  the base branch when the sprint starts. The scripts its commands call come
  from the member's checkout, so a script the sprint changed runs as changed.
  Write it as:
  1. one or more fenced code blocks, one command per line. Each line runs as
     its own command, so a `cd` or a variable set on one line does not carry
     over to the next, and a command split over lines is refused (put it on
     one line or in a script). The block is chosen by the member's shell: a block
     tagged `sh` / `bash` runs only on a member whose shell is POSIX (Linux,
     macOS, and Windows with Git Bash); a block tagged `powershell` / `pwsh`
     only on a PowerShell member; an untagged block in any shell (for one
     cross-platform command such as `node scripts/server.mjs stop`). A member
     with no matching block, or whose shell cannot be read, runs nothing: the
     sprint warns (naming member and shell) and the deploy and test roles keep
     their own teardown instructions. Each command (and the check) has a
     time limit of 120 s in all and 60 s without output; after a stop the
     whole teardown gets 30 s.
  2. a `Check:` line (or `Check (sh):` / `Check (powershell):`) outside the
     blocks. It has two forms: a command in backticks, or a command in
     backticks, the word `prints`, and the text its standard output must
     contain, also in backticks (`**Check:**` in bold is fine). Text on
     standard error does not count. Write one Check line per shell; a
     `Check (sh):` or `Check (powershell):` line replaces the plain one on that
     shell.

  The commands run exactly as they stand. `deploy.md`, its Teardown included,
  must also work when you run it by hand without a sprint, so its commands find
  what they stop by themselves: by a file the deploy wrote in its work folder, or
  by a name only this project uses. Every sprint on a machine shares a fixed
  name, so one sprint's Teardown can then stop another's instance.

  The engine reads this section more strictly than a Markdown viewer, so a
  line runs only when every reader sees it as a command:
  1. Only a code fence that starts at the very start of a line (no indent) at
     the section's top level runs. A fence that is indented (even 1-3
     spaces, or a tab), quoted (`> `), in a list item, or inside another
     fence makes the Teardown not runnable. So does any line that starts with
     an HTML tag (`<details>`, `<pre>`): write the Teardown without HTML.
  2. HTML comments (`<!-- ... -->`) are removed first: a block you commented
     out never runs. A comment that is never closed, that hides a heading, or
     a comment marker in inline code makes the Teardown not runnable.
  3. A `Check:` line counts only at the start of a line (a `-` bullet is
     fine). A Check line that is quoted, indented as code, in a numbered list
     or inside a fence makes the Teardown not runnable, and so does a Check
     line with `---` or `===` right under it (that makes it a heading). So
     does any other wording after the command (`does not print`, a note), two
     backticks in a row, and a second Check line for the same shell.
  4. The section ends at the next level-1 or level-2 heading, written with
     `#`/`##` or as a text line underlined with `===` or `---`. A second
     Teardown heading in `deploy.md` makes the Teardown not runnable, and so
     do a `---` right under a list item or a quote (put a blank line between
     them) and a Teardown heading that is inside a code fence. To be sure
     where the section ends, the same goes for a `##` line inside a block, a
     heading without a space after the `#`, and code fences anywhere in
     `deploy.md` that do not pair up.
  5. A fence that is never closed, a Check line whose command is not in
     backticks, or an expected text written without backticks also makes it
     not runnable. A fence's language is the first word of its info string
     (`` ```sh title=stop `` is an `sh` block).
  6. A line that is only part of a command makes it not runnable: one that
     ends in `\`, a PowerShell backtick, `|`, `&&` or `||`, or leaves a quote,
     a bracket, an `if` or a loop open, a here-document, and a PowerShell
     `<#` comment.

  When the Teardown is not runnable nothing in it runs, and the warning names
  the line (counted from the line after the Teardown heading). When
  `deploy.md` has a `Check:` line, a passed sprint then ends as
  `success-with-warnings` and says why: for a line it does not understand,
  blocks with a tag it does not know (`cmd`, `bat`), or a heading such as
  `### Teardown` or `## Teardown (notes)`. Without a `Check:` line (a Teardown
  in prose, say) the sprint log says once that the engine does not run it, the
  roles follow it as before, and the result does not change. No block for the
  member's shell, and a `deploy.md` that could not be read at the start, are
  always warnings in the result.

  ````markdown
  ## Teardown
  ```
  node scripts/server.mjs stop
  ```
  Check: `node scripts/server.mjs status` prints `stopped`
  ````

  The teardown passed when every command exited 0 and the check passed. With
  an expected text, the text decides: the check passes when its standard output
  contains it, whatever its exit code, so a probe that fails once nothing runs
  is fine (`` Check: `curl -s -o /dev/null -w %{http_code} http://localhost:3001/health` prints `000` ``).
  Without an expected text, the check passes when it exits 0. A check that
  times out or cannot run never passes. A failed teardown is reported
  as a sprint warning, and a passed sprint then ends as
  `success-with-warnings` (the pull request names the member and the failed
  step; command output stays in the sprint log and result); the next deploy on that
  member runs the teardown first and is not started if it fails again. When a
  deploy fails with nothing left to develop and the teardown after it passed,
  the deploy and the integration test run once more in the same cycle; if that
  deploy fails too, the sprint ends as not passed, naming the deploy failure,
  and the work stays on its branch. Rules:
  stopping nothing must succeed (running it twice, or with nothing up, must
  exit 0); stop what the
  deploy started (a pid file or the project's own stop script), never
  "whatever listens on port X", which on a shared machine may be someone
  else's program. A Teardown without commands or without a Check line is not
  run ("teardown is not runnable: write commands and a Check line").
  Before each deploy the engine notes, in the fleet data directory, that an
  instance of this repository may be up on that member (member, repository,
  sprint, base commit; never command text). A note left by a sprint that
  crashed is acted on by the next sprint of the same repository on that
  member: it re-reads `deploy.md` at the noted base commit and runs that
  Teardown, and when that one fails or cannot run there, the current Teardown
  of the base branch once. So a Teardown you fixed also clears what the broken
  one left; the sprint result then still warns that the old instance may be up
  and how to check it, because the current Teardown may stop something else.
  When the noted commit is not on the base branch it runs nothing
  and reports the leftover instance. If the teardown runs and fails, deploys of
  this repository on that member are not started until it passes or you stop
  the instance and remove the note (the warning in the sprint result names its
  file). Deploys are held back only where the current Teardown can run on that
  member; otherwise the leftover instance is only reported and the deploy goes
  ahead.
- A sandbox / isolated test-deploy mode (optional) -- if `deploy.md` distinguishes
  one from its production deploy, sprint-dispatched deploys (always for
  integration/regression testing) use it and leave the instance running for the
  test phase; the `## Teardown` above stops it afterwards (without one, your
  test playbooks own its teardown). Every phase's dispatch prompt carries the
  sprint's own `sprintId` line, so a runbook can key the instance's location
  on it. A Teardown gets no such line: let the deploy write that location to a
  file the Teardown reads.

Write every step as plain commands. Recent Claude Code CLIs in headless mode
refuse shell `for`/`while` loops and `$(...)` command substitution even when each
inner command is allowed, and every sprint role is told not to write them. If a
step needs that logic, put it in a script in your repo and call the script.

The deployer is explicitly forbidden from improvising: if `deploy.md` is absent,
the deploy and integration-test phases are **skipped cleanly** -- the sprint still
runs, but nothing gets verified against a running system. If a step fails, it
stops and reports the exact command and output; it never "works around" your
deploy process.

Why you must write it: fleet-sprint has no idea whether your app is a Docker
compose stack, an IIS site, a Kubernetes deployment, or `npm start` -- and
guessing at deployment is exactly the class of action you do not want an
autonomous agent doing. Minimum viable version: the commands you already run by
hand to start the app locally, plus one curl or CLI call that proves it is up.

### 2.3 Write an integration test playbook and a regression test playbook

These are **instruction files a human writes**, not test code. They tell the
test-runner agents how to verify the software works. If you have zero automated
tests today -- which is our assumption about you -- that is workable: a playbook
can start life as written-down manual verification steps (commands to run,
outputs to check), and grow more automated over time.

**`integ-test-playbook.md`** (repo root) -- read every cycle by the integration
test runner after a successful deploy. It describes how to exercise the deployed
software and how to judge pass/fail. The runner closes a feature only when its
tests pass, files a bug bead (with expected vs actual, output, and repro steps)
when they fail, and never writes or fixes code itself. Note the division of
labor: per-feature *test code* is written during the sprint by the doer (the
planner creates a `[test]` task for every feature); the playbook is the stable,
environment-level "how do we run and verify things here" document. Minimum viable
version: a `## Permissions` section, how to reach the deployed app
(URL/port/paths), and how to run and interpret whatever checks exist -- even if
that is three curl commands and what their responses should contain.

**`regression-test-playbook.md`** (repo root) -- run **once per sprint**, near the
end, by a separate regression runner. The playbook decides its own structure:
the runner runs every part it defines, in its order, and reports each part under
the playbook's own name for it. `## Setup` and `## Teardown` are optional; a
`## Teardown` always runs, pass or fail, and a failed `## Setup` skips only the
parts that depend on it. Its job is
proving *existing* functionality still works. Two honest softeners for a team
starting from zero: (a) its result is explicitly informational -- it never gates
the sprint's PASS/FAIL verdict; failures are filed as standalone "carry-over"
bugs for a future sprint; and (b) if the file is absent, the phase is skipped with
a warning. You can also skip it for one sprint on purpose
(`"phases": {"regression": "skip"}` on the launch request); the skip is logged
and stated in the PR body. So you can defer this one -- but a sprint with no regression pass has
no systematic check that it didn't break what already worked, and with no unit
tests either, your only safety nets are the reviewer's diff reading and your own
PR review. Plan to add it by your second or third sprint.

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="../assets/marketing/who-writes-what-dark.svg">
  <img src="../assets/marketing/who-writes-what-light.svg" alt="Who writes what in a fleet-sprint: seven human-authored artifacts on the left feed the seven automated sprint phases on the right, so no phase runs on nothing.">
</picture>

### 2.4 Register at least one fleet member

A **member** is a real machine (or just a separate folder on your machine) with a
provider CLI -- for you, Claude Code -- and a working directory containing a clone
of your repo. The fleet server dispatches all agent work to members.

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="../assets/marketing/fleet-topology-dark.svg">
  <img src="../assets/marketing/fleet-topology-light.svg" alt="apra-fleet topology: a control plane dispatching agent work to registered members across machines and providers.">
</picture>

fleet-sprint ships inside the `@apralabs/apra-fleet` package. It needs a system
Node.js 22.16+ and npm on PATH; the installer checks this first and stops,
changing nothing, if either is missing. Install it from npm:

```bash
npm install -g @apralabs/apra-fleet
apra-fleet install    # installs for Claude Code (default)
apra-fleet start      # npm install registers no OS service: start the server
```

Alternatively, download the standalone installer for your platform from
[GitHub Releases](https://github.com/Apra-Labs/apra-fleet/releases)
(`apra-fleet-installer-darwin-arm64`, `apra-fleet-installer-darwin-x64`,
`apra-fleet-installer-linux-x64`, `apra-fleet-installer-linux-arm64`,
`apra-fleet-installer-win-x64.exe`; per-OS
download commands in [docs/install.md](install.md#quick-install)) and run it --
installation is the default action, and it registers and starts a user-level
service, with the `apra-fleet` binary in `~/.apra-fleet/bin` (not added to
PATH; PowerShell: `& "$HOME\.apra-fleet\bin\apra-fleet.exe" status`). Either way,
fleet-sprint is installed into `~/.apra-fleet/workflows/fleet-sprint`.

Every member a sprint uses needs `bd` (beads) runnable in its work folder; the
install provides it (it needs npm on that machine). A member without `bd` fails
the sprint's preflight before any work is dispatched, with an error naming the
member and the fix.

Then load the fleet MCP server in Claude Code (`/mcp`) and register members
conversationally -- registration is driven through your agent in plain language,
e.g. "Register a local member called `dev1`, work folder `C:\work\myapp`."
Registration validates connectivity and that the CLI is present; remote machines
work over SSH, with passwords collected out-of-band (never typed into the chat).

One member is enough to start, and a single-member sprint avoids the multi-clone
topology questions entirely. You will also want git credentials provisioned for
the member so it can push the branch and open the PR -- apra-fleet's
`provision_vcs_auth` supports **GitHub**, Bitbucket (an API token stored as the
FIXED, non-configurable fleet secret `bitbucket_api_token`; no email needed, git
uses the fixed user `x-bitbucket-api-token-auth`), and **Azure DevOps** (org URL
+ PAT), so a GitHub- or AzDevOps-hosted git repo is fully supported. For a
GitHub repo, opening the PR needs a GitHub App configured on the fleet
(`setup_git_app`, see
[GitHub App setup](https://github.com/Apra-Labs/apra-fleet/blob/main/docs/github-app-setup.md))
or, with no App configured, a PAT deployed on the member with
[these permissions](https://github.com/Apra-Labs/apra-fleet/blob/main/docs/github-app-setup.md#personal-access-token-instead-of-an-app);
otherwise the sprint pushes the branch and logs `[Publish PR Skipped]`.

For a Bitbucket or Azure DevOps member, the sprint's VCS preflight judges the
exact credential the sprint will use -- the fleet-written, provider-labelled git
credential helper -- by whether it works, on two channels:

- **git channel**: `git ls-remote origin HEAD` through *only* that labelled
  helper (the host's helper chain is reset, so a system credential manager or a
  global store cannot answer for a broken fleet helper), non-interactive.
- **PR channel**: a REST call with that same credential through
  `vcs_credential_exec` (Bitbucket: `GET .../pullrequests?pagelen=1`; Azure
  DevOps: `GET .../_apis/git/repositories/<repo>`).

A failure is reported once, at preflight time, as an
`ERROR vcs_credential_probe_failed` line that names the failed channel and the
cause (for an HTTP refusal: what the provider reported, e.g. the Bitbucket
credential type and required/granted scopes, or the Azure DevOps PAT secret
name) and the exact `provision_vcs_auth ...` command to fix it. "No PR will be
opened" is predicted only when the PR channel fails. A helper username other
than the provider's preferred one (for example the account login a helper
written by an earlier `provision_vcs_auth` carries, where Bitbucket now uses
`x-bitbucket-api-token-auth`) is one `WARN` line -- the credential works;
re-provision to normalise it -- never an error. A remote member gets one
automatic re-provision followed by a re-probe. A local member is never
re-provisioned automatically, so the host operator's own credential is never
touched: run the command yourself (it writes a fleet-owned per-member helper
that only fleet dispatches use). The sprint keeps going without stopping at
launch; when the PR channel failed, no PR is opened and the final status
reports the skipped PR.

### 2.5 Scale sideways: one member per sprint, several sprints at once

The way to get more work done in parallel is **more sprints, not more agents
inside one sprint**. Register several members and run a separate sprint on each --
one member, one branch, one slice of the backlog per sprint. Three members
running three independent sprints is a configuration that gets real daily use.

The supervisor is built for exactly this: it holds a reservation ledger over
members and issue scopes, refuses a launch whose member or issue scope collides
with an already-running sprint (HTTP 409 naming the conflict), and shows a member
as *reserved* in the launch form while it is busy. Each sprint gets its own
branch, its own PR, and its own dashboard, so the runs stay independent all the
way to review.

Assigning several doers to a *single* sprint is a different thing, and an untested
one -- the launch form will let you tick several members for one sprint, but that
configuration has not been exercised in practice, so treat it as experimental.
Start with one member per sprint and add sprints, not doers.

### 2.6 Prepare the member before your first sprint

A fleet member is a folder you already use for day-to-day development.
fleet-sprint assumes its environment works -- compilers, SDKs, package managers,
services -- and does not guess which tools your project needs.

To prepare it, do one interactive dry run before the first sprint on a member:
ask Claude to deploy the project on that member in the deployer role (following
your `deploy.md`), or to run the integration tests in the integration test runner
role (following `integ-test-playbook.md`). This runs the real toolchain; Claude
usually fixes the environment or tells you exactly what to install. Environment
setup belongs to these roles, not to sprint doers, which stay inside the repo's
working copy. On Windows, an installer that needs admin rights shows a UAC prompt
for you to approve.

**Manual edits.** Commit any manual change in the member's folder before the next
sprint, ideally with a short note in the relevant bead. If uncommitted changes
block the sprint from checking out its branch, the sprint saves all of the
folder's uncommitted changes (untracked files included, not only the blocking
ones) into a git stash named
`fleet-sprint[<branch>] auto-stash of orphaned WIP blocking branch ensure` and
continues. (On a multi-member launch, a member with any uncommitted changes has
them stashed as `fleet-sprint[<branch>] auto-stash of uncommitted work before
launch alignment`.) A folder left with unmerged (conflicted) files gets a WARN
line and has all its changes stashed, conflict markers kept, as
`fleet-sprint[<branch>] auto-stash of unmerged (conflicted) files before branch
ensure` (`... before launch alignment` on a multi-member launch); any
in-progress merge, rebase or cherry-pick is cleared. If nothing blocks the
checkout, your changes stay in the working tree. Run `git stash list` in that
folder to find stashed work.

Future direction: [projects declaring their environment needs](https://github.com/Apra-Labs/apra-fleet/discussions/770).

### 2.7 Optional: write `requirements.md` -- standing rules every role applies

**`requirements.md`** (repo root) holds the rules your project wants every sprint
to meet, under three well-known sections. Each section is optional, and so is the
file. You own what the sections say; the role contracts own how each role uses
them, so a section can add criteria but never changes what a role returns to the
engine.

| Section | Planner | Plan reviewer | Doer | Reviewer and final review |
| --- | --- | --- | --- | --- |
| `## Security` | writes acceptance criteria that make each applicable requirement checkable, including a test that the unsafe case is rejected | rejects a task that falls under a requirement but has no criterion for it | implements to it | reopens a bead (final review: FAIL or reopen) when a change breaks it |
| `## Quality bar` | uses its wording in criteria | -- | implements to it | blocks only on what it calls blocking; anything it calls a preference is a note, never a reopen |
| `## Constraints` | orders and groups tasks so each constraint holds | rejects a plan that breaks one | stops with NEEDS-DECISION rather than break one | -- |

Every role reads the file from the **base branch** (`git show
origin/<base>:requirements.md`), never from the sprint branch, so a sprint cannot
change the rules it is judged against; the reviewer calls out any change a sprint
makes to the file as a policy change for a human. Other sections are background.
A starting point:

```markdown
# Requirements

## Security
- Every endpoint that changes data requires an authenticated caller; tests prove
  that an unauthenticated or expired-token call is rejected.
- No secrets in code, configuration or logs.

## Quality bar
- Blocking: a failing test, a changed behaviour without a test, a breaking change
  to a public interface.
- Preference (note only): naming, formatting, refactoring beyond the task.

## Constraints
- Components whose test suites depend on each other change in the same lane.
- Public interfaces stay backward compatible within a major version.
```

This is the standing counterpart of the per-sprint requirements file
(`requirementsFile` on the launch request, Section 5): `requirements.md` says what
every change must meet; the requirements file says what this sprint must deliver.

---

## 3. How do I run it

Not by invoking a CLI directly. The supported entry point is the **always-on
supervisor**, a small local HTTP service (default port 8787) that owns a
reservation ledger -- it knows which members and which issue scopes are already
claimed by a running sprint, and refuses launches that would collide (an HTTP 409
naming the conflicting sprint). Start it from inside your project folder (the one
holding `.beads`), or pass `--beads-dir <project folder>`:

```bash
node ~/.apra-fleet/workflows/fleet-sprint/bin/serve.mjs              # macOS / Linux
```

```powershell
node "$HOME\.apra-fleet\workflows\fleet-sprint\bin\serve.mjs"    # Windows PowerShell
```

Run from an interactive terminal, this detaches by default: the supervisor
moves to a background process that survives the terminal closing, and the
command prints its pid and port and returns once `GET /api/health` answers with
that pid. Without a terminal (systemd, launchd, a scheduled task, CI, a parent
process holding pipes) it stays in the foreground, as service managers expect.
`--detach` forces the background launch anywhere; `--foreground` keeps it
attached to the terminal (it then stops when the terminal closes).

At startup the supervisor sets up its own **backlog member**: a local member with
no LLM whose work folder is that project folder. It adopts an LLM-less local
member already registered there (name kept), or registers one named
`backlog-<folderName>` (the folder name in camelCase, ASCII letters and digits
only). Every sprint it launches runs its own `bd`/`git` commands and
the PR call through that member, so leave the `backlog` role out of your launch
request (naming any other member for it is an HTTP 400). If the supervisor found
no `.beads`, it still starts, but every launch answers HTTP 503 until you restart
it from the right folder.

**Upgrading apra-fleet.** Before you upgrade, let running sprints finish (or
stop them) and stop the supervisor (`POST /api/shutdown`); start the supervisor
again afterwards. A supervisor started under an older version keeps running the
old code; against a 0.4.4 fleet server it is refused with HTTP 401, because it
does not send the install's access secret.

**Stale member reservations.** If a sprint died uncleanly -- it crashed, or
was still running when you upgraded (for example with
`--ignore-running-sprints`) -- its members can stay reserved on the fleet
server, and the first launch fails with `409 member overlap rejects launch:
sprint '<id or branch>' already claims [...]`. Clear each member listed there
from your agent with the fleet MCP tool `member_reservation`
`{member_name: "<member>", action: "force_release"}`, then launch again. If the
409 names a sprint that this supervisor's own ledger holds, the fleet tool
cannot clear it (it answers "not reserved"); use the supervisor route
`POST /api/reservations/<sprintId>/force-release` (admin role) instead.
That route also kills the sprint's recorded process, but only after its
command line shows `--run-id <sprintId>`. A recorded pid that now belongs to
another process (pids are reused), or whose command line cannot be read, is
not killed: the reservation is still released, and the response carries
`audit.killed: false` plus `audit.killRefused` naming the pid to check by hand.

Launching a sprint is one POST:

```jsonc
POST http://127.0.0.1:8787/api/sprints
{
  "issue":   "myapp-epic-1",          // your epic bead id (comma-separate for multiple roots)
  "members": ["dev1"],                // registered member name(s)
  "branch":  "sprint/checkout-v2",    // the branch the sprint develops on (created if absent); must differ from base
  "base":    "main",                  // what the branch forks from and the PR targets
  "goal":    "P1/P2",                 // optional: priority ceiling for "done"
  "maxCycles": 5,                     // optional
  "budget":  25,                      // optional: USD ceiling for the run
  "requirementsFile": "docs/checkout-v2-requirements.md",  // optional, see Section 5
  "phases":  {"regression": "skip"},  // optional: skip the regression pass this once
  "kbDemotionLoop": "off",            // optional: turn KB demotions and the harvester's KB review off ("on" is the default)
  "tierPolicy": "quality"             // optional: balanced (default) | economy | quality; see docs/fleet-sprint-tier-policy.md
}
```

The request is validated before anything spawns (malformed issue ids or branch
names, a `branch` equal to `base`, or an empty member list are rejected with a
400 naming the field), then the
sprint starts as a detached child process and the response gives you a
`sprintId`, the child's dashboard port, and the path to its raw log file.
`POST /api/sprints/<id>/stop` stops it cooperatively.

Before the first dispatch the sprint checks every member's beads. A member that
reads beads but has no beads database yet is set up from your beads remote
automatically. If that set-up fails, `bd` is missing, or a member resolves to a
different beads project, the sprint stops before any work with an error naming
the member and the fix. There is also a launch form
in the supervisor's web dashboard that submits through this exact same endpoint,
so point-and-click and API launches can never diverge.

> **A useful guard worth knowing on day one:** if a previous run of the same epic
> ended in a failure the engine classifies as deterministic (it would just happen
> again), a relaunch is refused with a 409 until you either fix the cause or pass
> an explicit override flag. The system prefers telling you "this will fail again"
> over silently burning another run.

> **A launch takes over in-scope `in_progress` beads.** Any bead in the sprint's
> issue scope that is `in_progress` with no unmet blockers, claimed before the
> launch, is reset to `open` with its assignee cleared and dispatched to this
> sprint -- even if a person or a CLI-launched sprint is working on it. Leave such
> beads out of the issue scope, or wait until they are closed, before launching.

---

## 4. How do I know what's happening

Open the supervisor's page in a browser (`http://localhost:8787`). It renders
three things, and they answer the three questions stakeholders actually ask:

- **What is running right now?** One section per live sprint: branch, goal, a
  four-state health badge from the supervisor's watchdog, the members and issue
  scope it has claimed, and a link into that sprint's live view, its raw log, and
  Stop and Restart controls.
- **What is free to work on?** The full backlog rendered as a tree, minus whatever
  running sprints have claimed, recomputed live -- so two sprints can never be
  pointed at the same work by accident.
- **How do I start another one?** Tick one or more beads in the Backlog (ticking
  a parent ticks its visible children); the tray at the bottom shows the count
  and a **Launch sprint (N)** button that opens a four-step wizard: review the
  scope, pick members and optional roles, set the sprint name (suggested from
  the beads' titles), branch (derived from the name), base branch, goal and
  advanced options, then confirm and launch.

![Supervisor index, Sprints tab: the running sprint with its health badge, branch, goal, claimed bead scope and members, plus per-sprint Open live view, Raw log, Stop and Restart controls.](../assets/marketing/supervisor-sprints.png)

*Supervisor index, Sprints tab (`http://localhost:8787`).*

![Supervisor index, Backlog tab: the bead backlog as a filterable table with search and type, status, priority and model filters.](../assets/marketing/supervisor-backlog.png)

*Supervisor index, Backlog tab.*

![The Launch Sprint panel: a member list with a role dropdown per member, a goal selector, branch and base-branch fields, an override-relaunch-gate checkbox and a Launch Sprint button.](../assets/marketing/supervisor-launch-form.png)

*The Launch Sprint panel, at the foot of the Backlog tab.*

![A sprint's live view: activity tree of commands and agent dispatches grouped by sprint cycle and phase, each row timestamped with its duration, model tier and status, above a header showing activity count, dollars spent, tokens and uptime.](../assets/marketing/sprint-live-view.png)

*A sprint's live view, Activity Tree tab.*

Clicking into a live sprint gives the per-sprint dashboard: phases and agent
dispatches streaming in as they happen, **token and dollar cost totals** accruing
live, a Stop button, a live rendering of the beads work graph (which tasks exist,
which are in progress, which closed) and -- at the end -- a **verdict badge** (PASS
in green, FAIL in red) with a direct **link to the opened PR**. Every sprint's raw
output is also captured to a per-sprint log file linked from the dashboard, so
even a run that crashes before reporting anything structured leaves a traceable
trail.

A non-engineer can get real signal from a glance: how many sprints are running,
whether any health badge is red, what the spend is so far, and -- once finished --
PASS or FAIL and a PR link. The deliverable a human ultimately reviews is that PR:
reviewed commits, a verdict and cost breakdown stated plainly in the PR title/body,
and a written sprint analysis document committed under `docs/` on the branch (the
cost breakdown is only in the PR body).

---

## 5. How do architecture decisions and conventions get communicated

There is no dedicated "architecture decision record" input to fleet-sprint. Here
is what actually exists, verified against the code and the shipped role contracts,
ordered by reach:

1. **`bd remember` -- durable knowledge, scoped to the roles that need it.**
   Beads has a persistent-memory store: `bd remember --key <key> "<one or two
   sentences>"` writes an entry into the shared beads database, searchable via
   `bd memories <keyword>`. Every dispatched sprint role (planner, doer,
   reviewer, test runners, ...) reads it itself: its role prompt runs
   `bd memories --json +all+` and `bd memories --json +<role>+` (e.g. `+doer+`)
   before it starts work (`--json` because text output truncates long values). So the key decides who sees a memory:
   `+all+:<slug>` reaches every role, `+<role>+:<slug>` one role, and
   `+<role1>+<role2>+:<slug>` each listed role; an unscoped key reaches no role
   (full contract in `packages/apra-fleet-se/docs/role-contracts.md`). The
   interactive session you launch and supervise sprints from is the
   `orchestrator` role: no role prompt runs there, so give it its memories with a
   session-start hook (e.g. a Claude Code `SessionStart` hook that prints
   `+all+` and `+orchestrator+` memories). If your repo's hooks run plain
   `bd prime`, every memory lands in every session regardless of scope; use
   `bd prime --no-memories` to keep sessions scoped. For standing direction
   like "all new endpoints go through the gateway service" or "no new runtime
   dependencies without approval", an `+all+` memory is the closest thing to a
   real cross-role channel that exists.
2. **The requirements file (`requirementsFile` on the launch request).** The one
   explicit per-sprint channel: the engine reads the file and pastes its content
   verbatim into the **planner's** prompt, and also gives it to the **plan
   reviewer**, which rejects a plan that leaves an in-scope requirement uncovered,
   and to the **final review**, which reports each requirement as met, deferred or
   not covered. Use it for sprint-specific technical direction that should shape
   decomposition. Honest limit: the doer and the per-round reviewer see it only
   through the bead acceptance criteria the planner derives from it -- standing
   rules that implementers must follow belong in `requirements.md` (Section 2.7)
   or mechanism 1 or 3. The file is read on the supervisor's
   machine by the sprint process, which runs from the supervisor's project
   folder: a relative path resolves there, and a file that is not found is
   only a warning in the run log (the planner runs without it). Use an
   absolute path when in doubt.
3. **Bead descriptions and acceptance criteria.** The highest-fidelity channel to
   the agents writing the code: the planner must give every task concrete
   acceptance criteria, the doer implements to them, the reviewer diffs against
   them. If a constraint matters for a specific piece of work, state it in that
   epic/feature bead's description and the planner carries it down into task
   criteria.
4. **The repo itself, including `CLAUDE.md`.** The planner's contract tells it to
   read key source files "to understand existing conventions and structure", and
   the reviewer explicitly checks for consistency "with existing patterns and
   conventions" -- your codebase's existing shape is an input. And because roles
   run as Claude Code sessions in your repo, a project `CLAUDE.md` (Claude Code's
   native project-instructions file) is loaded for every session -- a Claude Code
   feature rather than a fleet-sprint one, but a real place to pin style rules and
   hard "never do X" constraints.
5. **The runbooks.** `deploy.md` and the playbooks encode operational decisions
   (how we deploy, what "healthy" means, what we verify) as enforced behavior,
   since agents execute them literally.
6. **The Knowledge Bank (optional).** If you use apra-fleet's KB for the repo,
   the engine adds a short knowledge block to the planner, plan-reviewer, doer
   and reviewer prompts (no other role gets one). Only CONFIRMED
   entries that are not disputed (flagged for review or part of an open
   contradiction) are injected as knowledge; INFERRED and UNVERIFIED captures
   are not injected until they are promoted (the reviewer may be shown INFERRED
   entries as promotion candidates to verify, never as facts).

> **Rule of thumb:** standing security, quality and ordering rules every change must
> meet -> `requirements.md` (Section 2.7), reviewed in your own pull requests;
> durable cross-cutting conventions -> `bd remember` under an `+all+` or `+<role>+`
> key (and `CLAUDE.md` as belt-and-suspenders); sprint-scoped direction -> the
> requirements file; per-work-item constraints -> bead acceptance criteria.

---

## 6. What fleet-sprint actually does for you vs. what you still own

| fleet-sprint does this for you | You still own this |
| --- | --- |
| Decomposes your epics into a reviewed task graph with dependencies and per-task model tiers (cost routing) | Curating the epic and its children in beads with real acceptance criteria -- including pulling your AzDevOps or GitHub Issues backlog across (beads' own `bd ado sync` / `bd github sync` / `bd import` do the transport; the curation is yours) |
| Implements tasks: real commits on a branch, one per task, build/lint/unit checks run before each commit | Having a repo that builds; deciding product scope; recording architecture direction (`bd remember`, requirements file, bead descriptions, `CLAUDE.md`) |
| Independent AI code review against acceptance criteria, with reopen/redo loops applied deterministically by the engine | Final human review of the PR -- the PR is never auto-merged, and the verdict is advice, not authority |
| Deploys and smoke-tests -- by literally executing your runbook | Writing and maintaining `deploy.md`; keeping the CLI permission allowlist current (agents stop and report rather than self-granting) |
| Integration-verifies features with evidence, closes only what passes, files structured bugs for what fails | Writing `integ-test-playbook.md` (can start as manual verification steps) and deciding what "verified" means for your product |
| Once-per-sprint regression pass with sandbox lifecycle and carry-over bug filing | Writing `regression-test-playbook.md`; accepting that with zero existing tests, early sprints have thin regression coverage |
| Live dashboard: activity tree, cost in USD, health watchdog, stop control, raw logs | Watching it occasionally, and acting on a red badge or a FAIL verdict |
| Cost governance: per-task model tiers, optional USD budget ceiling, cost block rendered in the PR body | Setting the budget; paying the bill |
| Opens the PR with a plain PASS/FAIL verdict and a committed sprint analysis | Merging (or not), and everything that happens after merge -- your CI, your release process |
| Guards against operational foot-guns: member/scope reservation conflicts, deterministic-failure relaunch refusal, validated launches | Running the supervisor and fleet server (and restarting the supervisor after an apra-fleet upgrade); registering members; provisioning git and LLM credentials |

The pattern in that table is consistent: **fleet-sprint automates execution and
verification against artifacts you author.** Teams that invest a day or two in
sharp acceptance criteria, an honest `deploy.md`, and a first-cut playbook get an
autonomous loop that produces reviewable PRs with evidence attached. Teams that
skip the authoring get a system that -- to its credit -- stops and tells them
exactly which file or criterion is missing, rather than pretending. Start with one
epic, one member, one sprint, and a small budget ceiling, and judge it by the
first PR it opens.

---

*Sources: this document was drafted from the apra-fleet repository's README,
`docs/architecture.md`, `packages/apra-fleet-se/docs/overview.md` and
`architecture.md`, `packages/apra-fleet-se/fleet-sprint/docs/README.md`, the agent
role contracts under `packages/apra-fleet-se/apra-pm/agents/`, and the supervisor
API in `packages/apra-fleet-se/src/supervisor/api.mjs`. The Azure DevOps and
GitHub Issues import claims were checked against the beads project's documentation
and confirmed against the installed `bd` CLI (`bd github --help`,
`bd github sync --help`, `bd ado --help`, `bd import --help`). The
`bd remember` delivery path was verified against the role prompts' `bd memories`
queries and `bd memories` search behavior. The supervisor and
sprint screenshots are unretouched captures of a running supervisor. Claims about
what agents refuse to do (improvising deploys, inventing scope, self-granting
permissions) are taken from the role contracts verbatim.*

## Network exposure

The supervisor and the viewer bind loopback (`127.0.0.1`) by default, so the
dashboard and API are reachable only from the same machine. Binding another
interface requires passing an explicit host option; it is never implied.
Clients on the same machine, including `localhost` URLs, still connect
normally.

## Supervisor and engine process hygiene

**Final exit line.** The supervisor's log tee is asynchronous, so a process
that died used to leave no trace of why. The supervisor now appends exactly
one synchronous final line to its log, with the cause and exit code, on every
exit path: SIGINT, SIGTERM, SIGHUP, SIGBREAK (Windows Ctrl+Break or console
close), an uncaught exception or unhandled rejection, `POST /api/shutdown`,
and the forced-exit timeout. Signal handlers are persistent, so a second
Ctrl+C does not kill immediately; the forced-exit timeout is the backstop.
On POSIX a detached launch logs and survives SIGHUP; a foreground launch is
not detached, and the skill says so. On Windows the final SIGHUP line is
written synchronously and the supervisor stops. A launch from an interactive
console now detaches by default, so closing that console no longer stops the
supervisor; only an explicit `--foreground` launch stays attached to it.

**Sprint lock.** Each (branch, members) pair has a machine-local lock directory,
`<key>.lock.d` (parent directory overridable with `APRA_FLEET_SPRINT_LOCK_DIR`;
test sandboxes set it). Every engine creates its own entry in it, named
`<start-time>-<pid>`, and starts only when that is the only live entry. Two
launches at the same instant may both be refused; launch again. It also takes
the single pidfile `<key>.lock` of older versions, so an engine that is already
running refuses both older and newer ones. Launching an older and a newer engine
at the same moment over a stale `<key>.lock` is not protected. On a conflict the
engine inspects the live pid's command line. Only a real engine counts: the fleet-sprint
`bin/cli.mjs` entry, `runner.js`, or `apra-fleet workflow fleet-sprint` (not
the fleet server, the supervisor, or any other `cli.mjs`). An engine whose
`--branch`/`-b` matches (case-insensitive, as the lock file is keyed) raises
`SprintLockHeldError`; any other process, or an engine for another branch,
means the pid was recycled and the lock is reclaimed with a log line. So is a
lock that names the engine's own pid although this engine does not hold it. An
unreadable command line, or an engine command line with no `--branch`, fails
closed and the error names the lock path so the operator can decide.
