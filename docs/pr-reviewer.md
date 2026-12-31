# PR reviewer

A built-in workflow that reads one pull request and writes a review, and a small service that runs it
for every pull request. It never approves, blocks, merges or runs code.

## The workflow

The code is in `packages/apra-fleet-se/pr-reviewer/` and uses the package's own schema loader, prompt
fencing and secret check. `workflows/apra-pr-reviewer/` is only the entry that `apra-fleet workflow` starts.

`apra-fleet workflow apra-pr-reviewer --config <file> --request <file> --result <file>`

1. Moves each member's folder to the newest commit of the target branch and rebuilds the code index
   when that commit changed. Writes the pull request's files into a new folder, from one exact commit.
2. **Tool check.** On each member, a short session calls every `kb_*` and `code_*` tool the review needs. The workflow
   reads the answers from fleet's record of the session. A tool that is missing, refused, timed out, empty,
   degraded or answers from another commit means: no review.
3. **Group.** For a larger change, a session with the `apra-pr-file-grouper` role sorts the changed files into
   groups by name and size: code with its tests, documents on their own. The workflow makes sure that
   every file is in exactly one group.
4. **Review each group.** A new session with the `apra-pr-part-reviewer` role lists everything that might be
   wrong in one group. Then another new session, with the `apra-pr-checker` role, tries to disprove each item
   and answers the open questions.
5. **When merged.** Only when the target branch has moved on. Git makes a trial merge without touching
   any branch, and the `apra-pr-merge-checker` role looks for conflicts and for what merges cleanly but no
   longer works. Its findings are checked like the others.
6. **Join.** The `apra-pr-reviewer` role checks where the parts meet, merges and ranks what held, and gives its
   view of the bigger picture. A checked finding cannot disappear without a reason, and what this step
   finds by itself is checked as well.
7. Checks that no folder changed while it was running, then writes the result. It posts nothing.

Steps 4 and 5 are jobs in one queue. Two run at a time, never more, one on each member. A job that fails is
tried once more; when it fails again, the review says what was not looked at.

Every step is an `agent()` call with `resume: false`. When a step of the review itself runs out of time, the same session is
asked once, by its exact id, to hand in what it has; the review then says that time ran out. Every session id is kept in
`<reviewsDir>/sessions.log`, and a review that lands in a session seen before is thrown away. A review
that does not finish within `limitMinutes` counts as not done.

The answers follow the `*-output.json` schema of each role, enforced by the workflow
engine. The role files say how to work, never what to return.

### Config

| Field | Meaning |
|---|---|
| `members` | One or two fleet members that review, each with `member` (its name) and `folder` (its work folder: a plain clone, not a linked worktree, of the repository). It must be a clone only for this: every review overwrites it. Changed files in a clone that is on a branch stop the review. They are the only thing that decides which model answers. |
| `reviewsDir` | Where the folder of each review goes. The members need read access to it. |
| `branch` | The target branch, for example `main`. |
| `limitMinutes` | Emergency stop for a review that goes in circles. Default 720. No step has a limit of its own. A review that is stuck ends much sooner: the fleet server stops a session that does nothing for 45 minutes. |
| `probe` | What the tool check looks up: `symbol`, its `file`, a `query` and a `knowledge` word that must have answers. |
| `afterIndex` | Command (as a list) to run after an index rebuild, for example a restart of the fleet server. |
| `requestsDir`, `resultsDir`, `fleetCommand` | Used by the service only. `fleetCommand` starts the workflow, default `apra-fleet`. |

The members must be local to the machine that runs the workflow, because their folders are prepared on its
disk. That machine needs git 2.38 or newer. Their own settings files must be ignored by git, because files that git does not know are removed. Give it a read-only permission list: `Read` for only the member folders and `reviewsDir` (for Claude:
`Read(//home/me/reviews/**)`, which also covers `Grep` and `Glob`), the reading `kb_*`/`code_*` tools, the DeepWiki tools, and deny `Bash`, `Edit`, `Write` and the tools that write to the knowledge bank or the index. NEVER allow plain `Read`: a pull request could then talk the model into quoting any file
the account can open. The tool check puts a file in the home folder of the account, and no review starts when a member can read it.

