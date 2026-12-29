# KB Trust Model

The Knowledge Bank assigns every entry a confidence level. The ladder is
mostly one-way -- moving UP it is the normal, frequent path -- but it is not
purely one-way any more: exactly one rung can also be walked back DOWN, through
its own dedicated tool, under rules just as strict as the ones that grant
trust.

## The trust ladder (two-way)

```
UNVERIFIED  ->  INFERRED  ->  CONFIRMED
                INFERRED  <-  CONFIRMED   (kb_demote)
```

- UNVERIFIED -- extracted but not checked (e.g. auto-harvested from a transcript,
  or a raw session insight). Lowest trust.
- INFERRED -- verified by reading source, or captured deliberately by an agent.
  This is the default and the ceiling for kb_capture.
- CONFIRMED -- a reviewer, or the harvester for an entry the sprint engine offered it,
  checked the claim against the code. Highest trust.

## kb_capture caps at INFERRED

kb_capture clamps any incoming confidence to a maximum of INFERRED. UNVERIFIED and
INFERRED pass through unchanged; a CONFIRMED passed to kb_capture is downgraded to
INFERRED. The clamp is enforced at two layers so no caller can bypass it: the
kb_capture tool handler (which surfaces the user-facing flag) AND
SqliteProvider.capture(), the choke point the HTTP route also passes through.
The downgrade is never silent: the result carries `confidence_clamped: true`
and a short note is appended to the entry content
("[confidence clamped: CONFIRMED requires kb_promote]"). The flag is derived
from stored-vs-requested confidence, so a user-directive -- stored UNVERIFIED
as a pending proposal -- also reports `confidence_clamped: true` (without the
note, since kb_promote is not its remedy).

## kb_promote is the sole path to CONFIRMED

