# Beads Database Maintenance Playbook (Prune / Flatten / Compact)

## Why this is needed

Beads is backed by Dolt, which uses a differential (commit-chain) storage
model: every issue/field mutation is a new Dolt commit layered on top of the
last. Over weeks of active use across many fleet members, this accumulates:

- A long, ever-growing commit history that every `bd dolt pull`/`push`
  has to walk.
- Debris from closed issues, stale comments, and superseded field values
  that are no longer useful but are still physically present in every
  clone's `.beads/` store.

Both effects make ordinary beads operations (`bd list`, `bd dolt pull`,
`bd bootstrap`) measurably slower over time, and the effect compounds --
every member clone carries the same growing history independently. Roughly
every couple of weeks, the team should run this maintenance procedure to
prune closed debris and flatten the history back down to a single base
commit.

## When you will be told to run it

The fleet-sprint supervisor and `/pm` warn when the local Dolt store under
`.beads` crosses 100 MB (critical: 300 MB): a supervisor log line, a dashboard
banner, `beadsSize` on `GET /api/health`, every launch's `warnings` and run
log (direct fleet-sprint CLI launches too), and the `/pm` sprint-start check.
Check by hand with
`node <home>/.apra-fleet/workflows/fleet-sprint/bin/beads-size.mjs --cwd <repo>`.
Per project, edit by hand `.beads/config.yaml` (shared) or `.beads/config.local.yaml` (this clone):
flat lines `beads-size.warn-mb: 150` and `beads-size.critical-mb: 400`; env `FLEET_BEADS_SIZE_WARN_MB` / `_CRITICAL_MB` override both.
The remote `refs/dolt/data` size is measured at most once a day
(`FLEET_BEADS_SIZE_REMOTE_INTERVAL_MS`; `0` never measures it). The warning
never runs this playbook: a person does, between sprints, after the
prerequisites below.

## This is a disruptive procedure -- read before running