### Another model

The workflow asks for the tier `premium` and names no model. The member's `claude` command and its
settings decide what answers, so switching to another model means changing the members, not the workflow.

What a session did is read with fleet's `session_record`. It works only for `claude` members so far; for
another provider, `sessionStartedAt` and `sessionToolCalls` have to be written first.

## The service

Two processes under two separate accounts, which exchange files through two folders:

| Process | Account | Has | Does |
|---|---|---|---|
| `service/watch.mjs <config>` | the bot | the GitHub App | Finds the next pull request, shows a check on it, posts the result |
| `service/run.mjs <config>` | the reviewer | the fleet member | Runs the workflow, one request at a time |

The account that runs the model never sees the key. The account with the key never runs the model and
only fetches the list of changed files and the discussion, to decide whether to
review and to pass the discussion on.

- **An internal pull request, from somebody who can push to the repository, is reviewed when CI has finished,**
  passed or failed. The reviewer is told only that CI passed, or which tests failed, so that it does not repeat
  what CI shows. With merge conflicts GitHub does not start the tests: then it is reviewed without, and both the
  reviewer and the review say that CI has not started. When CI never starts for another reason, such as a change
  only in ignored paths, a comment with `/review` starts the review.
- **An external pull request is reviewed as soon as it is raised, before CI,** and ahead of internal ones. It is
  searched for deliberate harm and bad faith first, and the review advises whether CI can run. It never says so
  when a file was not read or something looks deliberate; the reason goes only to `alertsRepo`. A maintainer
  still decides and starts CI.
- CI means the check runs of the commit, without GitHub's own code scan.
- Drafts wait until they are ready. A push that only moves a pull request to a newer base is not reviewed
  again. A later review also says which of the earlier findings are fixed.
- `/review` in a comment, by somebody who can push to the repository, asks for a review, also of a draft. Tests that are still running are waited for.
- One review runs at a time. The check never blocks. It is grey (neutral) when the review has a critical or high
  finding, also one that is still open from an earlier review, or when something was not looked at, and green
  otherwise; its title counts the findings by level. "Not reviewed" is grey too.
- A review that did not finish is tried once more. Then it waits for a new push or `/review`.
- Safety concerns and failures of the service go to a private repository (`alertsRepo`), never to the
  pull request.
- Findings are rated `critical`, `high`, `medium`, `low` or `nit`. Every critical and high one becomes a comment
  on the code. When there are fewer than 10, the next ones fill up to 10. All others are listed in the text of
  the review. GitHub takes comments only on lines of the diff: a critical or high finding elsewhere in a changed
  file goes to the nearest such line, and one in an unchanged file is written out in the text.
- Before posting, mentions, pictures, HTML, outside links, local paths and everything that looks like a
  secret are taken out.

Bot config: `repo`, `alertsRepo`, `branch`, `checkName`, `mode` (`post`, or anything else for a dry
run that only writes to `postedDir`), `limitMinutes` (720), `pollSeconds` (120),
`github.fleetCommand` and `github.label` (default `apra-fleet` and `github`), `reviewsDir`,
`requestsDir`, `resultsDir`, `stateFile`, `postedDir`, `askDir`.

The bot account needs `gh` and a fleet install of its own, because fleet does the signing in: set up the
GitHub App there with `setup_git_app`, then run `apra-fleet operator-auth github --access review` once
(see [GitHub App setup](github-app-setup.md)). Fleet mints and renews the tokens.

To ask for a review from the machine itself, create an empty file named after the pull request number
in `askDir`. The log of a review is `<resultsDir>/<id>.log`.