kb_promote is the only way an entry reaches CONFIRMED. It requires an entry id and
a reason (appended to the content as an evidence trail) and steps the entry up one
rung: UNVERIFIED -> INFERRED, or INFERRED -> CONFIRMED. The workflow is therefore:
capture at INFERRED, then promote to CONFIRMED once a reviewer (or the harvester, in a
sprint's harvest review) has checked the claim.

## kb_demote is the only way back down, and only one rung

kb_demote reverses exactly one step of the ladder: CONFIRMED -> INFERRED, and
nothing else. It is not a ladder in its own direction -- it is not possible to
walk an entry down through INFERRED to UNVERIFIED, and calling it on an entry
that is not CONFIRMED is REFUSED outright (`E-DEMOTE-NOT-CONFIRMED`), never
silently accepted as a no-op. Like kb_promote it requires a reason (recorded as
an audit note on the entry), and it never touches `promoted_at` or `source` --
the record of when and how the entry originally earned CONFIRMED survives its
own reversal.

**The one case kb_demote is for:** the cited basis is unchanged, but a
deliberate re-check shows the claim does not hold as broadly as the CONFIRMED
grade implies -- the entry is still broadly right, just less certain than it
claims. A basis that has DRIFTED or been REMOVED entirely is a *different*
case, already handled by other mechanisms, and is NOT what kb_demote is for:
the freshness sweep stales an entry whose cited files no longer match their
recorded hash, and the project-bible basis predicate (kb_export/
kb_bible_commit) excludes an entry whose basis no longer resolves. Reach for
kb_demote only when re-reading the SAME basis changed your mind, not when the
basis itself moved out from under the entry.

**Who can demote what.** A member session is served `kb_demote` only with the
engine's kb_maintainer grant, exactly like `kb_promote` (memory-contract spec
section 2.5a); role agents never call it. The same own-scope rule kb_promote and kb_invalidate
already follow applies: in a MEMBER session, `kb_capture` tags every stored
entry `member:<caller uuid>`, and `kb_demote` (like `kb_promote` and
`kb_invalidate`) acts only on entries carrying the caller's own tag -- any
other id is reported not found, exactly like an unknown id, so an entry's mere
existence is never disclosed to a session that does not own it. (Over an http
project KB, `kb_promote` leaves this to the KB server: fleet sends the id with
no lookup first and surfaces the server's refusal.) The
consequence worth stating explicitly: a row that reached this clone through
`kb_import` (the project bible) carries NO member tag at all, because the
bible is not scoped to any one contributor. So inside a MEMBER session, only
the entries that member itself captured and later promoted to CONFIRMED are
demotable -- a CONFIRMED entry the clone holds only because it was imported
from the bible cannot be demoted from that session. A FULL session carries no
ownerTag restriction and may demote any CONFIRMED row, bible-imported or not.

## Bible tombstones: demotions cross clones by explicit record, never by absence

Promoting an entry and exporting it to the committed project bible
(`.fleet/kb-canonical.json`) is how trust reaches every other clone. Demoting
it has to reach every other clone too, but a demotion cannot be represented
the same way a promotion is (simply "present in the bible, at this tier"),
because **a clone legitimately holds CONFIRMED entries that were never
exported** -- a local-only promotion nobody has run `kb_export`/
`kb_bible_commit` on yet, or an entry that failed the bible's basis-match
admission check. If a demotion were inferred merely from an entry's absence
from the bible, every one of those legitimate, never-exported CONFIRMED rows
would look demoted to anyone who imported that bible -- which is exactly
backwards.

So a demotion is carried by an EXPLICIT tombstone instead: `kb_bible_commit`'s
optional `demoted_ids` input removes a demoted id from the bible's `entries`
list and records it in a separate, optional top-level `demotions` array as
`{id, at, reason: "demoted"}` (v3 bibles only), and on every call it does
the same for each bible entry the local KB already holds as demoted (unless
that entry was re-promoted after the local demotion). Tombstones are never
compacted. **Absence
from the bible is never, by itself, evidence of a demotion** -- only an
explicit tombstone entry is. When another clone imports that bible
(`kb_import`), it applies each tombstone to its own local row, lowering it
from CONFIRMED to INFERRED only when the row was promoted at or before the
tombstone's `at` -- so a row that was independently re-promoted on newer
evidence, after the tombstone's time, is left alone rather than being silently
re-demoted.

One rule decides "re-promoted after the tombstone" for both `kb_import` and
`kb_export`, and it compares when the row was PROMOTED, as a bible records it:
the row's own `promoted_at`, or, for a row this clone imported, the
`updated_at` its bible carried. It never uses the local import time -- a clone
that imported an older bible after the demotion happened elsewhere would
otherwise look re-promoted and keep the entry. (Spec: memory-contract
`spec.md` 2.6.)

**Upgrade everyone who exports to the same repo together.** A 0.4.4 or older
`kb_export`/`kb_bible_commit` rewrites the bible without `demotions`, and its
`kb_export` re-adds a demoted id from any clone still holding it CONFIRMED.
After that happens, the next `kb_bible_commit` from a clone holding the entry
as demoted removes it again and restores the tombstone.

## Sprint withdrawals: take effect only on merge

A withdrawal is the final reviewer's or the harvester's judgement, made on a sprint
branch, that a bible entry no longer holds. Unlike `kb_demote` it changes no local row:

- `kb_bible_commit` `withdrawals: [{id, note, evidence_files}]` removes the
  entry from the branch's bible and records a tombstone
  `{id, at, reason: "withdrawn", note, evidence_files}`. `restore_ids` undoes
  a tombstone this branch added (the base bible's entry comes back
  byte-identical).
- `kb_import` lowers the row (CONFIRMED -> INFERRED, same re-promotion rule as
  above) only when it reads the bible at the remote-tracking ref of the REAL
  base branch, and the bible's `provenance.branch` equals that base. The base
  comes from the caller's `base_branch` input, or else from the remote's
  default (`refs/remotes/<remote>/HEAD`); the bible's own `provenance.branch`
  is never trusted to name it, so a feature-branch bible that names itself as
  its base is not applied. The remote may be any remote in the repo's git
  config (longest name prefix wins), not only `origin`. From the work tree,
  `HEAD`, a feature ref, a ref of an unknown remote, a `base_branch` that does
  not match the bible, or a repo with no remote `HEAD` and no `base_branch`,
  the ids are only reported in `withdrawals.deferred` (with a warning naming
  the expected refs where that helps); the member bible view already hides the
  entry. The sprint engine's prime-time import passes `base_branch`; a server
  that predates the key strips it and keeps the old behaviour.
- Over HTTP the bible keeps no entries, only tombstones, and that same
  base-ref `kb_import` replays them to the KB server in one
  `POST /api/kb/withdraw`. A server without that route gets nothing and the
  ids are reported `unsupported` with a warning.

`kb_demote` keeps its meaning: an immediate local demotion. A 0.4.5 clone
does not know `withdrawn` and treats it like any unknown reason: the entry is
hidden from its bible view and no row is lowered. (Spec: memory-contract
`spec.md` 2.6 and 2.9.)

Write-safety rules in `kb_bible_commit`:

- A withdrawn tombstone already in the file is never cleared by `ids`. An id
  carrying one (added on this branch, or merged in from base while the host row
  is still CONFIRMED) is skipped with `withdrawn_tombstone`; only `restore_ids`
  lifts it, and a restore followed by a merge in the same call works because
  restores are planned before the merge. Demoted tombstones keep the
  re-promotion rule instead.
- A demoted tombstone in the file blocks an `ids` merge unless the id's local
  trust time is strictly after the tombstone `at` (a real re-promotion, which
  clears it). Otherwise (trust time at or before `at`, or null) the id is
  skipped with `demoted_tombstone` and the tombstone is kept. An id found in
  both entries and demotions loses its entry on every call (`removed`, reason
  `tombstoned`), so a file never holds an id as both.
- A withdrawn tombstone also outranks a demotion. A `demoted_ids` id with a
  withdrawn tombstone in the file is skipped with `withdrawn_tombstone`, the
  every-call demotion rule passes over it, and a demoted tombstone never
  overwrites a withdrawn one. Otherwise the demoted tombstone would replace the
  withdrawal, and a later `ids` re-promotion (which clears demoted tombstones)
  would erase it.
- `demoted_ids` writes a tombstone only for an id the BASE bible carries (as an
  entry or a tombstone), because a tombstone for an id the base never had would
  be a no-op everywhere else. A demoted entry that exists only in the branch's
  bible, with no tombstone, is simply dropped; anything else is rejected with
  `not_in_base_bible`. An unresolvable or unreadable base fails closed, and
  the result carries `base_bible_error` naming the failure (absent when the
  base was read fine or never needed). A call that only drops entries still
  commits.

Known limits of the current design:

- To apply withdrawn tombstones from the CLI, run
  `apra-fleet kb import --ref refs/remotes/origin/main --base-branch main`
  (after fetching). Both values go to `kb_import`, which validates them with
  its own schema (an invalid value exits 1). Without `--base-branch` the base
  is `refs/remotes/<remote>/HEAD`, which a clone not made by `git clone` often
  lacks; the tombstones are then deferred and the CLI prints the warning.
- A withdrawal never touches the local row, so the local KB keeps the entry
  CONFIRMED until the merged bible is imported.
- An id the base bible carries, demoted locally because of another branch's
  claim, still gets a demoted tombstone; this leak remains until the sprint
  engine stops demoting before merge.

## Forward-only enforcement (no migration)

The gate is forward-looking. The KB may contain historical entries that were written
directly at CONFIRMED before the gate existed; these are NOT rewritten or migrated.
Enforcement applies only to captures made from the gate onward.

## Exceptions and low-trust paths

- user-directive: a standing instruction the user gives during a
  sprint ("always do X", "never do Y", "we decided Z"). This is the single entry
  type captured at CONFIRMED directly -- the sole exemption from the clamp.
- Auto-harvest: entries produced by the kb_harvest autowire are regex-extracted
  from session transcripts, unreviewed, and always captured at UNVERIFIED. Harvest
  can never mint CONFIRMED -- the same gate covers it.

## HTTP provider

With `kb_setup provider http` the project KB lives on a KB server, and the
guarantees above change:

- Promotes are live for every member at once. A `kb_promote` on the server is
  read by every member's next query; there is no bible in between, and no
  basis-at-HEAD check (the check `kb_export` / `kb_bible_commit` apply) before
  other members see the entry.
- Basis and freshness are checked against the SERVER's checkout: capture's
  basis check and context-cache freshness hash the files in the folder the
  server runs in, not the member's checkout.
- The shared bearer token is the only credential. Anyone holding it can read
  and write every entry on that server. The owner tags that scope a member's
  reads (`member:<uuid>`) are asserted by the client, so they keep agent
  sessions apart; they do not stop a holder of the token.
- Promote is by id and fleet does not tag-check it over HTTP: `kb_promote`
  sends the id, and the server enforces project scope (and any per-caller
  scope it keeps), refusing an id outside it. A promote from another project
  is refused (409, `E-KB-HTTP-PROJECT-MISMATCH`) and the entry keeps its tier.
  The bundled `kb-server` has no per-member scope, so within its one project a
  member can promote any id it holds.
- A server serves one project; requests carry their project slug
  (`X-KB-Project`) and any other project is refused with 409
  (`E-KB-HTTP-PROJECT-MISMATCH`).

## Routing guidance: which tool for which situation

The KB's confidence-lowering surface is short and each tool has exactly one
job; do not reach for the wrong one:

- **The entry is still broadly right, just less certain than CONFIRMED
  claims** (basis unchanged, a re-check turned up a narrower case) ->
  `kb_demote`. Lowers CONFIRMED to INFERRED, nothing else, with a reason.
- **The entry is actively wrong** -> `kb_feedback` (flags it and marks it
  stale for human review, but never touches confidence) or, when it forms a
  genuine contradiction with another entry and you know which one wins,
  `kb_resolve_contradiction` (retires the loser outright; still a validity
  transition, not a confidence change).
- **You are discarding an unconfirmed (UNVERIFIED/INFERRED) capture that was
  never worth promoting** -> `kb_discards` (the reviewer's structured-output
  judgement) or directly `kb_invalidate` (`{ids}` -- sets `superseded_at`,
  never deletes).

`kb_demote` is the only one of these that can ever lower a CONFIRMED entry's
stored confidence, and it can only ever lower it to INFERRED.

## The kb_maintainer grant protects CONFIRMED entries from member sessions

A member session (one without the kb_maintainer grant) can neither mint nor
retire CONFIRMED entries:

- `kb_reconcile_prefilter` is a maintainer-only tool (it sits in the maintainer
  tool set of the member tool allowlist), and the reconciler tag profile grants
  no write tools.
- `kb_import` with an explicit `path` other than the session's own bible is
  refused with `E-KB-MAINTAINER-REQUIRED` unless the session holds the grant.
- `kb_invalidate` (by `ids` or by `files`) keeps CONFIRMED entries live and
  reports them in `refused`; the underlying provider `discard` and `invalidate`
  take a keep-CONFIRMED flag, so the guarantee holds below the tool layer.
- `kb_capture` with `supersedes` never retires a CONFIRMED target (whoever
  owns it): the capture links to it (`refines`, both live) and lists it in
  `refused`. A non-CONFIRMED target is still retired. Over a remote KB
  provider the grant cannot be conveyed, so `supersedes` is dropped entirely.
- `kb_import` with no path, or with the own path, reads the bible as committed
  at `HEAD`, never the member-writable work-tree file; when a work-tree bible
  has no committed copy it imports nothing (`E-KB-MAINTAINER-REQUIRED`).
- Committed alone is not trusted: the member controls its own `.git`, so it
  could commit a hand-made bible locally, import it, and `git reset` the commit
  away with nothing ever pushed for review to see. The no-path import is
  therefore gated on a trust anchor outside the checkout. The hub-side
  per-repo KB database (table `trusted_bible_blobs`) records the git blob id
  of every COMMITTED bible the maintainer side writes or imports:
  `kb_bible_commit`, and `kb_import` from a FULL session or the kb_maintainer
  session. A member session without the grant only reads that record. When
  the blob id of the committed bible is not recorded, the import fails with
  `E-KB-MAINTAINER-REQUIRED` naming the unrecorded blob, and nothing is
  imported. It refuses rather than clamping CONFIRMED entries to a lower tier,
  because a clamped row would occupy its id and the import's id-exists skip
  would then keep the genuine CONFIRMED entry out later.
- The maintainer's work tree is never a source of trust. A doer sharing the
  maintainer folder can hand-edit `.fleet/kb-canonical.json`, so:
  `kb_bible_commit` builds the new bible from the bible committed at `HEAD`
  (hash-verified blob; none committed is an empty bible) plus the queued ids,
  demotions, withdrawals and restores only -- a work-tree file that differs
  from `HEAD` is ignored (logged) and overwritten when the call writes -- and
  it records only the blob it committed, when `HEAD` holds exactly the bytes
  it wrote (no commit, nothing recorded). A grant `kb_import` without `ref`
  records the file it reads only when its bytes are the bible committed at
  `HEAD` (it records that `HEAD` blob); a work-tree or explicit-`path` file
  that differs from `HEAD` is still imported at bible confidence by that
  grant session, but never recorded as trusted. `kb_session_prime`'s
  cold-seed (bible entries reach prompts as CONFIRMED on a cold KB) reads the
  bible committed at `HEAD` too (hash-verified): a work-tree file that differs
  is ignored (logged), and with no committed copy, or a failed verification,
  nothing is seeded (logged with the reason).
- The object store is member-writable too: a replace ref
  (`git replace <trusted> <forged>`), an overwritten loose object, an
  alternates entry or a crafted pack can make git return other bytes for a
  trusted id. So the blob is read with `--no-replace-objects` and its bytes
  are hashed in-process (`blob <len>\0<bytes>`, sha1 or sha256 by id length)
  and refused unless they equal the id checked. Ids recorded as trusted are
  likewise computed in-process from the exact bytes written or parsed, never
  by `git hash-object` on a path (which would re-read the file and run the
  checkout's member-configured clean filters).

### Bootstrap

- A clone (including a fresh one) whose bible was published by the
  kb_maintainer's `kb_bible_commit` on this hub carries a recorded blob id and
  imports normally.
- A bible this hub has never seen (a fresh hub, or a bible merged in from
  another hub) is seeded by the engine's sprint-start priming: it imports the
  bible through the repository's kb_maintainer session, which holds the grant,
  so the import records the blob id. That import passes
  `ref: "refs/remotes/origin/<base branch>"`, so it reads the bible committed
  on the base branch (hash-verified), never the maintainer's work tree or
  `HEAD`. Priming runs before anything cleans the maintainer's checkout:
  launch alignment runs only for multi-member legacy launches (not for a
  single-member or `--sync` sprint), branch-ensure's WIP autostash runs after
  priming, and a reused local sprint branch keeps local-only commits. With no
  base branch the engine makes no grant import at all.

### Remaining exposure

- The base branch's remote-tracking ref is only as fresh as the member's last
  fetch, and like every ref it lives in the member-writable `.git`; a process
  that rewrites it deliberately is outside this model (next point).
- For a remote member, kb tools run through `apra-fleet call` on the member's
  own host, so the "hub-side" KB database holding `trusted_bible_blobs` is a
  file on the member's own machine, writable by the member's OS user (and so
  by an agent running there). The `--kb-maintainer` flag of `apra-fleet call`
  is not authenticated either: an agent on the member host can open the
  grant session itself. Both are known limits: the grant is a routing guard
  that keeps agent sessions off the CONFIRMED-minting paths, not a security
  boundary against a process running as the member's user.
- A member session without the grant cannot get a bible imported at
  CONFIRMED that the maintainer side did not commit or import from a
  committed copy, and an uncommitted work-tree edit in the maintainer folder
  is never recorded as trusted (see above). What a commit on `HEAD` holds is
  trusted once the maintainer side commits or imports it: a process that can
  commit in the maintainer checkout is outside this model. A local process with access to the hub (which can open
  a FULL session or write the database file) is outside this model, as for
  the grant itself.