`bd flatten` (and `bd compact`) rewrite Dolt history: they discard the
existing commit chain and replace it with a single snapshot commit. A clone
left behind by that rewrite cannot merge forward. Its next `bd dolt pull`
fails either as unrelated history or as a merge conflict, depending on
whether the remote was pruned first (see "How the engine recognises the
failure"); a clone that was in sync pulls without error but keeps the pruned
rows and would republish them. The only way any *other* clone recovers is to set its local
`.beads/` aside and re-bootstrap fresh from the rewritten remote. Do not
settle or merge that clone by hand: merging against the flattened root
republishes the rows the prune deleted.

The next sprint launch does that automatically for every clone it touches
(see "Recovering every other clone" below), but it REFUSES a clone that holds
work the rewritten remote does not -- so the prerequisites below still
matter: unpushed work found after the flatten stops the launch until someone
replays it by hand.

## Prerequisites (do not skip)

1. **No clone holds unpushed work.** In every clone, run
   `bd diff remotes/origin/main main --json`. Anything not on the remote
   before the flatten is permanently lost. Push it if the push can finish
   (see "Pushes that never finish"); otherwise save the diff and replay those
   changes by hand after the flatten. Interactive sessions write beads too, so
   ask every session to stop first.
2. **All members are "in the know."** Notify every operator/member owner
   before starting: after this runs, their next beads operation may fail or
   show stale/wrong data until they re-bootstrap. Do not run this silently
   mid-sprint -- pause or wait for a natural gap between sprints on every
   member first.
3. **No sprint is actively mutating beads.** Check `GET /api/sprints` on the
   supervisor(s); an in-flight sprint pushing/pulling beads during the
   flatten will hit the unrelated-history failure mid-run.
4. **Nothing else syncs the source clone.** Stop the supervisor
   (`POST /api/shutdown`): it pulls beads about once a minute even with no
   sprint running. Restart it after the procedure, from the same folder.
5. **No credential mints during the run.** A new mint can revoke the token the
   reset push is using. Refresh the source clone's credential right before
   step 5, and ask every other session to hold off.
6. **Take a backup.** With writers stopped, copy `.beads` and record the
   `bd status` counts.

## Procedure

**Order matters: prune first, then flatten -- never the other way round.**
`bd prune` only deletes rows; Dolt's differential storage still holds that
data in old commit generations until something GCs it. `bd flatten` does a
single full GC pass at the end of its squash. Pruning first means that one
GC pass reclaims both the old history *and* the just-deleted rows together.
Flattening first and pruning after would leave the prune's deletion commits
un-reclaimed on top of the already-squashed history, requiring a second
full GC (another flatten or `bd gc`) to actually free that space -- wasteful
given a full GC can take minutes on multi-gigabyte stores.

Run from any single clone with dolt push access to the shared remote
(the backlog member's beads-only folder is a good choice -- see
`supervisor-setup-guide.md` Step 3).

1. **Dry-run the prune first:**
   ```bash
   bd prune --older-than 14d --dry-run
   ```
   `--older-than` (not `--days` -- that flag belongs to `bd compact`, see
   below) is the age gate: run this on a 2-week cadence and use
   `--older-than 14d` to match, so each run only sweeps the closed backlog
   that has aged out since the last run instead of re-sweeping everything
   closed every time. Adjust the value if the team's actual cadence drifts
   (e.g. `--older-than 30d` for a monthly cadence). `--pattern '*'` (delete
   every closed bead regardless of age) is also available but not the
   recommended default for a recurring maintenance cadence -- reserve it for
   a one-off full sweep.

   Review the dry-run output before proceeding. `bd prune` only removes
   closed, non-ephemeral beads (issues/deps/labels/events/comments); pinned,
   open, in-progress, and closed-but-referenced-by-an-open-bead items are
   skipped by default. Pass `--ignore-references` only if you deliberately
   want to drop closed beads that an open bead still references in its
   description/notes/comments.

2. **Run the prune for real:**
   ```bash
   bd prune --older-than 14d --force
   ```

   Do not push between the prune and the flatten: that uploads the old
   history in full.

3. **Preview the flatten:**
   ```bash
   bd flatten --dry-run
   ```

4. **Flatten the history to reclaim storage:**
   ```bash
   bd flatten --force
   ```
   This runs the full squash-and-GC sequence (new branch, soft-reset to
   root, single-commit snapshot, swap main, prune remote-tracking refs,
   full Dolt GC across all generations). The full GC can take several
   minutes on a multi-gigabyte store. This step is irreversible -- no
   Dolt time-travel after this point.

5. **Replace the remote's data:**
   ```bash
   bd dolt remote reset-data origin --yes
   ```
   Not a plain `bd dolt push`: that re-points the refs but deletes nothing, so
   the remote keeps the full old store. On a git remote this deletes
   `refs/dolt/data` and then force-pushes, so the remote has no data until the
   push ends. If the push fails, the source clone is intact: re-run the command.

6. **Verify:**
   ```bash
   bd status
   ```
   (`bd doctor` is not supported in embedded mode.)
   Confirm issue counts look sane (open/closed totals match expectations
   from the pre-prune dry-run). Record the full `bd status` output: step 7
   compares against it. Then measure the remote's data size (below).

7. **Re-bootstrap the source clone (its local store stays large otherwise):**
   a flatten reclaims the remote's storage, but the source clone's own
   `.beads/` store can stay large after its GC (a field run kept 2.5 GB of
   `.beads`, embedded Dolt 1.1 GB, with the size warning still critical). A
   fresh bootstrap from the reset remote gave the same counts at about 12 MB.
   Run this only once step 6's counts are verified, with the supervisor
   stopped (prerequisite 4):

   a. Set the local store aside. Rename, never delete. POSIX shell:
      ```bash
      mv .beads .beads.bak-$(date +%s)
      ```
      Windows/PowerShell:
      ```powershell
      Rename-Item .beads ".beads.bak-$(Get-Date -UFormat %s)"
      ```
   b. Bootstrap from the reset remote:
      ```bash
      bd bootstrap --yes
      ```
      (same command on PowerShell). Copy `config.yaml` and
      `config.local.yaml` from the set-aside folder into the new `.beads/`
      if they existed: they hold this clone's settings (for example the
      `beads-size` thresholds), and bootstrap does not carry them over. If
      `.beads/issues.jsonl` is tracked, run
      `git checkout -- .beads/issues.jsonl` as in the manual steps above.
   c. Compare counts: run `bd status` and check that it matches the output
      recorded in step 6. A mismatch means the fresh clone is missing data;
      stop there. The set-aside copy is still the only full copy.
   d. Re-check the size with the `beads-size.mjs --cwd <repo>` CLI (path in
      "When you will be told to run it") or `beadsSize` on
      `GET /api/health`. Expect level `ok`. If it
      still reads warning or critical, stop and report it. Do not run
      another prune or flatten to chase it.
   e. Delete the `.beads.bak-*` copy only after steps c and d both pass. Then
      restart the supervisor from the same folder.

