# PR reviewer

A built-in workflow that reads one pull request and writes a review, and a small service that runs it
for every pull request. It is a second pair of eyes: it never approves, blocks, merges or runs code.

## The workflow

`apra-fleet workflow pr-reviewer --config <file> --request <file> --result <file>`

1. Moves the member's folder to the newest commit of the target branch and rebuilds the code index
   when that commit changed. Writes the pull request's files into a new folder, from one exact commit.
2. **Tool check.** A short session calls every `kb_*` and `code_*` tool the review needs. The workflow
   reads the answers from the session's own record. A tool that is missing, refused, timed out, empty,
   degraded or answers from another commit means: no review.
3. **Review.** A new session with the `pr-reviewer` role judges the change itself: the diff since the
   branch left the target branch.
4. **When merged.** Only when the target branch has moved on. Git makes a trial merge without touching
   any branch, and a new session with the `pr-merge-checker` role looks for conflicts and for what
   merges cleanly but no longer works. When this step fails, the review says so and goes on.
5. **Second check.** Another new session, with the `pr-checker` role, tries to disprove each finding.
   Refuted findings are dropped. When this step fails, no finding is shown.
6. Checks that neither folder changed while it was running, then writes the result. It posts nothing.

Every step is an `agent()` call with `resume: false`. When a step runs out of time, the same session is
asked once, by its exact id, to hand in what it has; the review then says that time ran out. Every session id is kept in
`<reviewsDir>/sessions.log`, and a review that lands in a session seen before is thrown away. A review
that does not finish within `limitMinutes` counts as not done.

The answers follow the `*-output.json` schema of each role, enforced by the workflow
engine. The role files say how to work, never what to return.

### Config

| Field | Meaning |
|---|---|
| `member` | The fleet member that reviews. It is the only thing that decides which model answers. |
| `folder` | The member's work folder: a plain clone (not a linked worktree) of the repository. |
| `reviewsDir` | Where the folder of each review goes. The member needs read access to it. |
| `branch` | The target branch, for example `main`. |
| `limitMinutes` | Emergency stop for a review that goes in circles. Default 360. A review that is stuck ends much sooner: the fleet server stops a session that does nothing for 45 minutes. |
| `probe` | What the tool check looks up: `symbol`, its `file`, a `query` and a `knowledge` word that must have answers. |
| `afterIndex` | Command (as a list) to run after an index rebuild, for example a restart of the fleet server. |
| `projectsDir` | Where the member's session records are. Default `~/.claude/projects`. |
| `requestsDir`, `resultsDir`, `fleetCommand` | Used by the service only. |

The member must be local to the machine that runs the workflow, because the session records are read
from disk. Give it a read-only permission list: `Read`, `Grep`, `Glob` and the reading `kb_*`/`code_*`
tools, and deny `Bash`, `Edit`, `Write` and the tools that write to the knowledge bank or the index.

### Another model

The workflow asks for the tier `premium` and names no model. The member's `claude` command and its
settings decide what answers, so switching to another model means changing the member, not the workflow.

## The service

Two processes under two separate accounts, which exchange files through two folders:

| Process | Account | Has | Does |
|---|---|---|---|
| `service/watch.mjs <config>` | the bot | the GitHub App key | Finds the next pull request, shows a check on it, posts the result |
| `service/run.mjs <config>` | the reviewer | the fleet member | Runs the workflow, one request at a time |

The account that runs the model never sees the key. The account with the key never runs the model and
never opens the pull request's code.

- A pull request is reviewed once it is not a draft and had no change for `quietMinutes`. A push that
  only moves it to a newer base is not reviewed again.
- `/review` in a comment, by someone with write access, asks for a review at any time, also of a draft.
- One review runs at a time. The check says "Reviewing", "Reviewed" or "Not reviewed" and never blocks.
- A review that did not finish is tried once more. Then it waits for a new push or `/review`.
- Safety concerns and failures of the service go to a private repository (`alertsRepo`), never to the
  pull request.
- Before posting, mentions, pictures, HTML, outside links and local paths are taken out, and a review
  that contains something that looks like a secret is not posted.

Bot config: `repo`, `alertsRepo`, `branch`, `checkName`, `mode` (`post`, or anything else for a dry
run that only writes to `postedDir`), `quietMinutes`, `limitMinutes`, `pollSeconds`,
`github.appId`, `github.keyFile`, `reviewsDir`, `requestsDir`, `resultsDir`, `stateFile`, `postedDir`,
`askDir`. The GitHub App needs read access to contents and write access to checks, issues and pull
requests.

To ask for a review from the machine itself, create an empty file named after the pull request number
in `askDir`. The log of a review is `<resultsDir>/<id>.log`.