## Pushes that never finish

A push to a git remote can resend the whole data tree for a tiny change: Dolt
writes a parentless manifest commit when it prunes table files, and after 64
parented commits. `bd dolt push` shows no output during the upload, and the
engine kills a silent step after `DOLT_STEP_TIMEOUT_S` (600s), so a tree too
large to upload in that time never lands: each retry restarts from zero while
holding the push mutex, until the sprint gives up.
Symptom: repeated "timed out ... of inactivity" on D-push, and sprints waiting
on the mutex. The live tree must fit well inside 600s at the member's upload
speed; if it no longer does, run this procedure. Measure it from a clone:
```bash
git fetch origin refs/dolt/data
git ls-tree -r -l FETCH_HEAD | awk '{s+=$4} END {print s}'
```

## How the engine recognises the failure

A clone that is behind a flattened remote fails `bd dolt pull` with one of two
texts. Which one depends on whether the remote was pruned before it was
flattened. Both are recognised, and both are recovered by the same automatic
path at launch and member setup (see "Recovering every other clone").

### Unrelated history (no common ancestor)

A clone whose Dolt history shares no ancestor with the remote fails
`bd dolt pull` with (verbatim, pinned bd 1.3.0 / dolt 2.0.1; full capture in
`test/fixtures/dolt-unrelated-history/unrelated-history.txt`, re-recorded by
`record-unrelated-history.mjs` in a temp sandbox):

```
Error: merge origin/main: Error 1105: no common ancestor
Local and remote Dolt histories have diverged. ... no common merge base.
```

The sync classifier reports this as its own kind, `unrelated-history`
(checked before `diverged`, because the text also says "diverged"), and D-pull
and D-push throw `DoltUnrelatedHistoryError` carrying the raw output without
running settle (settle needs a common ancestor). This is the text a clone
gets when its database was created by its own `bd init` (independent
history).

### Merge conflict after prune + flatten

A bootstrapped clone that was behind the remote when the playbook ran
`bd prune` and then `bd flatten --force` does NOT see "no common ancestor".
Flatten keeps the root commit, so the merge base becomes that root, and every
row the remote changed since the clone's last pull conflicts. The clone fails
`bd dolt pull` with (verbatim, pinned bd 1.3.0 / dolt 2.2.0; full capture in
`test/fixtures/dolt-prune-flatten/prune-flatten-conflict.txt`, re-recorded by
`record-prune-flatten.mjs`):

```
Error: merge origin/main: merge conflicts in child_counters, issues require operator resolution; merge aborted and working set restored
```

The sync classifier reports this as `merge-conflict`, a refinement of
`diverged` (the verdict stays `diverged`; the rule is in
`fleet-sprint/vcs-providers/dolt.mjs`). The text alone does not prove a
flattened remote, because an ordinary concurrent edit produces the same
sentence. So the engine decides from the data. At sprint launch and member
setup it re-bootstraps the clone and looks for closed beads the clone already
held that the fresh clone no longer has. Those pruned beads are the evidence:
with them and no local-only work, the clone is recovered; with them and local
work, the launch is refused; without them, the original clone is put back and
the conflict is handled as an ordinary one (settle, then `DoltDivergedError`).
A mid-sprint D-pull never runs this check and treats `merge-conflict` as
`diverged`.

A clone that was in sync with the remote before the prune and flatten is NOT
safe either. Its `bd dolt pull` exits 0, but the merge against the flattened
root keeps the rows the prune deleted: in the recorded fixture such a clone
held 7 issues against the remote's 4. Its next `bd dolt push` is then a
fast-forward of that merge commit and puts the pruned beads back on the
remote. The sprint launch gate and member setup also recover this clone: after
the successful pull, if `bd diff` against the remote-tracking branch shows a
closed bead the remote lacks (or a row shape the engine does not recognise),
they run the same re-bootstrap comparison, which needs pruned beads as
evidence, and recover or refuse before any push. If that diff cannot be read,
the check is skipped (see "Automatic, at the next sprint launch"), so such a
clone needs the manual re-bootstrap below.

Recovery of a conflicted or in-sync clone is automatic at the next sprint
launch or member setup; every clone can also be recovered with the manual
re-bootstrap below.

## Recovering every other clone

### Automatic, at the next sprint launch

A sprint launch recovers the clones it pulls: the orchestrator clone of a
launch made straight from the CLI (the launch's beads-health gate) and any
member clone the beads preflight sets up. A supervisor launch (POST
/api/sprints) does not recover the supervisor's backlog clone: its beads view
pulls that clone with no flatten recovery, so behind a flattened remote
(unrelated history or merge conflict) the launch answers 503 before the
sprint starts, and the backlog clone must be recovered manually (see below).
When the pull fails with the unrelated-history error, or with the
merge-conflict error after a prune and flatten, or the pull succeeds but an
in-sync clone whose diff shows closed beads the remote lacks still holds pruned beads (see "Merge
conflict after prune + flatten"), the engine (`fleet-sprint/beads-flatten-recovery.mjs`,
also behind `DoltSync.repair()` for operators and tools):

1. exports the clone (`bd export --all -o .beads/flatten-recovery-local.jsonl`)
   and reads it back, before anything destructive. The file is read in bounded
   byte ranges, sent as base64, so its size never meets the command output
   limit. Each part must decode to exactly the bytes the file size calls for,
   and text is decoded once on the joined bytes (a part may end inside a
   multibyte character). A truncated, short or unreadable part fails the
   `export` step. The fresh export of step 2 is read the same way;
2. renames `.beads` to `.beads.flatten-pending-<stamp>` (never deletes it),
   seeds a new `.beads` with the old `config.yaml`/`config.local.yaml`,
   checks `bd bootstrap --dry-run --json` would clone from the sync remote,
   runs `bd bootstrap --yes` and exports the fresh clone into the backup;
3. compares the two exports: a bead is local-only work when its id is not
   in the fresh export or its local `updated_at` is newer (a memory: its
   value differs);
4. with no local-only work: checks `bd status`, renames the backup to
   `.beads.flatten-backup-<stamp>` and logs one
   `[beads-flatten-recovery] WARNING:` line naming the member, the backup
   path and that the remote was flattened. The launch continues;
5. with local-only work: REFUSES. The fresh clone is dropped, the original
   `.beads` is renamed back (left as it was, plus the two export files) and
   the launch fails with `BEADS_FLATTEN_RECOVERY_REFUSED`, naming the ids,
   the export path and the fix. Nothing is replayed automatically.

For the merge-conflict case and for an in-sync clone, step 3 also has to find
pruned beads (closed beads the clone held that the fresh clone lacks). If it
finds none, the engine puts the original clone back and changes nothing: a
conflict carries on as an ordinary one (settle, then `DoltDivergedError`), and
an in-sync clone simply continues. A refusal is the same in every case: the
clone holds work the remote does not.

The in-sync case (`dolt-sync.mjs` `doltPullBefore`) runs after a pull that
succeeded. To keep ordinary launches cheap it only runs the comparison when
`bd diff remotes/origin/<branch> <branch> --json` shows an `added` row with
status closed (a closed bead the remote-tracking branch lacks), or a row shape
it does not recognise. A fast-forward, an edits-only (`modified`) diff and new
open beads skip it, since none can carry republishable pruned rows. When the
diff cannot be read at all, the engine logs `[Dolt] D-pull for member '<m>':
could not tell whether the clone holds closed beads the remote lacks after its
pull (<why>) -- skipping the in-sync prune+flatten check` and skips the
comparison: that clone is NOT checked and could republish pruned rows on its
next push, so re-bootstrap it with the manual steps below. When the check
recovers, the next push keeps the remote pruned.

Any step failing after the rename puts the original `.beads` back before the
launch fails (`BEADS_FLATTEN_RECOVERY_FAILED`, naming the step). A launch that
finds a `.beads.flatten-pending-*` folder (a recovery that crashed), or no
`.beads` next to a `.beads.flatten-backup-*`, restores it before anything else
runs. The backup and export names are added to the member's git
`info/exclude`, so they never reach a commit. Every command is built for the
member's own OS and shell (POSIX or PowerShell).

**Fixing a refusal:** in that member's work folder, keep
`.beads/flatten-recovery-local.jsonl`, then follow the manual steps below and
re-create the listed beads' changes on the new clone (`bd create` /
`bd update`, using the export as the source), `bd dolt push`, and relaunch.

When the recovery succeeded, delete the `.beads.flatten-backup-*` folder once
the clone is verified.

### Manual, for clones no sprint launch touches

Every other checkout (dev checkouts, deploy checkouts, local scratch clones,
and member clones the launch does not pull) still needs this by hand,
whichever way its pull went after the flatten (conflict, unrelated history, or
an in-sync clone that kept the pruned rows): nothing runs the automatic
recovery for them, and an in-sync one would republish pruned beads on its next
push. Do this before such a clone pushes.

First, in each clone, run `bd export` and compare it with the source's
pre-flatten export: a write that landed after the prerequisite check is lost
when `.beads` is replaced. Note what differs. Then run the commands below, and
replay those changes, plus anything saved in prerequisite 1, on the new clone:

```bash
mv .beads .beads.bak-$(date +%s)
bd bootstrap --yes
git checkout -- .beads/issues.jsonl   # if tracked: it moved with .beads
bd status   # confirm issue counts match the freshly-flattened remote
```

On Windows/PowerShell:
```powershell
Rename-Item .beads ".beads.bak-$(Get-Date -UFormat %s)"
bd bootstrap --yes
git checkout -- .beads/issues.jsonl
bd status
```

Restart the supervisor once the source clone is verified. Once every clone
reports matching counts, delete the `.beads.bak-*`
backups.

## Notes for next time

- Track how many months/weeks elapse between runs and how long `bd dolt
  pull`/`bd list` took just before this run vs. just after, so degradation
  can be tracked over time.
- The sprint launch recovers the clones it pulls automatically (see
  "Recovering every other clone"); a refusal there means a clone held work
  that was not pushed before the flatten -- check the prerequisites were
  really met. Clones no launch touches still need the manual steps.
- On the pinned bd, `bd flatten --force` plus
  `bd dolt remote reset-data origin --yes` kept the root commit. A clone that
  was in sync before the flatten pulls with exit 0 but keeps the pruned rows
  and would republish them on its next push. A clone that was behind it gets a
  merge conflict after a prune, and an unrelated-history error when its
  database came from its own `bd init`. The automatic recovery at launch and
  member setup handles all three (the in-sync clone only when `bd diff` shows a
  closed bead the remote lacks and the bootstrap comparison finds pruned beads); clones no
  launch touches need the manual steps.
