/**
 * DoltSync -- the SINGLE permitted dolt command surface for fleet-sprint.
 *
 * SCOPE / INVARIANT (apra-fleet-417.2, apra-fleet-417.2.1)
 * -------------------------------------------------------
 * Every `bd dolt pull` / `bd dolt push` this orchestrator ever issues, and
 * every dolt merge-conflict decision it ever takes, MUST go through this
 * module. No other file -- runner.js included -- may spawn a `bd dolt ...`
 * command directly, and no other file may re-implement classification, retry,
 * gating, or conflict handling for one. runner.js keeps only purpose-level
 * calls (syncBefore / syncAfter / status); the mechanics live here.
 *
 * WHY: before this module the same bracket logic was inlined in runner.js and
 * reached from ~12 call sites, so a fix to retry/gating/conflict behavior had
 * to be replayed at each of them and drifted in practice. One module with one
 * documented entry point per PURPOSE (not per command) makes that impossible.
 *
 * PUBLIC API (the only supported entry points -- see the bottom of this file)
 * --------------------------------------------------------------------------
 *   syncBefore(member, opts)  -- freshen `member`'s beads clone before it is
 *                                read from or dispatched (D-pull bracket).
 *                                `opts.readinessGate: true` (apra-fleet-417.5
 *                                rename of `healthGate`, ADR Decision 2)
 *                                selects the pre-flight beads-health variant,
 *                                which additionally composes the actionable
 *                                "beads DB diverged" diagnosis line.
 *   syncAfter(member, opts)   -- publish `member`'s beads mutations (D-push
 *                                bracket, mutex-serialized, with the single
 *                                bounded first-successful-pusher-wins
 *                                reconcile).
 *   status(member, opts)      -- read-only probe: is this clone actually wired
 *                                to a shared beads remote? Issues no dolt
 *                                command and never throws.
 *
 * FAULT-TOLERANCE POLICY (apra-fleet-417.3.1): syncBefore/syncAfter return a
 * STRUCTURED OUTCOME `{ ok, kind, degraded, degradedKind, detail, ... }` and
 * are DEGRADED BY DEFAULT -- an unresolved sync failure does not throw, it
 * reports `degraded: true` (with `degradedKind` carrying the ADR's
 * backend-neutral failure taxonomy, apra-fleet-417.5) and lets the sprint
 * continue. A call site that must still hard-abort says so explicitly with
 * `fatal: true` (and `readinessGate: true` implies it). See the "Structured
 * outcomes and the bounded DEGRADED-BUT-NON-FATAL path" section near the
 * bottom of this file.
 *
 * The lower-level primitives (doltPullBefore / preflightBeadsHealthGate /
 * doltPushAfter / classifyDoltFailure / extract*) stay exported because the
 * unit suites drive them directly and 417.2.2 migrates call sites onto the
 * purpose-based API incrementally; they are IMPLEMENTATION DETAIL of the three
 * entry points above, not a second supported surface.
 *
 * CONFLICT-RECOVERY DISPOSITION (docs/dolt-sync-redesign.md Parts 2.2/2.4)
 * -------------------------------------------------------------------------
 * The old 3-tier ladder (dolt-recovery.mjs Path A, dolt-recovery-path-b.mjs
 * Path B, dolt-recovery-tier2.mjs Tier 2 + docs/dolt-tier2-runbook.md) is
 * RETIRED, not merely rewired. In production it could never resolve anything:
 * Path A threw its precondition guard on every invocation (no sql runtime was
 * ever injected at its call site), Path B was hard-disabled for a correct
 * reason, and Tier 2 only DISPATCHED an LLM -- it never verified, so
 * recoverDoltConflict() returned `ok: false` by construction, 100% of the
 * time. Worse, its teardown was an instruction step an agent could abandon
 * mid-procedure (apra-fleet-5mqg).
 *
 * It is replaced by ONE deterministic function: settleDoltConflicts()
 * (fleet-sprint/dolt-settle.mjs), total over every row-level conflict shape
 * this data model can produce -- no gates, no allowlist, no escalation, no
 * LLM -- with a real `finally` teardown. This module holds it as
 * `opts.settle`: a zero-argument callback (buildSettleCallback(), same file)
 * that RESOLVES on a verified recovery, because settle itself republishes and
 * verifies before returning.
 *
 * Where it is wired -- BOTH divergence terminals, not just the push side:
 *   - doltPushAfter()'s terminal, where a divergence outlives the bounded
 *     first-successful-pusher-wins reconcile (where the ladder used to sit).
 *   - doltPullBefore()'s diverged terminal, which had NO recovery at all: a
 *     clone wedged by an earlier failed reconcile used to hard-abort the next
 *     sprint at the readiness gate (preflightBeadsHealthGate delegates here,
 *     so it inherits the same self-heal).
 *   - repair(), the operator/tool entry point -- same one implementation.
 *
 * Kept unchanged on purpose: with NO `settle` callback wired, both brackets
 * behave exactly as before (the typed error propagates immediately), so the
 * degraded-by-default path (apra-fleet-417.3.1) and every existing call site
 * keep their prior semantics.
 *
 * ASCII only.
 */

import { DoltDivergedError, DoltSyncError, DoltUnrelatedHistoryError, DoltWindowsSpawnLimitError, DoltLockHeldError, DoltPushRaceError, DoltSyncTimeLimitError, UnpublishedSchemaMigrationsError, DOLT_CREDENTIAL_REMEDY, BEADS_FLATTEN_RECOVERY_REFUSED_CODE, VCS_FAILURE_KINDS } from './errors.mjs';
import { bdSyncCommandFor, normalizeMemberTarget, UNRESOLVED_MEMBER_TARGET, withSyncHeartbeat, stripSyncHeartbeat, bdSyncIdFor } from './bd-sync-command.mjs';
import { buildLockHolderProbe, parseLockHolderProbe, describeLockProcess } from './beads-lock-probe.mjs';
import { classifyFailure, toDoltVerdict, commandBinary } from './vcs-module.mjs';
import { recoverFlattenedClone, restoreLeftoverFlattenBackup, resolveRecoveryShell } from './beads-flatten-recovery.mjs';
import { buildSettleCallback } from './dolt-settle.mjs';
import { ParentLinkRestoreError } from './parent-link-guard.mjs';

// ---------------------------------------------------------------------------
// Dolt sync brackets: D-pull / D-push
// ---------------------------------------------------------------------------
//
// The beads database is a Dolt database that every member syncs through a
// shared remote, orthogonally to the git code branch. Where the git brackets
// keep each member's *code checkout* current, these keep each member's *beads
// clone* current: a D-pull before every dispatch/read that consumes beads
// state, and a D-push after every step that mutates it.
//
// The most divergence-sensitive read in the runner is the orchestrator's
// post-streak `bd show` verification (verifyDoerStreakClosed): a remote doer
// closes its beads in ITS OWN clone and D-pushes them, so without an
// orchestrator-side D-pull immediately before that read the orchestrator reads
// its own stale (still-open) copy and falsely marks every remote doer streak
// FAILED.
//
// Conflict policy, deliberately NOT per-conflict judgment: D-push is
// first-successful-pusher-wins. A member whose push is rejected is the loser
// and reconciles MECHANICALLY -- it D-pulls the winner's state (ours/theirs
// fixed by which clone is resolving, never a human/LLM decision) then re-pushes
// exactly once. A divergence that outlives that one bounded reconcile is a hard
// DoltDivergedError, never retried blindly -- the mirror of the git
// single-writer stance.
//
// Every `bd dolt` command is issued via the injected command() with an explicit
// member_name -- agents never sync beads themselves; the orchestrator brackets
// each dispatch. `command` is dependency-injected so unit tests can drive these
// helpers with a mock command() and no live Dolt server.

// apra-fleet-647.1.3.2: the DOLT_*_PATTERNS lists that used to live here
// (DOLT_NO_REMOTE_PATTERNS, DOLT_EMPTY_REMOTE_PATTERNS,
// DOLT_REMOTE_UNREACHABLE_PATTERNS, DOLT_AUTH_PATTERNS, DOLT_DIVERGED_PATTERNS,
// DOLT_TRANSIENT_PATTERNS) are GONE -- classifyDoltFailure() below delegates
// to VCSModule.classifyFailure(raw, { provider: 'dolt' }), the ONE place VCS
// stderr is parsed. The 'dolt' provider (./vcs-providers/dolt.mjs) carries
// every one of those six tables VERBATIM, plus their own precedence (auth
// checked BEFORE diverged -- see that file's header for the live incident
// this ordering prevents, apra-fleet-spp), so this is a delegation, not a
// behavior change.

/**
 * Best-effort extraction of the remote URL named in a remote-unreachable
 * `bd dolt` failure, for the named diagnosis message. Returns null when the
 * output carries no recognizable URL.
 *
 * @param {string} output - the raw stderr/stdout of the failed `bd dolt` command
 * @returns {string|null}
 */
export function extractDoltRemoteUrl(output) {
    const text = String(output == null ? '' : output);
    const quoted = text.match(/the remote: \S+ '([^']+)' could not be accessed/i);
    if (quoted) return quoted[1];
    const scheme = text.match(/(?:file|https?|git\+https?|ssh):\/\/[^\s'"]+/i);
    if (scheme) return scheme[0];
    return null;
}

/**
 * Classify a failed `bd dolt` command's output into the failure classes the
 * Dolt brackets route differently. Thin adapter over
 * VCSModule.classifyFailure(raw, { provider: 'dolt' }) + toDoltVerdict(),
 * mapping the neutral kind taxonomy onto this module's legacy verdict
 * vocabulary with NO verdict change from the deleted pattern-list classifier.
 * The 'dolt' provider's own `precedence` (./vcs-providers/dolt.mjs) preserves
 * this function's documented check order: no-remote, empty-remote,
 * remote-unreachable, THEN auth (before diverged -- apra-fleet-spp /
 * apra-fleet-417.3.1), THEN diverged, THEN transient.
 *
 * @param {string} output - the raw stderr/stdout of the failed `bd dolt` command
 * @returns {'no-remote'|'empty-remote'|'remote-unreachable'|'unrelated-history'|'auth'|'diverged'|'transient'|'unknown'}
 */
export function classifyDoltFailure(output) {
    return toDoltVerdict(classifyFailure(output, { provider: 'dolt' }).kind);
}

/**
 * Query whether `member`'s bd-level `sync.remote` setting is currently
 * configured.
 *
 * Deliberately independent of Dolt's raw remote wiring and of
 * classifyDoltFailure's stderr pattern matching: a miswired Dolt-level remote
 * can still make a real `bd dolt push` attempt and fail with a credentials
 * error that classifies as 'auth' rather than 'no-remote', even when the
 * bd-level sync.remote for this clone is neutralized and nothing is supposed to
 * be pushed. Consulting the bd-level setting directly closes that gap
 * regardless of what Dolt's own remote list says.
 *
 * Uses `bd config get sync.remote --json` via the injected command() with an
 * explicit member_name, rather than reading config.yaml off disk, because
 * command() is the only member-scoped I/O this runner has -- a member's clone
 * is not assumed to be locally readable.
 *
 * Fails CLOSED: a failed command(), a failSoft error result, or output that
 * cannot be positively parsed as `{ value: '' }` is all treated as CONFIGURED
 * (returns true). "Not configured" is only ever reported on a positively
 * confirmed empty `value` from a clean JSON parse, because a false positive
 * here would silently swallow a genuine D-push failure on a real,
 * actively-synced clone.
 *
 * @param {string} member
 * @param {{ command: Function, log?: Function }} opts
 * @returns {Promise<boolean>}
 */
export async function isMemberSyncRemoteConfigured(member, opts) {
    return (await readMemberSyncRemote(member, opts)).configured;
}

// ---------------------------------------------------------------------------
// sync.remote probe memoization (apra-fleet-akuv)
// ---------------------------------------------------------------------------
//
// `bd config get sync.remote --json` used to be spawned FRESH on every call --
// once per D-pull pre-gate, once per D-push pre-gate, once per status() probe,
// and every dispatch is bracketed -- which measured out at roughly 90-160
// spawns (about 0.6s each) per sprint re-reading a value that never changes
// mid-run. A codebase-wide search confirmed no production path in this package
// writes sync.remote during a live sprint; only test fixtures and one-time
// setup/seed scripts do. So the result is memoized PER MEMBER for the process
// lifetime, with explicit invalidation rather than a TTL (a TTL would re-add
// spawns for no real safety).
//
// WHAT IS CACHED, deliberately narrow: ONLY a positively parsed answer -- a
// clean JSON parse of the command's output. Every fail-safe path (command()
// threw, a failSoft error result, no output at all, unparseable output) reports
// "configured" WITHOUT caching, so a transient probe failure can never pin the
// fail-safe answer for the rest of the run; the next call re-probes. This
// preserves isMemberSyncRemoteConfigured's fail-CLOSED contract exactly.
//
// INVALIDATION -- three HARD seams that drop BOTH this memo and the member's
// recorded remote-tip fingerprint (see the invariant below), plus one SOFT
// seam that drops nothing and instead marks the member for a lazy re-check:
//   1. noteMemberCommand() -- called from the runner's central command()
//      wrapper; drops the entry for any `bd config set` / `bd dolt remote` /
//      `bd init` / `bd bootstrap` the ORCHESTRATOR issues against that member.
//   2. the auth self-heal path in runDoltStep(), when onAuthFailure fires for
//      a member (re-provisioning credentials can rewire the remote).
//   3. repair(), the operator/tool remediation entry point.
//   4. (soft) noteMemberDispatchCompleted() -- called from the runner's
//      central agent() wrapper the moment ANY dispatch to a member settles.
//      A dispatched agent runs its `bd` commands in its own session on the
//      member, never through the command() wrapper, so seam 1 cannot see an
//      agent-side `bd config set sync.remote`. This seam therefore marks the
//      member DISPATCHED-SINCE-VERIFIED; the memo stays, and is re-read
//      (one `bd config get`, a plain config.yaml read) only at the one
//      decision a stale answer could turn into stale DATA -- the moment a
//      D-pull is about to be SKIPPED on the strength of the fingerprint. See
//      noteMemberDispatchCompleted for why this is the right trigger and
//      why an unconditional per-dispatch wipe was replaced.
//
// INVARIANT: the hard seams forget the two per-member memos (this one and
// lastSyncedTips) TOGETHER. Any event that can rewire a member's remote or
// replace its local clone invalidates both; a seam that dropped only one
// would leave a fingerprint that was minted against the other, stale, answer.
// The fingerprint additionally carries the URL it was minted against, so a
// memo that is later re-read to a DIFFERENT url can never validate it.
//
// The same cache entry carries the remote URL, which the remote-tip
// fingerprint (see readRemoteDoltTip below) needs -- one probe answers both
// questions, so the fingerprint costs no extra `bd config get`.

/** member -> { configured: boolean, url: string|null } (positively parsed only) */
const syncRemoteCache = new Map();

/** Members dispatched to since their sync.remote memo was last POSITIVELY
 *  read. Set by noteMemberDispatchCompleted(); cleared by any positive
 *  re-read of the memo and by the hard seams. Consulted only on the
 *  D-pull skip path (see confirmSkipAfterDispatch). */
const dispatchedSinceVerified = new Set();

/** Commands whose success can change a member's bd-level sync.remote wiring.
 *
 *  Deliberately NOT left-anchored (dolt sync budget review round 2, item 5):
 *  member-bound command strings are routinely COMPOUND, because a member's cwd
 *  has to be established in the same string (its shell may be PowerShell or a
 *  POSIX shell). scripts/dolt-settle-integration.mjs already issues exactly
 *  that shape --
 *    cd "<dir>" && bd dolt remote add origin "<url>" && bd config set sync.remote "<url>"
 *    Set-Location "<dir>"; bd dolt remote add origin "<url>"; bd config set ...
 *  -- both of which the old `^\s*bd` anchor silently failed to recognize,
 *  leaving a rewired member answering from a stale memo. The leading
 *  `(?:^|[\s;&|(])` keeps the match word-bounded (so `abd bootstrap` or
 *  `--bd init` never match) while allowing anything to precede the invocation.
 */
const SYNC_REMOTE_INVALIDATING_COMMAND_RE = /(?:^|[\s;&|(])bd\s+(?:config\s+set|dolt\s+remote|init|bootstrap)\b/i;

/**
 * Drop the memoized sync.remote answer for `member` (or for every member when
 * called with no argument -- test hygiene, and the operator-repair path).
 *
 * @param {string} [member]
 * @returns {number} how many cache entries were dropped
 */
export function invalidateSyncRemoteCache(member) {
    if (member === undefined) {
        const n = syncRemoteCache.size;
        syncRemoteCache.clear();
        return n;
    }
    return syncRemoteCache.delete(member) ? 1 : 0;
}

/**
 * Invalidation seam for the runner's central command() wrapper: hand every
 * member-bound command string here and the sync.remote memo is dropped when the
 * command could have rewired that member's remote. A non-matching command (the
 * overwhelming majority) is a cheap regex test and no cache change.
 *
 * The recorded remote-tip fingerprint is dropped alongside the memo (dolt sync
 * budget review round 2, item 4): `bd init` / `bd bootstrap` can REPLACE the
 * member's local Dolt clone outright, and a freshly recreated (empty) clone is
 * not current with anything -- yet the remote tip it is compared against has
 * not moved, so a surviving fingerprint would match and skip the very pull that
 * clone needs most. Forgetting it only ever costs one real pull.
 *
 * @param {string} member
 * @param {string} cmd
 * @returns {boolean} whether the command invalidated the memo
 */
export function noteMemberCommand(member, cmd) {
    if (typeof member !== 'string' || member.length === 0) return false;
    if (typeof cmd !== 'string') return false;
    if (!SYNC_REMOTE_INVALIDATING_COMMAND_RE.test(cmd)) return false;
    forgetMemberSyncState(member);
    return true;
}

/**
 * Drop BOTH per-member memos (the sync.remote answer and the recorded
 * remote-tip fingerprint) for `member`. The one primitive every invalidation
 * seam calls, so the two can never drift apart.
 *
 * @param {string} member
 */
function forgetMemberSyncState(member) {
    invalidateSyncRemoteCache(member);
    clearLastSyncedTip(member);
    dispatchedSinceVerified.delete(member);
    tipProbeFailures.delete(member);
}

/**
 * Soft invalidation seam for the runner's central agent() wrapper: called
 * once per dispatch, the moment the dispatch settles (fulfilled OR rejected),
 * and BEFORE the post-dispatch D-push bracket for that member runs. Marks
 * `member` as dispatched-since-verified. It forgets NOTHING.
 *
 * THE DESIGN DECISION (dolt sync budget review round 4). Round 3 made this
 * seam an unconditional wipe of both memos, on the argument that an agent
 * runs its `bd` commands in its own session (invisible to noteMemberCommand)
 * and might `bd bootstrap` / `bd init` / `bd config set sync.remote` the
 * member's clone. Combined with "a push never mints a fingerprint" (correct,
 * see doltPullBefore's section comment), that left the fingerprint EMPTY at
 * the start of every dispatch bracket -- the module's primary path -- and
 * re-spawned `bd config get` once per dispatch (the golden mock-sprint
 * transcript went from 1 probe to 14). The primary path then paid one
 * ls-remote MORE than before this feature existed and skipped nothing.
 *
 * The wipe was the wrong tool because the hazards it guarded are not what
 * they were assumed to be. Taking each agent-side event in turn, against
 * what bd actually does (verified against the beads source):
 *
 *   * `bd bootstrap` -- the one self-heal this repo's agent instructions
 *     prescribe ("database exists" -> retry with `--database <name>`) -- is
 *     NON-DESTRUCTIVE. With a DB present it validates and reports; it never
 *     replaces the clone. Where it does create a DB it CLONES it from the
 *     configured sync.remote, i.e. the result is current with the remote by
 *     construction. In neither case can a fingerprint that still equals the
 *     remote's tip describe a clone that is not at that tip. A surviving
 *     fingerprint stays TRUE across a bootstrap.
 *   * `bd init` REFUSES on an existing DB unless forced (`--reinit-local` /
 *     `--force`). A forced re-init yields a clone with an UNRELATED history:
 *     no `bd dolt pull` can bring it current (there is nothing to
 *     fast-forward), so skipping that pull changes nothing, and the clone's
 *     next push diverges into the terminals that already forget the tip and
 *     run settle. The fingerprint is not the deciding factor there either.
 *   * `bd config set sync.remote <other>` -- the ONE event where a skip would
 *     suppress a pull that WOULD have helped (the clone should now follow a
 *     different remote). This is handled, not accepted: the fingerprint is
 *     bound to the URL it was minted against, and a member marked here has
 *     its sync.remote RE-READ before any skip is taken on its fingerprint
 *     (confirmSkipAfterDispatch). A changed URL forgets the fingerprint and
 *     forces a real pull; an unreadable answer forces a real pull too.
 *
 * WHY LAZY, AND WHY ONLY ON THE SKIP PATH. A stale memo can only turn into
 * stale DATA at one decision: "skip this pull". Every other consumer fails
 * closed -- a wrong "configured" answer merely issues a real pull/push
 * against whatever remote bd itself has configured, which is the right
 * remote regardless of what we cached. So the re-read is paid exactly where
 * it buys correctness: once per skip-after-dispatch (one `bd config get`, a
 * plain config.yaml read with no Dolt engine start, instead of a real pull
 * that opens the whole chunk store), never per dispatch. A bracket whose
 * remote tip MOVED pays nothing extra; consecutive orchestrator-side reads
 * with no dispatch in between pay nothing extra. The golden transcript is
 * back to one probe per member per process.
 *
 * THE ABSENT CASE (round-4 review, finding 1). A member whose sync.remote
 * was positively ABSENT when first read never reaches the skip path -- both
 * pre-gates take the no-remote exit first -- so the lazy re-check above
 * cannot cover it, and a first cut of this design accepted that as
 * residual. It is not acceptable: an agent that wires a remote mid-dispatch
 * (a `bd init --remote` / `bd config set sync.remote` in its own session)
 * would leave every later D-push of that member reporting `{ ok: true,
 * skipped: true, reason: 'no-remote' }` -- success -- while its bead closes
 * never left the clone, for the rest of the process. So a memoized ABSENT
 * answer is re-read once after any dispatch to the member, at the next
 * pre-gate (readMemberSyncRemote). Cost: one config.yaml read per dispatch,
 * paid ONLY by members with no remote (sandboxes, the no-remote mock
 * sprint -- whose golden transcript therefore shows one probe per dispatch);
 * a member with a remote still pays one probe per process.
 *
 * @param {string} member
 * @returns {boolean} whether the member was marked (false for a non-member)
 */
export function noteMemberDispatchCompleted(member) {
    if (typeof member !== 'string' || member.length === 0) return false;
    dispatchedSinceVerified.add(member);
    return true;
}

/**
 * Has `member` been dispatched to since its sync.remote memo was last
 * positively read? Exposed for tests and operator tooling.
 * @param {string} member
 * @returns {boolean}
 */
export function isMemberDispatchedSinceVerified(member) {
    return dispatchedSinceVerified.has(member);
}

/**
 * Read `member`'s bd-level sync.remote, memoized per member (see the section
 * comment above). Returns both the fail-closed boolean the pre-gates consult
 * and the remote URL string the tip fingerprint needs.
 *
 * `configured: true` with `url: null` means "could not be positively read, so
 * treated as configured" -- the fail-safe answer, never cached. `positive`
 * says whether the answer came from a clean parse (live or memoized) rather
 * than the fail-safe fallback.
 *
 * `opts.verify: true` bypasses the memo and re-reads the member (the lazy
 * post-dispatch check, see confirmSkipAfterDispatch). Any positive read --
 * a cache miss or a verify -- refreshes the memo and clears the member's
 * dispatched-since-verified mark.
 *
 * @param {string} member
 * @param {{ command: Function, log?: Function, verify?: boolean }} opts
 * @returns {Promise<{ configured: boolean, url: string|null, positive: boolean }>}
 */
export async function readMemberSyncRemote(member, opts) {
    const { command, log = () => {}, verify = false } = opts;
    const cached = verify ? undefined : syncRemoteCache.get(member);
    // A memoized ABSENT answer is re-read once after any dispatch to the
    // member (round-4 review, finding 1). Nothing downstream of a cached
    // "absent" ever reaches the fingerprint's lazy re-check -- both pre-gates
    // take the no-remote exit first -- so an agent that wires a remote
    // mid-dispatch would otherwise leave every later D-push of that member
    // reporting a benign no-remote skip while its bead closes never left the
    // clone. A memoized PRESENT answer needs no re-read here: a wrong
    // "configured" answer fails closed (a real pull/push against whatever
    // remote bd itself has), and the skip path re-verifies on its own.
    const absentAfterDispatch = cached && cached.configured === false && dispatchedSinceVerified.has(member);
    if (cached && !absentAfterDispatch) return { ...cached, positive: true };

    let res;
    try {
        res = await command('bd config get sync.remote --json', { member_name: member, silent: true, failSoft: true });
    } catch (err) {
        log(`[Dolt] could not query bd-level sync.remote for member '${member}' (fail-safe: treating as configured): ${err.message}`);
        return { configured: true, url: null, positive: false };
    }
    if (res && typeof res === 'object' && res.ok === false) {
        log(`[Dolt] 'bd config get sync.remote' failed for member '${member}' (fail-safe: treating as configured): ${res.error}`);
        return { configured: true, url: null, positive: false };
    }
    const output = res && typeof res === 'object' ? res.output : res;
    if (!output) {
        // No output to positively parse (e.g. a no-op/unmocked command()):
        // sync.remote cannot be confirmed absent, so do not treat it as
        // neutralized -- and do not cache a non-answer.
        return { configured: true, url: null, positive: false };
    }
    let parsed;
    try {
        parsed = JSON.parse(output);
    } catch (err) {
        log(`[Dolt] could not parse 'bd config get sync.remote --json' output for member '${member}' (fail-safe: treating as configured): ${err.message}`);
        return { configured: true, url: null, positive: false };
    }
    const value = typeof parsed.value === 'string' ? parsed.value.trim() : null;
    const entry = {
        configured: !(value !== null && value.length === 0),
        url: value !== null && value.length > 0 ? value : null,
    };
    // Only a positively parsed answer is memoized -- and a positive read is
    // by definition a verification, so the dispatch mark is cleared with it.
    syncRemoteCache.set(member, entry);
    dispatchedSinceVerified.delete(member);
    return { ...entry, positive: true };
}

// Bounded exponential backoff between TRANSIENT retries (apra-fleet-417.3.1).
// A network blip, a busy dolt-server or a held row lock is not cleared by an
// instant re-issue -- the previous code retried with zero delay, which turned
// the bound into "fail twice as fast". Delay is attempt-indexed and capped, and
// `sleep` is injectable so unit suites never actually wait.
//
// apra-fleet-ka1u follow-up: a live Windows machine-wide git.exe spawn outage
// (fork/exec ... "Not enough memory resources") was directly measured to last
// 1-3 MINUTES per occurrence (fleet supervisor log analysis), during which
// essentially every dolt-initiated git spawn fails -- not an isolated blip.
// The original 8s cap meant even 5 retries covered at most ~15s of backoff,
// structurally unable to span an outage an order of magnitude longer; the
// sprint kept dying with retries correctly firing but exhausted. Raised to
// 30s so a realistic retry budget can actually outlast one of these windows
// instead of just softening it.
//
// TIME-BOXED, NOT COUNT-BOXED (dolt sync budget review, section A.3)
// -------------------------------------------------------------------------
// Widening the ladder to `maxTransientRetries = 8` with a 30s cap fixed the
// spawn-outage case but applied that budget to EVERY transient kind, and the
// cost was demonstrated immediately: the unit suite went from 80s to 6m15s,
// because an ordinary transient in a test fixture now walked the full 8-retry
// x 30s-cap ladder (91.5s of pure sleep in one exhausted ladder, before
// counting the 600s per-attempt timeout). The retry budget was never really
// about a COUNT -- it was about spanning a wall-clock outage window.
//
// So the ladder is split by error CLASS, and only the class that motivated the
// widening gets the long budget:
//
//   * SPAWN OUTAGE (`fork/exec ...`, "Not enough memory resources") -- the OS
//     refused to start git.exe at all. Retried against a WALL-CLOCK budget
//     (DOLT_SPAWN_OUTAGE_BUDGET_MS, 3 min, matching the measured 1-3 min
//     window) with the 30s backoff cap. The bound is elapsed time, so it is
//     the same 3 minutes whether each attempt returns instantly or sits on a
//     long timeout -- the old count-based bound multiplied out to a worst case
//     of 9 attempts x the 600s step timeout.
//   * EVERY OTHER TRANSIENT (network blip, busy server, held row lock) keeps
//     the short ladder it always had before the widening: 5 retries, 8s cap.
//     These were never the failure the long budget was bought for, and giving
//     them the long one is exactly what caused the suite regression.
//
// `maxTransientRetries` still bounds the generic class and is still honored
// when a caller passes it explicitly, so every existing test seam keeps
// working; only the DEFAULT drops back from 8 to the pre-widening 5.
//
// ROUND-3 CORRECTION (dolt sync budget review round 3, item 4): "honored when
// passed explicitly" now applies to BOTH classes. The round-2 cut let an
// explicit `maxTransientRetries` cap only the generic ladder while the
// spawn-outage ladder ignored it and always ran to its own wall-clock budget
// and 30-attempt backstop -- a caller asking for a tight bound could still sit
// in a 3-minute retry loop. An explicit value is now a hard attempt cap on the
// spawn-outage ladder too (min(explicit, DOLT_SPAWN_OUTAGE_MAX_RETRIES), with
// the wall-clock budget still applying on top). Left UNSPECIFIED -- the
// production default, since no runner call site passes it -- the spawn-outage
// class keeps the full wall-clock budget; the "hard attempt backstop" below is
// then the only count in play. runDoltStep() therefore distinguishes "not
// passed" (undefined) from "passed", which is why the bracket entry points no
// longer fill in the default themselves.
//
// ROUND-2 CORRECTION (dolt sync budget review round 2, item 3): the first cut
// of this split set the generic default to 2, describing it as "the ladder it
// always had before the widening". That was wrong -- `git show 3f49419b`
// (bump D-pull/D-push transient-retry budget from 1 to 5) shows the
// pre-widening default was 5 (~15.5s of backoff), not 2 (~1.5s). The suite
// regression that motivated the reduction came from the SPAWN-OUTAGE class's
// 3-minute wall-clock budget, a test-fixture problem (fixtures sleeping
// through real backoff), not from this ladder -- so the generic class is back
// at 5 and any slow test injects its own `sleep`/`backoffBaseMs` instead.
const DOLT_BACKOFF_BASE_MS = 500;
const DOLT_BACKOFF_MAX_MS = 30000;

/** Backoff cap for the ordinary transient class -- the pre-widening value. */
const DOLT_GENERIC_BACKOFF_MAX_MS = 8000;

/** Retry count for the ordinary transient class (the default for
 *  `maxTransientRetries`). The pre-widening baseline -- see the note above,
 *  including why the round-1 value of 2 was a mis-restoration. */
export const DOLT_GENERIC_TRANSIENT_MAX_RETRIES = 5;

/** Total wall-clock retry budget for the spawn-outage class, sized to the
 *  measured 1-3 minute Windows git.exe spawn outage with headroom. */
export const DOLT_SPAWN_OUTAGE_BUDGET_MS = 180000;

/** Hard attempt backstop for the spawn-outage ladder. The real bound is the
 *  wall-clock budget above (~10 retries at the 30s cap); this only keeps a
 *  non-advancing clock from spinning. */
const DOLT_SPAWN_OUTAGE_MAX_RETRIES = 30;

/** The spawn-outage class: the OS refused to START the git subprocess, as
 *  opposed to anything that happened once it was running. Deliberately broad
 *  on the `fork/exec` line: any process-spawn refusal is the same class
 *  regardless of the OS's phrasing for why it refused.
 *
 *  Exactly ONE pattern, on purpose (dolt sync budget review round 3, item
 *  5). An earlier cut also matched the Windows wording "Not enough memory
 *  resources" on its own, but that pattern was dead: isSpawnOutageFailure()
 *  only runs on a failure the 'dolt' provider already classified 'transient',
 *  and that provider's TRANSIENT table carries `fork/exec ` and NOT the
 *  memory-resources wording -- so a text with the wording but no fork/exec
 *  line classifies 'unknown', is never retried, and never reaches this
 *  check. It is also redundant in practice: Go's os/exec formats every spawn
 *  refusal as `fork/exec <path>: <os error>`, so the live incident text
 *  (test/dolt-remote-unreachable.test.mjs) always carries both halves on
 *  the same line. Matching fork/exec alone is therefore complete for the
 *  class, and this list stays in lock-step with what can actually arrive. */
const DOLT_SPAWN_OUTAGE_PATTERNS = [
    /fork\/exec /i,
];

/**
 * Is this failure text the spawn-outage class that earns the long wall-clock
 * retry budget? Callers must already have classified the failure as
 * 'transient'; this only sub-classifies WITHIN that verdict and never widens
 * what counts as retryable (see DOLT_SPAWN_OUTAGE_PATTERNS for why the list
 * must not carry a pattern the provider's TRANSIENT table cannot deliver).
 *
 * @param {string} output - raw stderr/stdout of the failed command
 * @returns {boolean}
 */
export function isSpawnOutageFailure(output) {
    const text = String(output == null ? '' : output);
    return DOLT_SPAWN_OUTAGE_PATTERNS.some((re) => re.test(text));
}

/** The Windows CreateProcess ERROR_NOT_ENOUGH_MEMORY wording. */
const WINDOWS_SPAWN_LIMIT_RE = /Not enough memory resources are available/i;

/** Lines Dolt/git append after a failed git spawn that point at credentials
 *  (`hint: dolt does not support interactive credential prompts`, Git
 *  Credential Manager notes). After a CreateProcess refusal git never ran, so
 *  no credential was ever consulted and these lines only mislead. */
const MISLEADING_CREDENTIAL_HINT_RE = /^\s*hint:|credential manager|\bgcm\b/i;

/** Prefix naming the real cause of a Windows spawn refusal. Deliberately free
 *  of any wording the 'dolt' provider's rule tables match (auth, remote,
 *  divergence), so re-classifying the surfaced text gives the same verdict as
 *  the raw text. */
export const WINDOWS_SPAWN_LIMIT_MESSAGE =
    'Windows refused to start a child process (CreateProcess ERROR_NOT_ENOUGH_MEMORY): this is the Windows process-creation resource limit, '
    + 'NOT a credential or remote problem, and free RAM does not rule it out. The usual causes are an oversized environment block handed to the '
    + 'child (duplicated PATH, oversized inherited variables) or desktop-heap exhaustion in a non-interactive session; it is retried as a transient spawn outage.';

/**
 * The text a failed `bd dolt` step surfaces (logs, DoltSyncError messages).
 * Identity for every failure except the Windows process-creation limit, which
 * gets WINDOWS_SPAWN_LIMIT_MESSAGE prepended and its misleading credential
 * hint lines removed. Classification must still run on the RAW text.
 *
 * @param {string} output - raw stderr/stdout of the failed command
 * @returns {string}
 */
export function surfaceDoltFailureText(output) {
    const text = String(output == null ? '' : output);
    if (!WINDOWS_SPAWN_LIMIT_RE.test(text)) return text;
    const kept = text.split(/\r?\n/).filter((line) => !MISLEADING_CREDENTIAL_HINT_RE.test(line)).join('\n').trim();
    return `${WINDOWS_SPAWN_LIMIT_MESSAGE} Original output (credential hints removed): ${kept}`;
}

// apra-fleet-jxdf.2: every `bd dolt pull`/`bd dolt push` this module issues
// used to inherit whatever generic default the injected command() primitive
// falls back to when no timeout is specified (120s, sized for an ordinary
// shell command, not a Dolt sync). A live incident confirmed an INCREMENTAL
// pull against an already-cloned, several-hundred-MB embedded Dolt DB can
// take multiple minutes -- an order of magnitude past that default -- and
// every one of those pulls was timing out, silently, every single time,
// with no fatal error surfaced and the caller left reading stale data. Size
// this for realistic Dolt DB sizes in this fleet, not a toy DB; callers that
// need a different budget can still override via opts.timeoutS.
const DOLT_STEP_TIMEOUT_S = 600;

// DOLT_STEP_TIMEOUT_S above is an OUTPUT-SILENCE limit, and `bd dolt push`
// prints nothing while it uploads: a push after a clone rewrote its table-file
// archive can upload hundreds of MB at well under 1 MB/s, legitimately silent
// for longer than that limit. So every bd sync step is issued under a
// heartbeat wrapper (withSyncHeartbeat, bd-sync-command.mjs) that prints a line
// every DOLT_SYNC_HEARTBEAT_S while bd runs, up to a separate TOTAL limit
// (DOLT_SYNC_MAX_TOTAL_S, override via opts.maxTotalS). Past it the heartbeat
// stops, the silence limit ends the command, and the step fails with the
// typed DoltSyncTimeLimitError -- never retried from zero.
/** Default total time limit of one bd sync attempt, in seconds (45 min). */
export const DOLT_SYNC_MAX_TOTAL_S = 2700;
/** Heartbeat interval while a bd sync runs (capped at a quarter of the silence limit). */
export const DOLT_SYNC_HEARTBEAT_S = 30;
/** Client-side wait headroom past total limit + silence limit. */
const DOLT_SYNC_CLIENT_GRACE_MS = 60_000;
/** The fleet server's failure text when it ended a command on its timeout
 *  (not git's own "Connection timed out"). */
const STEP_TIMED_OUT_RE = /\bCommand timed out after\b/i;

/**
 * Delay before transient retry #`attempt` (1-based): base * 2^(attempt-1),
 * capped at DOLT_BACKOFF_MAX_MS.
 *
 * @param {number} attempt
 * @param {number} [baseMs]
 * @param {number} [maxMs]
 * @returns {number}
 */
/** How often the push mutex's lease is renewed while this bracket holds it.
 *  Well under the supervisor mutex's 60s lease (src/supervisor/dolt-mutex.mjs
 *  DEFAULT_LEASE_MS), so a legitimately long hold -- push + reconcile +
 *  settle -- never loses mutual exclusion to reclaimExpired(). Design doc
 *  Part 3.4. */
export const DOLT_MUTEX_RENEW_INTERVAL_MS = 20_000;

export function doltBackoffDelayMs(attempt, baseMs = DOLT_BACKOFF_BASE_MS, maxMs = DOLT_BACKOFF_MAX_MS) {
    const n = Math.max(1, Number(attempt) || 1);
    return Math.min(maxMs, baseMs * Math.pow(2, n - 1));
}

const defaultSleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** Reconcile cycles a D-push runs when its push keeps losing the race to
 *  other writers (non-fast-forward rejection, clean reconcile pull) before it
 *  throws DoltPushRaceError. */
export const DOLT_PUSH_RACE_MAX_RECONCILES = 3;

/** Backoff base for the race-reconcile wait when the caller passes no
 *  `backoffBaseMs`: cycles wait 125-250ms, 250-500ms, 500-1000ms. Short on
 *  purpose -- the winner has already published, so a long wait only delays
 *  the loser while holding the push mutex. */
export const DOLT_PUSH_RACE_BACKOFF_BASE_MS = 250;

/**
 * The jittered wait before reconcile cycle `cycle` (1-based): a uniformly
 * random value in [half, full] of the exponential backoff for that cycle,
 * capped like the ordinary transient ladder. The jitter keeps two writers
 * that lost to each other from retrying in lockstep.
 *
 * @param {number} cycle
 * @param {number} [baseMs]
 * @param {() => number} [random] - returns [0, 1); injectable for tests
 * @returns {number}
 */
export function doltRaceJitterDelayMs(cycle, baseMs = DOLT_BACKOFF_BASE_MS, random = Math.random) {
    const full = doltBackoffDelayMs(cycle, baseMs, DOLT_GENERIC_BACKOFF_MAX_MS);
    const r = Math.min(1, Math.max(0, Number(random()) || 0));
    return Math.round(full / 2 + (full / 2) * r);
}

// ---------------------------------------------------------------------------
// Member OS/shell for the bd sync command string
// ---------------------------------------------------------------------------
//
// Every `bd dolt pull`/`bd dolt push` carries the non-interactive git
// credential environment, and a Windows member's also a bounded GOMAXPROCS
// (see bd-sync-command.mjs for why and for the exact strings), written in the
// member's shell dialect -- so runDoltStep needs the member's { os, shell }. Two sources, in order:
//   1. `opts.memberTarget` on the call -- an { os, shell } object or a
//      `(member) => { os, shell }` function (tests, and any caller that has
//      already resolved the member);
//   2. the sprint-wide resolver installed once at sprint start with
//      setMemberTargetResolver() -- the runner wires the cached
//      member_detail-backed resolveMemberTarget there, so no extra
//      member_detail round trip happens per sync once a member is resolved.
// With neither, or when resolution fails, the member's OS is unknown and its
// commands stay bare (the only form every shell runs).

/** @type {((member: string) => Promise<{ os: string, shell: string }>|{ os: string, shell: string })|null} */
let memberTargetResolver = null;

/**
 * Install (or clear, with null) the sprint-wide member { os, shell } resolver
 * runDoltStep falls back to when a call passes no `memberTarget`.
 *
 * @param {Function|null} resolver
 */
export function setMemberTargetResolver(resolver) {
    memberTargetResolver = typeof resolver === 'function' ? resolver : null;
}

/**
 * Resolve `member`'s { os, shell } for command construction. Never throws: a
 * failed lookup is logged and degrades to UNRESOLVED_MEMBER_TARGET, whose
 * commands stay bare.
 *
 * @param {string} member
 * @param {object|Function|undefined} memberTarget
 * @param {Function} log
 * @returns {Promise<{ os: string, shell: string }>}
 */
async function resolveDoltMemberTarget(member, memberTarget, log) {
    const source = (memberTarget !== undefined && memberTarget !== null) ? memberTarget : memberTargetResolver;
    if (!source) return UNRESOLVED_MEMBER_TARGET;
    try {
        const target = typeof source === 'function' ? await source(member) : source;
        const normalized = normalizeMemberTarget(target);
        return normalized.os ? normalized : UNRESOLVED_MEMBER_TARGET;
    } catch (err) {
        log(`[Dolt] could not resolve the OS/shell of member '${member}' (${(err && err.message) || err}); issuing its bd sync commands bare, without the non-interactive credential environment.`);
        return UNRESOLVED_MEMBER_TARGET;
    }
}

/** Remedy text of the typed Windows spawn-limit sync failure. */
export const WINDOWS_SPAWN_LIMIT_REMEDY =
    'Remedy: on that Windows member, stop other process-heavy work (or wait for it to finish) and re-run the sync; '
    + 'if it recurs, shrink the environment block the member\'s processes inherit (deduplicate PATH, drop oversized variables) '
    + 'and run the fleet service in an interactive session so it does not exhaust the non-interactive desktop heap.';

/**
 * The typed terminal error for a step that ended on the Windows
 * process-creation limit (runDoltStep's `spawnLimit` flag).
 *
 * @param {string} member
 * @param {string} operation - e.g. 'pull', 'push', 'push-reconcile'
 * @param {{ error: string }} step
 * @returns {DoltWindowsSpawnLimitError}
 */
function windowsSpawnLimitSyncError(member, operation, step) {
    return new DoltWindowsSpawnLimitError(
        `[Dolt] D-${operation} for member '${member}' failed: Windows refused to start bd's git child processes (the Windows process-creation limit, `
        + `CreateProcess ERROR_NOT_ENOUGH_MEMORY) on every attempt until the transient retry budget ran out. Not a credential, remote or data problem. `
        + `${WINDOWS_SPAWN_LIMIT_REMEDY} Raw: ${step.error}`,
        { member, doltOutput: step.error, details: { operation } },
    );
}

/**
 * The typed terminal error for a step whose beads lock was held by a foreign
 * process (runDoltStep's 'lock-held' kind).
 *
 * @param {string} member
 * @param {string} operation
 * @param {{ error: string, lockHolders?: object[] }} step
 * @returns {DoltLockHeldError}
 */
function lockHeldSyncError(member, operation, step) {
    const holders = step.lockHolders || [];
    return new DoltLockHeldError(
        `[Dolt] D-${operation} for member '${member}' failed: a beads lock on that member is held by another process that started before this sync -- `
        + `${holders.map(describeLockProcess).join('; ') || 'holder unknown'}. The sync was waiting on that lock silently. `
        + 'Remedy: stop that process on the member (it is not part of this sync) or wait for it to exit, then re-run the sync.',
        { member, doltOutput: step.error, details: { operation, holders } },
    );
}

/** Remedy text of the typed total-time-limit sync failure. */
export const DOLT_SYNC_TIME_LIMIT_REMEDY =
    'Remedy: shrink the beads Dolt store with beads maintenance (garbage-collect, prune closed issues, flatten history) so a sync '
    + 'transfers less, then re-run the sync.';

/**
 * The typed terminal error for a step that ran out of its total time limit
 * (runDoltStep's 'time-limit' kind).
 *
 * @param {string} member
 * @param {string} operation
 * @param {{ error: string, limitS?: number, elapsedS?: number }} step
 * @returns {DoltSyncTimeLimitError}
 */
function timeLimitSyncError(member, operation, step) {
    return new DoltSyncTimeLimitError(
        `[Dolt] D-${operation} for member '${member}' did not finish within its ${step.limitS}s total time limit (${step.elapsedS}s elapsed): `
        + 'the beads Dolt transfer is too large or too slow for this link (typically a push that re-uploads a whole table-file archive '
        + 'after the clone rewrote it in a garbage-collect). Not retried: the same transfer would hit the same limit again. '
        + `${DOLT_SYNC_TIME_LIMIT_REMEDY} Raw: ${step.error}`,
        { member, doltOutput: step.error, details: { operation, limitS: step.limitS, elapsedS: step.elapsedS } },
    );
}

/**
 * The typed terminal error a failed step maps to, or null for a generic
 * failure (the caller then throws its own DoltSyncError).
 *
 * @param {string} member
 * @param {string} operation
 * @param {{ kind?: string, spawnLimit?: boolean, error: string }} step
 * @returns {DoltSyncError|null}
 */
/**
 * The typed error for a pull/push whose clone shares no history with the remote.
 * Carries the raw output; never routed through settle.
 * @returns {DoltUnrelatedHistoryError}
 */
function unrelatedHistoryError(member, operation, step) {
    return new DoltUnrelatedHistoryError(
        `[Dolt] D-${operation} for member '${member}' failed: the member's beads clone and the shared remote have NO common ancestor (independent histories -- e.g. a clone created by its own 'bd init', or a remote whose history was rewritten). This is not a mergeable conflict, so no settle was attempted. Raw: ${step.error}`,
        { member, doltOutput: step.error, details: { operation } },
    );
}

function typedStepError(member, operation, step) {
    if (step.kind === 'lock-held') return lockHeldSyncError(member, operation, step);
    if (step.kind === 'time-limit') return timeLimitSyncError(member, operation, step);
    if (step.spawnLimit) return windowsSpawnLimitSyncError(member, operation, step);
    return null;
}

// ---------------------------------------------------------------------------
// Lock-holder watchdog for a silent `bd dolt pull`/`bd dolt push`
// ---------------------------------------------------------------------------
//
// A bd sync that waits on a beads lock prints nothing until it gets the lock,
// so a lock held by some other long-lived process on the member used to look
// like a silent hang ending in the DOLT_STEP_TIMEOUT_S inactivity kill. Each
// attempt that is still in flight after DOLT_LOCK_PROBE_AFTER_MS gets ONE
// lock-holder probe (beads-lock-probe.mjs), plus one re-probe only when the
// first names a foreign holder: a separate short command on the same member,
// run while the sync is still waiting. Each result is logged.
//
// DIAGNOSIS (why the engine once failed on its OWN pull). Incident: a D-pull
// on a Linux member was silent for 60s, the probe named "pid ... (age
// 62s/69s) ... bd dolt pull" as foreign and the sprint aborted; the process
// was gone moments later. 62s was the attempt's elapsed time and 69s the
// holder's age, which matched the D-pull's own start. The Linux probe walks
// every /proc/<pid>/fd entry with one readlink per fd per lock file, which
// takes seconds on a busy member (~7s there); the elapsed time used to be
// sampled BEFORE the probe ran while the holder's etime was read during it,
// so the engine's own pull looked 7s older than the attempt -- past the 5s
// slack. Sampling after the probe closes that one skew, but age stays an
// inference that is wrong whenever the engine's own process really IS older
// than the current attempt: an earlier attempt of the same step whose
// command() already returned (transport error, silence timeout) keeps running
// on the member, because there is no cancel channel, and holds the lock the
// retry now waits on. So own/foreign no longer rests on age alone.
//
// OWN IDENTIFICATION. Every wrapped sync command carries a sync id
// (bdSyncIdFor, bd-sync-command.mjs) as a literal environment assignment. The
// probe is built with the same id and prints an OWN line for a holder whose
// own or ancestor command line (Linux: also environment) carries it, on
// Linux, macOS and Windows (beads-lock-probe.mjs). The id is per step, so an
// earlier still-running attempt of the same step is own as well. An own
// holder is logged as own and the attempt keeps waiting; that wait is bounded
// by the existing step limits (the silence timeout, and the total limit
// DOLT_SYNC_MAX_TOTAL_S under the heartbeat wrapper) -- nothing new is
// unbounded.
//
// FOREIGN holder. A holder that is not own and whose process age exceeds the
// attempt's elapsed time (sampled after the probe) by more than
// DOLT_LOCK_HOLDER_AGE_SLACK_S is foreign. Both are durations (member clock
// vs orchestrator clock), so no clock sync is assumed. An unknown-age holder,
// a young non-own holder, or a member where holders cannot be listed is
// logged and the attempt keeps waiting (as before).
//
// RE-PROBE. A foreign holder is probed once more after
// DOLT_LOCK_REPROBE_AFTER_MS; the attempt fails only when the SAME foreign
// pid still holds the lock then (a holder that exited in between, as in the
// incident, does not fail the sync; the attempt keeps waiting). If the sync
// finishes during the re-probe wait, its result is used.
//
// THE BOUND. A persistent foreign holder fails the attempt with a typed
// DoltLockHeldError naming it: at most DOLT_LOCK_PROBE_AFTER_MS + the probe's
// timeout + DOLT_LOCK_REPROBE_AFTER_MS + the re-probe's timeout
// (60s + 30s + 10s + 30s = 130s) after the attempt started, instead of the
// 600s inactivity kill. 60s is far past a healthy sync (seconds; the
// incident's retry landed in 4s) yet short enough to name the holder while it
// is still alive. A lock-held failure is not retried: the holder is
// long-lived by construction, so a retry would just wait on it again.
//
// The abandoned sync command keeps running on the member (there is no
// cancel channel); its promise is handed to `onAbandonedAttempt` so the push
// bracket can hold the push mutex until it ends (see doltPushAfter).
//
// Side effects of running the probe concurrently: the member's statusline
// busy marker may flip to idle when the probe ends while the sync is still in
// flight, and a resumed run's journal replay sees the probe as an extra
// command whose position depends on timing, so replay diverges at that point
// and continues live. The sync command itself stays replayable: its sync id
// is deterministic, not random.

/** How long a bd sync attempt may stay silent before its lock-holder probe. */
export const DOLT_LOCK_PROBE_AFTER_MS = 60_000;

/** Timeout of the lock-holder probe command itself. */
export const DOLT_LOCK_PROBE_TIMEOUT_S = 30;

/** A holder must be at least this much older than the attempt to count as foreign. */
export const DOLT_LOCK_HOLDER_AGE_SLACK_S = 5;

/** Delay before the one re-probe of a foreign holder. */
export const DOLT_LOCK_REPROBE_AFTER_MS = 10_000;

/** Worst case from attempt start to a lock-held failure, in ms (see THE BOUND). */
export const DOLT_LOCK_HELD_FAIL_BOUND_MS = DOLT_LOCK_PROBE_AFTER_MS + DOLT_LOCK_PROBE_TIMEOUT_S * 1000
    + DOLT_LOCK_REPROBE_AFTER_MS + DOLT_LOCK_PROBE_TIMEOUT_S * 1000;

const defaultLockProbeTimer = {
    set(fn, ms) {
        const handle = setTimeout(fn, ms);
        if (handle && typeof handle.unref === 'function') handle.unref();
        return handle;
    },
    clear(handle) {
        clearTimeout(handle);
    },
};

/**
 * Run the lock-holder probe once for a sync attempt that is still in flight,
 * log what it found, and return the foreign holders (never an own one, see
 * the OWN IDENTIFICATION notes). Never throws for an ordinary failure (a
 * failed probe is logged and reports no holder); a cancellation still
 * propagates. `reprobe` is true for the second probe of a foreign holder
 * (a foreign holder it names again fails the attempt).
 *
 * @returns {Promise<{ foreignHolders: object[], ownHolders: object[] }>}
 */
async function probeLockHolders({ command, member, target, label, log, attemptStartedAt, now, syncId, reprobe = false }) {
    let res;
    try {
        res = await command(buildLockHolderProbe(target, { syncId }), {
            member_name: member, silent: true, failSoft: true,
            label: `beads lock-holder ${reprobe ? 're-probe' : 'probe'} for '${member}'`, timeout_s: DOLT_LOCK_PROBE_TIMEOUT_S,
        });
    } catch (err) {
        if (err && err.name === 'CancelledError') throw err;
        res = { ok: false, output: '', error: (err && err.message) || String(err) };
    }
    // Sampled AFTER the probe ran: the holder's age is read during the probe, so
    // an own process started by this attempt can never be older than this
    // reading (the earlier sample made a slow own pull look foreign by the
    // probe's latency -- see the DIAGNOSIS notes).
    const elapsedS = Math.max(0, Math.round((now() - attemptStartedAt) / 1000));
    const what = reprobe ? 'the beads lock-holder re-probe' : 'the beads lock-holder probe';
    if (!res || !res.ok) {
        log(`[Dolt] ${label} has produced no result after ${elapsedS}s on member '${member}'; ${what} failed (${(res && res.error) || 'no result'}), so the holders are unknown. Still waiting.`);
        return { foreignHolders: [], ownHolders: [] };
    }
    const parsed = parseLockHolderProbe(res.output);
    const ownHolders = parsed.holders.filter((h) => h.own);
    const foreignHolders = parsed.holders.filter((h) => !h.own && h.ageS !== null && h.ageS > elapsedS + DOLT_LOCK_HOLDER_AGE_SLACK_S);
    const parts = [`[Dolt] ${label} has produced no result after ${elapsedS}s on member '${member}'${reprobe ? ' (re-probe)' : ''}.`];
    if (parsed.noLookup) parts.push(`Beads lock holders cannot be listed on this member: ${parsed.noLookup}.`);
    if (parsed.holders.length > 0) parts.push(`Beads lock holders: ${parsed.holders.map(describeLockProcess).join('; ')}.`);
    else if (!parsed.noLookup) parts.push('Beads lock holders: none found.');
    if (parsed.candidates.length > 0) parts.push(`Running bd/dolt processes (candidates): ${parsed.candidates.map(describeLockProcess).join('; ')}.`);
    if (ownHolders.length > 0) {
        parts.push(`Held by this sync's own bd process (${ownHolders.map((h) => `pid ${h.pid}`).join(', ')}, identified by its sync id ${syncId}), not a foreign holder.`);
    }
    if (foreignHolders.length > 0) {
        parts.push(reprobe
            ? `Still held by a process that started before this sync (more than ${DOLT_LOCK_HOLDER_AGE_SLACK_S}s older than the ${elapsedS}s attempt and not this sync's own) -- failing.`
            : `Held by a process that started before this sync (more than ${DOLT_LOCK_HOLDER_AGE_SLACK_S}s older than the ${elapsedS}s attempt and not this sync's own) -- re-probing once in ${Math.round(DOLT_LOCK_REPROBE_AFTER_MS / 1000)}s before failing.`);
    } else {
        parts.push('No lock held by a foreign process older than this sync -- still waiting.');
    }
    log(parts.join(' '));
    return { foreignHolders, ownHolders };
}

/**
 * Await one sync attempt under the lock-holder watchdog. Resolves to
 * `{ res }` when the command finishes (probe or not), or to `{ lockHeld }`
 * when the same foreign holder is named by the probe and by the re-probe
 * first.
 */
async function awaitSyncAttempt({ pending, command, member, target, label, log, attemptStartedAt, now, lockProbeAfterMs, lockProbeTimer, syncId }) {
    if (!(Number(lockProbeAfterMs) > 0)) return { res: await pending };
    const timer = lockProbeTimer || defaultLockProbeTimer;
    const done = pending.then((res) => ({ done: true, res }));
    /** Run `probe` after `ms` unless the sync finishes first. */
    async function probeAfter(ms, reprobe) {
        let fired = false;
        let handle = null;
        const probed = new Promise((resolve, reject) => {
            handle = timer.set(() => {
                fired = true;
                probeLockHolders({ command, member, target, label, log, attemptStartedAt, now, syncId, reprobe }).then(resolve, reject);
            }, ms);
        });
        const first = await Promise.race([done, probed.then((probe) => ({ done: false, probe }))]);
        if (first.done) {
            if (!fired) timer.clear(handle);
            // A probe that was already running finishes and logs on its own.
            probed.catch(() => {});
        }
        return first;
    }
    const first = await probeAfter(Number(lockProbeAfterMs), false);
    if (first.done) return { res: first.res };
    if (first.probe.foreignHolders.length === 0) return { res: await pending };
    const second = await probeAfter(DOLT_LOCK_REPROBE_AFTER_MS, true);
    if (second.done) return { res: second.res };
    const firstPids = new Set(first.probe.foreignHolders.map((h) => h.pid));
    const persistent = second.probe.foreignHolders.filter((h) => firstPids.has(h.pid));
    if (persistent.length > 0) return { lockHeld: persistent };
    log(`[Dolt] ${label} on member '${member}': the foreign lock holder${firstPids.size === 1 ? '' : 's'} named by the first probe (${[...firstPids].map((pid) => `pid ${pid}`).join(', ')}) no longer hold${firstPids.size === 1 ? 's' : ''} the lock at the re-probe -- not failing; still waiting.`);
    return { res: await pending };
}

/**
 * Run a single `bd dolt` command via the injected command() with failSoft,
 * retrying ONLY transient failures up to `maxTransientRetries` times, with a
 * bounded exponential backoff between attempts (doltBackoffDelayMs; override
 * the waiter with `sleep` in tests). A diverged (or unknown) failure is
 * returned immediately, never retried.
 *
 * AUTH SELF-HEAL CONTRACT (the optional `onAuthFailure` param, threaded
 * through by every caller below): a DISTINCT, bounded one-shot path, never
 * folded into the `maxTransientRetries` loop. On an 'auth' classification (see
 * classifyDoltFailure), `onAuthFailure` is called at most ONCE, and if it
 * resolves without throwing the same `bd dolt` command is retried exactly once
 * more. If `onAuthFailure` throws, or is omitted, the failed result is
 * returned to the caller as-is.
 *
 * apra-fleet-647.1.3.3: an 'unknown' classification gets this SAME bounded
 * one-shot self-heal + single retry, rather than failing immediately -- an
 * unrecognized provider failure text is more likely a stale credential than a
 * truly fatal condition, so it is worth exactly one bounded self-heal attempt
 * before giving up. It shares the single `authHealAttempted` latch with the
 * 'auth' path, so self-heal still fires AT MOST ONCE per runDoltStep call. A
 * 'diverged' classification remains excluded and is still returned
 * immediately, never retried.
 *
 * `expectedFailureKinds` (optional string array) names failure kinds the
 * caller handles itself. A failure of such a kind is returned exactly as
 * before, but without the "FAILED ... may be stale" line, which is reserved
 * for failures nobody is about to heal. The D-push bracket passes
 * ['diverged'] for a push it will reconcile.
 *
 * @returns {Promise<{ ok: boolean, output: string, error: string|null, kind?: 'no-remote'|'empty-remote'|'remote-unreachable'|'diverged'|'auth'|'transient'|'missing-tool'|'unknown', missingTool?: string }>}
 */
async function runDoltStep({ command, member, cmd, label, log, maxTransientRetries, onAuthFailure, sleep = defaultSleep, backoffBaseMs = DOLT_BACKOFF_BASE_MS, timeoutS = DOLT_STEP_TIMEOUT_S, maxTotalS = DOLT_SYNC_MAX_TOTAL_S, spawnOutageBudgetMs = DOLT_SPAWN_OUTAGE_BUDGET_MS, now = Date.now, memberTarget, lockProbeAfterMs = DOLT_LOCK_PROBE_AFTER_MS, lockProbeTimer, onAbandonedAttempt, expectedFailureKinds, checkLandedAfterTimeout }) {
    // `cmd` stays the LOGICAL command (classification, commandBinary, labels);
    // `issued` is the member-bound string, which carries the non-interactive
    // git credential environment (and, on a Windows member, a bounded
    // GOMAXPROCS) -- resolved once per step, not per attempt. The same
    // target builds the lock-holder probe.
    const target = await resolveDoltMemberTarget(member, memberTarget, log);
    // The heartbeat wrapper keeps a long, silent transfer alive up to
    // `maxTotalS` (see DOLT_SYNC_MAX_TOTAL_S). The client-side wait must then
    // outlast total limit + silence limit, or the client would give up at
    // the silence limit while the member is still heartbeating.
    const totalLimitS = Number(maxTotalS) > 0 ? Number(maxTotalS) : DOLT_SYNC_MAX_TOTAL_S;
    const heartbeatS = Math.max(1, Math.min(DOLT_SYNC_HEARTBEAT_S, Math.floor(Number(timeoutS) / 4) || 1));
    // The sync id (OWN IDENTIFICATION in the watchdog notes) rides only on the
    // wrapped command; without a wrapper there is nothing to match, and the
    // watchdog falls back to the age test alone.
    const stepSyncId = bdSyncIdFor(member, label, cmd);
    const wrapped = withSyncHeartbeat(cmd, target, { intervalS: heartbeatS, capS: totalLimitS, syncId: stepSyncId });
    const syncId = wrapped ? stepSyncId : null;
    const issued = wrapped || bdSyncCommandFor(cmd, target);
    const waitOpts = wrapped ? { timeoutMs: (totalLimitS + Number(timeoutS)) * 1000 + DOLT_SYNC_CLIENT_GRACE_MS } : {};
    let attempt = 0;
    let authHealAttempted = false;
    /** The info the self-heal was invoked with, reported back on a failed retry. */
    let healTrigger = null;
    const startedAt = now();
    // An explicitly passed `maxTransientRetries` caps BOTH ladders (see the
    // ROUND-3 CORRECTION in the constants block); left undefined, the generic
    // class gets its default and the spawn-outage class keeps its own
    // backstop, bounded by wall clock.
    const explicitRetryCap = maxTransientRetries !== undefined && maxTransientRetries !== null;
    const genericMaxRetries = explicitRetryCap ? Number(maxTransientRetries) : DOLT_GENERIC_TRANSIENT_MAX_RETRIES;
    const spawnOutageMaxRetries = explicitRetryCap
        ? Math.min(Number(maxTransientRetries), DOLT_SPAWN_OUTAGE_MAX_RETRIES)
        : DOLT_SPAWN_OUTAGE_MAX_RETRIES;
    // eslint-disable-next-line no-constant-condition
    while (true) {
        const attemptStartedAt = now();
        // `logicalCommand` lets the beads-scope wrapper classify the unprefixed
        // command (a prefixed D-pull must still drop the shared snapshot).
        const pending = Promise.resolve(command(issued, { member_name: member, silent: true, failSoft: true, label, timeout_s: timeoutS, logicalCommand: cmd, ...waitOpts }));
        const waited = await awaitSyncAttempt({ pending, command, member, target, label, log, attemptStartedAt, now, lockProbeAfterMs, lockProbeTimer, syncId });
        if (waited.lockHeld) {
            // The sync command is still waiting on the member; stop waiting
            // for it here and hand it to the caller (the push bracket keeps
            // its mutex until it ends). Not retried -- see the watchdog notes.
            pending.catch(() => {});
            if (typeof onAbandonedAttempt === 'function') onAbandonedAttempt(pending);
            const error = `beads lock held by another process: ${waited.lockHeld.map(describeLockProcess).join('; ')}`;
            log(`[Dolt] ${label} FAILED (lock-held) for member '${member}' -- not retrying while that process holds the lock: ${error}`);
            return { ok: false, output: '', error, kind: 'lock-held', lockHolders: waited.lockHeld, selfHealed: authHealAttempted };
        }
        const res = (wrapped && waited.res && typeof waited.res === 'object')
            ? { ...waited.res, output: stripSyncHeartbeat(waited.res.output), error: stripSyncHeartbeat(waited.res.error) }
            : waited.res;
        if (res && res.ok) {
            if (authHealAttempted) log(`[Dolt] self-heal recovered: ${label} succeeded for member '${member}' on the retry after re-provisioning credentials.`);
            return res;
        }
        const rawError = res ? res.error : 'unknown command failure';
        if (STEP_TIMED_OUT_RE.test(String(rawError || ''))) {
            // A timed-out push may still have landed (the kill can race the
            // ref update). Check BEFORE any retry: re-sending a landed push
            // from zero is exactly the wasted transfer this guards against.
            if (typeof checkLandedAfterTimeout === 'function') {
                let landed = null;
                try {
                    landed = await checkLandedAfterTimeout();
                } catch (checkErr) {
                    if (checkErr && checkErr.name === 'CancelledError') throw checkErr;
                    log(`[Dolt] ${label} timed out for member '${member}' and whether it landed could not be checked: ${(checkErr && checkErr.message) || checkErr}`);
                }
                if (landed) {
                    log(`[Dolt] ${label} timed out for member '${member}', but the remote shows it landed (${landed.status || 'landed'}); not retrying.`);
                    return { ok: true, output: res && res.output ? res.output : '', error: null, landedAfterTimeout: true };
                }
            }
            const elapsedS = Math.round((now() - attemptStartedAt) / 1000);
            if (wrapped && elapsedS >= totalLimitS) {
                log(`[Dolt] ${label} FAILED (time-limit) for member '${member}': still running after its ${totalLimitS}s total time limit (${elapsedS}s elapsed) -- the transfer is too large or too slow; not retrying. ${DOLT_SYNC_TIME_LIMIT_REMEDY}`);
                return { ok: false, output: res ? res.output : '', error: surfaceDoltFailureText(rawError), kind: 'time-limit', limitS: totalLimitS, elapsedS, selfHealed: authHealAttempted };
            }
        }
        // Same verdict classifyDoltFailure() returns, read once here so a
        // missing-tool failure can also name the binary. Classified on the
        // RAW text; everything surfaced below uses `error`, which names the
        // real cause of a Windows process-creation refusal instead of the
        // credential hints dolt appends to it (surfaceDoltFailureText).
        const classified = classifyFailure(rawError, { provider: 'dolt', tool: commandBinary(cmd) });
        const kind = toDoltVerdict(classified.kind);
        const error = surfaceDoltFailureText(rawError);
        if (kind === 'missing-tool') {
            // GitHub #616: a missing binary is never retried and never sent to
            // the credential self-heal -- neither can install it.
            const tool = classified.missingTool || commandBinary(cmd);
            log(`[Dolt] ${label} FAILED (missing-tool): '${tool}' was not found on member '${member}' -- install it on that member or put it on that member's PATH. Not retrying and not re-provisioning credentials. Raw: ${error}`);
            return { ok: false, output: res ? res.output : '', error, kind, missingTool: tool, selfHealed: false };
        }
        if (kind === 'transient') {
            // Sub-classify WITHIN the transient verdict: only the spawn-outage
            // class gets the long wall-clock budget (see the constants block
            // above for why the count-based ladder was replaced).
            if (isSpawnOutageFailure(rawError)) {
                const elapsedMs = now() - startedAt;
                // The attempt ceiling is a backstop, not the policy: at the 30s
                // backoff cap a 3-minute budget spends itself in ~10 retries, so
                // this can only ever fire if the injected clock does not
                // advance. It exists so a broken clock degrades to the old
                // bounded ladder rather than spinning forever.
                if (elapsedMs < spawnOutageBudgetMs && attempt < spawnOutageMaxRetries) {
                    attempt += 1;
                    const delayMs = doltBackoffDelayMs(attempt, backoffBaseMs, DOLT_BACKOFF_MAX_MS);
                    log(`[Dolt] transient SPAWN-OUTAGE failure for member '${member}' (${label}); retry ${attempt} after ${delayMs}ms backoff (${Math.round(elapsedMs / 1000)}s of a ${Math.round(spawnOutageBudgetMs / 1000)}s wall-clock budget used${explicitRetryCap ? `, capped at ${spawnOutageMaxRetries} retries by the caller` : ''}): ${error}`);
                    if (delayMs > 0 && typeof sleep === 'function') await sleep(delayMs);
                    continue;
                }
                log(`[Dolt] spawn-outage retry budget (${Math.round(spawnOutageBudgetMs / 1000)}s wall clock, ${spawnOutageMaxRetries} retries max) EXHAUSTED for member '${member}' (${label}) after ${attempt} retries; giving up: ${error}`);
            } else if (attempt < genericMaxRetries) {
                attempt += 1;
                const delayMs = doltBackoffDelayMs(attempt, backoffBaseMs, DOLT_GENERIC_BACKOFF_MAX_MS);
                log(`[Dolt] transient failure for member '${member}' (${label}); retry ${attempt}/${genericMaxRetries} after ${delayMs}ms backoff: ${error}`);
                if (delayMs > 0 && typeof sleep === 'function') await sleep(delayMs);
                continue;
            }
        }
        if ((kind === 'auth' || kind === 'unknown') && typeof onAuthFailure === 'function' && !authHealAttempted) {
            authHealAttempted = true;
            // Re-provisioning a member's VCS auth can rewire its remote, so
            // neither memo may survive a self-heal: the sync.remote answer AND
            // the remote-tip fingerprint minted against it (round 3, item 6 --
            // this used to drop only the former, unlike repair()).
            forgetMemberSyncState(member);
            log(`[Dolt] ${kind} failure for member '${member}' (${label}); invoking self-heal (provision_vcs_auth) once before a single bounded retry: ${error}`);
            healTrigger = { member, label, cmd, error, source: 'dolt', failureKind: kind };
            try {
                await onAuthFailure(healTrigger);
            } catch (healErr) {
                log(`[Dolt] self-heal for member '${member}' (${label}) failed; not retrying further: ${healErr.message}`);
                log(`[Dolt] ${label} FAILED (${kind}) -- reads/writes for member '${member}' may be stale until this is resolved. Raw: ${error}`);
                return { ok: false, output: res ? res.output : '', error, kind };
            }
            log(`[Dolt] self-heal for member '${member}' (${label}) completed; retrying the failed dolt command once.`);
            continue;
        }
        // apra-fleet-jxdf.2: every non-ok exit from this function used to be
        // reported ONLY as a structured return value -- a caller on the
        // fatal:false path (the common case, e.g. refreshView's documented
        // "never throws" contract) could silently proceed on stale data with
        // no trace of this failure anywhere in the sprint log. Log it loudly
        // here, once, at the single choke point every D-pull/D-push passes
        // through, so a degraded read/write is always visible to whoever is
        // watching a live sprint -- independent of whether the caller treats
        // it as fatal.
        //
        // `selfHealed` reports whether the bounded one-shot auth self-heal
        // above actually RAN TO COMPLETION for this step -- i.e. credentials
        // were re-provisioned and the command was then retried and STILL
        // failed. It is deliberately false on the `catch (healErr)` path
        // above (that returns early): a self-heal that THREW never
        // re-provisioned anything, so a credential problem remains a live
        // explanation there. Callers use this to tell "the credentials are
        // stale" apart from "the credentials were just refreshed and the
        // failure text is lying" -- see doltPushGuarded's post-reconcile
        // re-push branch.
        if (authHealAttempted) {
            log(`[Dolt] self-heal did not recover: ${label} still failed for member '${member}' after re-provisioning credentials.`);
            // Let the self-heal remember this futile heal for the rest of the
            // run, so the next step failing the same way is not re-healed.
            if (typeof onAuthFailure.recordHealOutcome === 'function') {
                try { await onAuthFailure.recordHealOutcome({ ...healTrigger, recovered: false }); }
                catch (recordErr) { log(`[Dolt] could not record the failed self-heal for member '${member}': ${recordErr.message}`); }
            }
        }
        // A failure kind the caller declared it handles itself (the D-push
        // bracket reconciling a non-fast-forward rejection) is returned
        // without the loud line: the caller logs its own outcome, and a race
        // that the next reconcile heals must not read as stale data.
        const handledByCaller = Array.isArray(expectedFailureKinds) && expectedFailureKinds.includes(kind);
        if (!handledByCaller) {
            log(`[Dolt] ${label} FAILED (${kind}) -- reads/writes for member '${member}' may be stale until this is resolved. Raw: ${error}`);
        }
        // A transient failure that is still the Windows process-creation
        // limit after the retry budget is flagged so the caller throws the
        // typed DoltWindowsSpawnLimitError instead of a generic sync failure.
        const spawnLimit = kind === 'transient' && WINDOWS_SPAWN_LIMIT_RE.test(String(rawError || ''));
        // `vcsKind` is the neutral kind behind the verdict, for the one caller
        // that branches on a refinement the verdict collapses (doltPullBefore:
        // MERGE_CONFLICT under 'diverged').
        return { ok: false, output: res ? res.output : '', error, kind, vcsKind: classified.kind, selfHealed: authHealAttempted, ...(spawnLimit ? { spawnLimit: true } : {}) };
    }
}

/**
 * The terminal error for a D-pull/D-push whose binary is missing on the member
 * (GitHub #616): names the binary and the member, and says plainly that
 * credentials were not touched.
 * @param {string} member
 * @param {'pull'|'push'} operation
 * @param {{ error: string, missingTool?: string }} step
 * @returns {DoltSyncError}
 */
function missingToolSyncError(member, operation, step) {
    const tool = step.missingTool || 'bd';
    return new DoltSyncError(
        `[Dolt] D-${operation} for member '${member}' failed: '${tool}' is not installed or not on PATH on member '${member}' -- ` +
        `install it there (or fix that member's PATH) and retry. Not a credential problem; credentials were not re-provisioned. Raw: ${step.error}`,
        { member, doltOutput: step.error, details: { kind: 'missing-tool', operation, tool } },
    );
}

/**
 * D-pull: bring `member`'s beads clone up to the shared remote before it reads
 * or is dispatched -- `bd dolt pull`. Transient (network / server / lock)
 * failures are retried up to `maxTransientRetries`; a divergence (a conflict
 * that a plain pull cannot fast-forward) is a distinct typed
 * DoltDivergedError, never retried blindly. Every command is issued via the
 * injected command() with an explicit member_name.
 *
 * The pull is PRE-GATED on the member's own bd-level `sync.remote`: a clone
 * whose sync.remote is positively confirmed absent issues no `bd dolt`
 * command at all, because bd auto-provisions a Dolt-level remote from git's
 * own origin as a side effect of any `bd dolt` invocation that needs one --
 * an ungated pull would therefore re-arm a remote a sandbox had deliberately
 * neutralized. The gate fails CLOSED (isMemberSyncRemoteConfigured reports
 * "not configured" only on a positively-confirmed empty value; any
 * inconclusive read lets the pull proceed), so a real, actively-synced clone
 * is never suppressed. Override the check with
 * `opts.checkSyncRemoteConfigured` (same test hook doltPushAfter exposes).
 *
 * A further benign skip is the REMOTE-TIP FINGERPRINT: `reason:
 * 'remote-unchanged'` means `git ls-remote <sync.remote> refs/dolt/data`
 * returned the exact SHA this member last synchronized to, so the pull is a
 * provable no-op and is not spawned. See the section comment above this
 * function for the correctness argument and the fail-open rules; disable it
 * with `opts.remoteTipFingerprint: false`.
 *
 * Two further benign no-op skips return `{ ok: true, skipped: true }` rather
 * than throwing: `reason: 'no-remote'` (no dolt remote configured -- nothing
 * to pull) and `reason: 'empty-remote'` (a configured remote that has never
 * had anything pushed into it, i.e. Dolt's "no branches found in remote"
 * Error 1105 -- nothing to reconcile). `skipPull: true` skips the actual `bd
 * dolt pull` spawn while still running the sync.remote pre-gate probe, and
 * returns `reason: 'already-fresh'`; callers may only set it where the
 * clone's freshness is already established, since it trades a redundant (and,
 * against a slow or unreachable remote, hang-prone) pull for that assumption.
 *
 * `onAuthFailure` is threaded through to runDoltStep -- see its AUTH SELF-HEAL
 * CONTRACT.
 *
 * @param {string} member
 * @param {{ command: Function, log?: Function, maxTransientRetries?: number, checkSyncRemoteConfigured?: Function, skipPull?: boolean, onAuthFailure?: Function }} opts
 * @returns {Promise<{ ok: true, member: string, skipped?: true, reason?: 'no-remote'|'empty-remote'|'already-fresh'|'remote-unchanged' }>}
 */
/**
 * Invoke the injected settle callback at a divergence terminal, if one is
 * wired. Returns the settle result on a verified recovery, or null when there
 * is no callback / settle itself failed -- in which case the caller surfaces
 * its typed error exactly as it did before settle existed.
 *
 * A settle failure is an OPERATIONAL failure (no usable dolt binary, server
 * would not start, a SQL statement errored), never "this conflict is
 * unresolvable" -- there is no such outcome. It is logged and folded into the
 * existing divergence terminal rather than being escalated anywhere.
 *
 * @param {{ settle?: Function, member: string, operation: string, error: Error, log: Function }} ctx
 * @returns {Promise<object|null>}
 */
async function attemptSettle({ settle, member, operation, error, log }) {
    if (typeof settle !== 'function') return null;
    log(`[Dolt] ${operation} for member '${member}' diverged; running settleDoltConflicts() (deterministic, no escalation) before surfacing BEADS_SYNC_CONFLICT.`);
    let result = null;
    try {
        result = await settle({ operation, error });
    } catch (settleErr) {
        log(`[Dolt] settle itself failed operationally for member '${member}' (treated as unrecovered; this is an infra failure, NOT an unresolvable conflict): ${(settleErr && settleErr.message) || settleErr}`);
        return null;
    }
    if (result && result.ok) {
        const tables = (result.resolvedTables || []).join(', ') || 'none';
        log(`[Dolt] settle RESOLVED the divergence for member '${member}' (tables: ${tables}) and republished; ${operation} reconciled.`);
        for (const warning of result.warnings || []) log(`[Dolt] settle warning for member '${member}': ${warning}`);
        return result;
    }
    log(`[Dolt] settle returned no verified recovery for member '${member}'; surfacing the divergence.`);
    return null;
}

// ---------------------------------------------------------------------------
// Remote-tip fingerprint: skip a D-pull only when the remote provably has not
// moved (dolt sync budget review, section B.1)
// ---------------------------------------------------------------------------
//
// THE CORRECTNESS ANCHOR. The shared remote's `refs/dolt/data` ref is the ONLY
// channel through which beads state moves between machines. A member's clone
// can therefore be stale in exactly one way: that ref advanced since the member
// last pulled or pushed. "Is a D-pull needed?" is then a question with a cheap,
// EXACT answer -- compare the remote SHA now against the SHA this member last
// synchronized to -- rather than a policy bet about who else might be writing.
// That is why this supersedes the role-based and time-based skip policies that
// were considered: those trade real staleness for speed (a reviewer reading
// acceptance criteria a remote doer just pushed is the exact false-FAILED-streak
// failure the post-streak verify pull exists to prevent), whereas a tip-equal
// skip removes only pulls that are provably no-ops.
//
// The probe is `git ls-remote <sync.remote> refs/dolt/data`: one network round
// trip, no Dolt engine startup, no 548MB chunk store to open (~0.35s measured,
// against multi-minute real pulls).
//
// THE RECORDED TIP is minted in exactly ONE place, and only ever from a value
// this member's clone is PROVABLY current with:
//   * after a successful PULL, record the SHA observed IMMEDIATELY BEFORE the
//     pull -- never one read afterwards. A push racing in during the pull then
//     simply forces the NEXT pull to be real, which is the safe error.
//   * after a successful PUSH by this member, FORGET the recorded tip. A push
//     never records anything -- see the block below for why.
//
// WHY A PUSH CANNOT MINT A FINGERPRINT (dolt sync budget review round 3,
// item 1 -- the correct redesign of two earlier attempts):
//
//   Attempt 1 recorded the remote SHA read AFTER the push, "still under the
//   push mutex". Attempt 2 read it before AND after, and recorded the post-push
//   SHA only when the ref had advanced ("it advanced, so I must have moved
//   it"). Both are wrong for the same reason: the push mutex serializes THIS
//   FLEET's pushes against each other and nothing else. Any unrelated machine
//   can push to the same shared remote in the gap between this member's push
//   completing and its post-push `git ls-remote` returning. The post-push read
//   then observes a stranger's newer commit that this clone has never seen,
//   records it as "my lastSyncedTip", and the very next D-pull is wrongly
//   skipped -- exactly the staleness this feature exists to prevent. A network
//   read of "the remote's current tip" is NEVER a proxy for "what my push
//   published".
//
//   The obvious local alternative -- record this clone's own commit SHA, the
//   thing a fast-forward push makes the remote ref equal to -- does not exist
//   for THIS transport. bd's git-backed remote (`git+https://...`) is Dolt's
//   git blobstore: a push wraps the chunk-store manifest in a FRESH git commit,
//   built inside the push on top of the remote head it just fetched, and
//   publishes it with a lease. That commit (and so the remote's new
//   refs/dolt/data SHA) is minted by the push itself, is not a function of
//   local Dolt state, is not printed by `bd dolt push` ("Pushing to Dolt
//   remote... / Push complete." either way), and lands locally only in a
//   per-process UUID-named ref (refs/dolt/blobstore/<remote>/dolt/data/<uuid>)
//   inside a sha256-named cache dir under .beads/ -- reachable only by a
//   shell-dialect-specific filesystem scan on the member, which is exactly the
//   kind of doubt this module refuses to turn into a skip. (Verified against a
//   live clone: the cache repo's tracking refs and FETCH_HEAD already disagreed
//   with the remote's live tip, and no stable local ref names the pushed SHA.)
//
//   So a successful push FORGETS the fingerprint. The remote is now at a SHA
//   this module cannot know; the pusher's next D-pull runs one real pull (after
//   one ls-remote that re-arms the skip for the pulls after it). That is the
//   conservative direction by construction: a redundant pull is the safe
//   error, a skipped needed pull is not. A NO-OP push (nothing local to
//   publish) is indistinguishable from a real one at this layer and is treated
//   the same way -- it proves nothing about the clone's freshness, so it may
//   not keep a fingerprint either. The D-push bracket does read the tip
//   before and after the push, but only to decide whether the push LANDED
//   (see "D-push landed check" below); that read is never recorded as a
//   fingerprint, so the race above cannot reach a skip.
//
// FAIL-OPEN, ALWAYS. Every uncertainty -- no recorded tip yet, ls-remote failed
// or timed out, unparseable output, a sync.remote that could not be positively
// read, a URL outside the strict safe charset -- falls through to a REAL pull.
// The skip is only ever taken on a positive SHA match. There is deliberately no
// path in which doubt produces a skip.

/** member -> { sha, url }: the remote refs/dolt/data SHA this member is known
 *  to be current with, and the ls-remote URL it was observed at. Bound to the
 *  URL so a fingerprint can never validate a skip against a remote other than
 *  the one it was minted from (round 4 -- an agent-side `bd config set
 *  sync.remote` is the one reset a surviving fingerprint would otherwise get
 *  wrong; see noteMemberDispatchCompleted). Process-lifetime, same scope as
 *  the sync.remote memo. */
const lastSyncedTips = new Map();

/** Short timeout for the tip probe: it is one ls-remote round trip, and must
 *  never inherit the 600s budget sized for a real Dolt sync -- a probe that
 *  hangs has to fall through to the real pull quickly, not stall the bracket. */
const DOLT_TIP_PROBE_TIMEOUT_S = 30;

/** The bd reads of the push-landed and in-sync prune+flatten checks
 *  (`bd vc status`, `bd diff`). bd waits on the beads lock while another bd
 *  process holds it, and a supervisor's backlog export may hold it for up to
 *  60 s (its own limit): these reads must outlast that wait plus their own run,
 *  unlike the git ls-remote probes above, which never touch the lock. */
export const DOLT_BD_CHECK_TIMEOUT_S = 120;

/** The ref every `bd dolt push` advances on a git-transport Dolt remote. */
const DOLT_DATA_REF = 'refs/dolt/data';

/** Never let the probe wait on a human (round-4 review, finding 2). The
 *  probe URL carries no userinfo (see toGitLsRemoteUrl), so on a member
 *  whose only credential for the host is the one embedded in sync.remote
 *  git would otherwise try to PROMPT: on a Windows member Git Credential
 *  Manager can block on a dialog until the 30s probe timeout, on every
 *  bracket. `credential.interactive=never` is GCM's own no-UI switch;
 *  `core.askPass=` (empty) disables any askpass program, so with no terminal
 *  attached git fails immediately instead of waiting. Passed as `-c` config
 *  because the command string must not rely on shell-level env assignment
 *  (the member's shell may be PowerShell). */
export const GIT_NO_PROMPT_FLAGS = '-c credential.interactive=never -c core.askPass=';

/** After this many CONSECUTIVE failed probes a member's probe is disabled
 *  for the process (cleared by the hard seams): a member that cannot
 *  authenticate ls-remote, or whose sync.remote is a Dolt-native remote git
 *  cannot list, would otherwise pay a failed round trip on every bracket.
 *  Two, not one, so a single network blip does not cost the feature. */
export const DOLT_TIP_PROBE_MAX_CONSECUTIVE_FAILURES = 2;

/** member -> consecutive probe failures (a success resets to 0). */
const tipProbeFailures = new Map();

/**
 * Is `member`'s remote-tip probe currently disabled by the failure latch?
 * @param {string} member
 * @returns {boolean}
 */
export function isTipProbeDisabled(member) {
    return (tipProbeFailures.get(member) || 0) >= DOLT_TIP_PROBE_MAX_CONSECUTIVE_FAILURES;
}

/**
 * Reset the probe failure latch for `member` (or every member -- test
 * hygiene, alongside invalidateSyncRemoteCache() / clearLastSyncedTip()).
 * @param {string} [member]
 * @returns {number} how many entries were dropped
 */
export function clearTipProbeFailures(member) {
    if (member === undefined) {
        const n = tipProbeFailures.size;
        tipProbeFailures.clear();
        return n;
    }
    return tipProbeFailures.delete(member) ? 1 : 0;
}

/**
 * Strict safe-charset URL gate. The probe command string is handed to the
 * member's own shell, which may be PowerShell OR a POSIX shell, so rather than
 * trying to quote correctly for both this REFUSES any remote URL containing a
 * character outside a conservative set (no whitespace, no quote, no shell
 * metacharacter of either dialect). A rejected URL yields no fingerprint and a
 * real pull -- the safe direction.
 */
const SAFE_REMOTE_URL_RE = /^[A-Za-z0-9._~:/@+-]+$/;

/** A URL with an explicit scheme (`https://`, `ssh://`, `file://`, ...). */
const URL_SCHEME_RE = /^[a-z][a-z0-9+.-]*:\/\//i;

/** The userinfo (`user@` or `user:password@`) of an http(s) URL. */
const HTTP_USERINFO_RE = /^(https?:\/\/)[^/@]*@/i;

/**
 * Convert a bd `sync.remote` value into the URL `git ls-remote` should be
 * pointed at, or null when it cannot be used safely.
 *
 * bd spells a git-transport Dolt remote `git+https://host/org/repo.git`; the
 * `git+` scheme prefix is bd's own marker and is NOT part of the git URL, so it
 * is stripped. Anything failing the safe-charset gate returns null.
 *
 * NOTE: this deliberately derives the probe target from sync.remote and NEVER
 * from git's `origin`. The two can legitimately differ on a member, and probing
 * origin would compare this member's freshness against the wrong ref.
 *
 * SCHEME REQUIRED (round 4, fix A). sync.remote may legitimately hold a bare
 * Dolt remote NAME (`origin` -- the integration fixtures set exactly that),
 * which passes the charset gate but is not a URL at all: handed to
 * `git ls-remote origin` it silently resolves against GIT'S OWN origin, the
 * very thing the note above forbids. A scheme-less value -- a remote name,
 * or a bare filesystem path (a Dolt file remote, never a git repository) --
 * therefore yields null: no fingerprint, a real pull.
 *
 * USERINFO STRIPPED (round 4, fix B). The probe string is journaled VERBATIM
 * as a persisted, dashboard-visible command record (the workflow's command()
 * records the command text; `silent` only suppresses the console line). A
 * sync.remote of the shape `git+https://x-access-token:ghp_...@host/...`
 * would bake that token into the record, whereas before this feature it only
 * ever appeared as command OUTPUT. So an http(s) userinfo is removed before
 * the URL becomes part of any command. The stripped URL still authenticates:
 * every provisioned member carries a git credential helper for its VCS host
 * (provision_vcs_auth writes it; that is how `git push` works on members
 * today), and a member whose ONLY credential was the embedded userinfo gets
 * a failed probe, which is the fail-open real pull, not a wrong skip. ssh
 * URLs keep their userinfo: `git@` is the login name, not a secret.
 *
 * @param {string|null|undefined} syncRemote
 * @returns {string|null}
 */
export function toGitLsRemoteUrl(syncRemote) {
    if (typeof syncRemote !== 'string') return null;
    const trimmed = syncRemote.trim();
    if (trimmed.length === 0) return null;
    let url = trimmed.startsWith('git+') ? trimmed.slice(4) : trimmed;
    if (url.length === 0) return null;
    if (!URL_SCHEME_RE.test(url)) return null;
    url = url.replace(HTTP_USERINFO_RE, '$1');
    if (!SAFE_REMOTE_URL_RE.test(url)) return null;
    return url;
}

/**
 * Parse `git ls-remote` output for the refs/dolt/data SHA. Output lines are
 * `<sha>\t<ref>`. Returns null on anything unrecognized -- an empty result, a
 * malformed line, or a ref that is not exactly refs/dolt/data -- so the caller
 * falls through to a real pull.
 *
 * @param {string|null|undefined} output
 * @returns {string|null}
 */
export function parseLsRemoteTip(output) {
    const text = String(output == null ? '' : output);
    for (const line of text.split(/\r?\n/)) {
        const m = line.match(/^([0-9a-f]{7,64})\s+(\S+)\s*$/i);
        if (m && m[2] === DOLT_DATA_REF) return m[1].toLowerCase();
    }
    return null;
}

/**
 * Read the shared remote's current refs/dolt/data SHA for `member`, via one
 * `git ls-remote` on that member. Never throws: any failure returns null and
 * the caller treats that as "unknown", i.e. do the real thing.
 *
 * @param {string} member
 * @param {{ command: Function, log?: Function, url: string }} ctx
 * @returns {Promise<string|null>}
 */
async function readRemoteDoltTip(member, { command, log = () => {}, url }) {
    const sha = await readRemoteDoltTipOnce(member, { command, log, url });
    if (sha) {
        tipProbeFailures.delete(member);
        return sha;
    }
    const failures = (tipProbeFailures.get(member) || 0) + 1;
    tipProbeFailures.set(member, failures);
    if (failures === DOLT_TIP_PROBE_MAX_CONSECUTIVE_FAILURES) {
        log(`[Dolt] remote-tip probe for member '${member}' failed ${failures} times in a row; disabling the probe for this member for the rest of the run (every D-pull is real, as before the fingerprint existed).`);
    }
    return null;
}

async function readRemoteDoltTipOnce(member, { command, log, url }) {
    let res;
    try {
        res = await command(`git ${GIT_NO_PROMPT_FLAGS} ls-remote ${url} ${DOLT_DATA_REF}`, {
            member_name: member,
            silent: true,
            failSoft: true,
            label: `Dolt remote-tip probe for '${member}'`,
            timeout_s: DOLT_TIP_PROBE_TIMEOUT_S,
        });
    } catch (err) {
        log(`[Dolt] remote-tip probe for member '${member}' threw (falling through to a real pull): ${(err && err.message) || err}`);
        return null;
    }
    if (!res || res.ok === false) {
        log(`[Dolt] remote-tip probe for member '${member}' failed (falling through to a real pull): ${res ? res.error : 'no result'}`);
        return null;
    }
    const sha = parseLsRemoteTip(typeof res === 'object' ? res.output : res);
    if (!sha) {
        log(`[Dolt] remote-tip probe for member '${member}' returned no parseable ${DOLT_DATA_REF} SHA (falling through to a real pull).`);
        return null;
    }
    return sha;
}

/**
 * Resolve the ls-remote URL for `member` from the MEMOIZED sync.remote probe,
 * or null when it cannot be positively read / is not safely usable. Returns
 * null without probing when `command` is missing.
 *
 * @param {string} member
 * @param {{ command: Function, log?: Function }} ctx
 * @returns {Promise<string|null>}
 */
async function resolveTipProbeUrl(member, { command, log }) {
    if (typeof command !== 'function') return null;
    if (isTipProbeDisabled(member)) return null;
    const { url } = await readMemberSyncRemote(member, { command, log });
    return toGitLsRemoteUrl(url);
}

/**
 * The SHA `member` is currently known to be synchronized with, or undefined.
 * @param {string} member
 * @returns {string|undefined}
 */
export function getLastSyncedTip(member) {
    const entry = lastSyncedTips.get(member);
    return entry ? entry.sha : undefined;
}

/**
 * Record the SHA `member` is now synchronized with, observed at ls-remote
 * URL `url`. Both are required: a tip with no URL to bind it to is doubt,
 * and doubt never produces a skip, so it is not recorded at all. Exported for
 * the tests and for any future call site that learns the tip out of band.
 * @param {string} member
 * @param {string} sha
 * @param {string} url - the exact `git ls-remote` target the SHA was read at
 */
export function setLastSyncedTip(member, sha, url) {
    if (typeof sha !== 'string' || sha.length === 0) return;
    if (typeof url !== 'string' || url.length === 0) return;
    lastSyncedTips.set(member, { sha, url });
}

/**
 * Decide whether `member`'s D-pull may be skipped: the observed remote tip
 * must equal the recorded one, at the same URL -- and if the member has been
 * dispatched to since its sync.remote memo was last positively read, that
 * memo is re-read FIRST and must still name the same URL. See
 * noteMemberDispatchCompleted for the reasoning.
 *
 * @param {string} member
 * @param {{ observedTip: string, probeUrl: string, command: Function, log: Function }} ctx
 * @returns {Promise<{ skip: boolean, reason?: 'remote-unchanged'|'no-remote', recordable: boolean }>}
 *   `recordable` is false when the probe turned out to target the wrong
 *   remote, so the caller must not mint a fingerprint from `observedTip`
 *   after its pull. `reason: 'no-remote'` means the re-read found sync.remote
 *   positively ABSENT: the pre-gate's own contract then applies (no `bd dolt`
 *   command may be issued against a neutralized clone), so the caller takes
 *   the no-remote exit rather than a real pull.
 */
async function confirmSkipAfterDispatch(member, { observedTip, probeUrl, command, log }) {
    const recorded = lastSyncedTips.get(member);
    if (!recorded || recorded.sha !== observedTip || recorded.url !== probeUrl) {
        return { skip: false, recordable: true };
    }
    if (!dispatchedSinceVerified.has(member)) return { skip: true, reason: 'remote-unchanged', recordable: true };
    const fresh = await readMemberSyncRemote(member, { command, log, verify: true });
    if (!fresh.positive) {
        log(`[Dolt] D-pull for member '${member}': remote tip matches the recorded fingerprint, but sync.remote could not be re-read after a dispatch to this member -- pulling for real rather than skipping on an unconfirmed remote.`);
        return { skip: false, recordable: true };
    }
    if (!fresh.configured) {
        log(`[Dolt] D-pull for member '${member}': sync.remote was neutralized under a dispatch; forgetting the fingerprint -- no pull command issued`);
        clearLastSyncedTip(member);
        return { skip: true, reason: 'no-remote', recordable: false };
    }
    const freshUrl = toGitLsRemoteUrl(fresh.url);
    if (freshUrl === probeUrl) return { skip: true, reason: 'remote-unchanged', recordable: true };
    log(`[Dolt] D-pull for member '${member}': sync.remote changed under a dispatch (fingerprint was minted against a different remote); forgetting the fingerprint and pulling for real.`);
    clearLastSyncedTip(member);
    return { skip: false, recordable: false };
}

/**
 * Forget `member`'s recorded tip (or every member's -- test hygiene). A
 * forgotten tip means the next D-pull is real, never skipped.
 * @param {string} [member]
 * @returns {number} how many entries were dropped
 */
export function clearLastSyncedTip(member) {
    if (member === undefined) {
        const n = lastSyncedTips.size;
        lastSyncedTips.clear();
        return n;
    }
    return lastSyncedTips.delete(member) ? 1 : 0;
}

// ---------------------------------------------------------------------------
// D-push landed check: a push is only logged as landed when refs/dolt/data
// actually moved
// ---------------------------------------------------------------------------
//
// `bd dolt push` exiting 0 is not proof the remote moved: a push that timed
// out at the transport used to be read as success and logged "landed" while
// refs/dolt/data proved otherwise. So the D-push bracket reads refs/dolt/data
// immediately before the first push and again after a push reports success:
//   * the tip CHANGED -> the push landed. It may also carry another machine's
//     later push on top of ours; that is still a landed push (Dolt's git
//     blobstore publishes with a lease on the head it fetched, so a push that
//     did not land fails instead of exiting 0). Bookkeeping is unchanged: the
//     fingerprint is FORGOTTEN, never minted from the post-push read -- see
//     "WHY A PUSH CANNOT MINT A FINGERPRINT" above. These reads only ever
//     decide landed/not-landed; neither is ever recorded.
//   * the tip did NOT change -> either a legitimate no-op push (nothing local
//     to publish; verified live: refs/dolt/data stays put and bd still prints
//     "Push complete.") or a push that did not land. `bd diff
//     remotes/origin/<branch> <branch>` tells them apart: no changes means
//     the remote already had everything (up-to-date), changes mean the
//     clone still holds work the remote lacks (NOT landed -> failure).
//   * anything inconclusive -- no git-transport (`git+`) sync.remote URL to
//     read (a bare remote name, a Dolt-native file:// or cloud remote), a
//     failed or unparseable read
//     -- keeps the pre-check behavior and logs that the landing could not be
//     verified. Only positive evidence of a non-landed push fails it.

/** Read refs/dolt/data at `url` for the D-push landed check. Never throws.
 *  `empty` is true when ls-remote succeeded but the remote has no
 *  refs/dolt/data yet (a first push). */
async function readTipForPushCheck(member, { command, url, when }) {
    let res;
    try {
        res = await command(`git ${GIT_NO_PROMPT_FLAGS} ls-remote ${url} ${DOLT_DATA_REF}`, {
            member_name: member,
            silent: true,
            failSoft: true,
            label: `D-push ${when}-push remote-tip read for '${member}'`,
            timeout_s: DOLT_TIP_PROBE_TIMEOUT_S,
        });
    } catch (err) {
        return { sha: null, why: `ls-remote threw: ${(err && err.message) || err}` };
    }
    if (!res || res.ok === false) return { sha: null, why: `ls-remote failed: ${res ? res.error : 'no result'}` };
    const output = typeof res === 'object' ? res.output : res;
    const sha = parseLsRemoteTip(output);
    if (sha) return { sha };
    if (String(output == null ? '' : output).trim() === '') return { sha: null, empty: true, why: `the remote has no ${DOLT_DATA_REF}` };
    return { sha: null, why: `ls-remote returned no parseable ${DOLT_DATA_REF} SHA` };
}

/**
 * Parse `bd diff <from> <to> --json`: does the clone hold changes the
 * remote-tracking branch lacks?
 * @param {string|null|undefined} output
 * @returns {boolean|null} true = unpushed changes, false = none, null = unknown
 */
export function parseBdDiffPending(output) {
    const text = String(output == null ? '' : output).trim();
    if (/^No changes between /m.test(text)) return false;
    try {
        const parsed = JSON.parse(text);
        if (Array.isArray(parsed)) return parsed.length > 0;
    } catch { /* not JSON */ }
    return null;
}

/** `bd diff` row kinds the pinned bd emits (`bd diff <from> <to> --json`). */
const BD_DIFF_KNOWN_TYPES = new Set(['added', 'modified', 'removed']);

/**
 * Parse `bd diff remotes/origin/<branch> <branch> --json` for the in-sync
 * prune+flatten suspicion: does the clone hold a CLOSED bead the
 * remote-tracking branch lacks (an `added` row whose NewValue.status is
 * `closed`)? That is exactly what a pruned row an in-sync clone kept looks
 * like; an ordinary unpushed edit is a `modified` row and a new local bead an
 * open `added` row, neither of which can be a pruned row. A row bd may emit in
 * another shape (no DiffType, an unknown DiffType, an `added` row with no
 * readable status) counts as a suspicion, so an unfamiliar answer still runs
 * the (evidence-gated) comparison rather than silently skipping it.
 * @param {string|null|undefined} output
 * @returns {boolean|null} true = suspect, false = no closed row the remote lacks, null = unreadable
 */
export function parseBdDiffKeptClosed(output) {
    const text = String(output == null ? '' : output).trim();
    if (/^No changes between /m.test(text)) return false;
    let rows;
    try {
        rows = JSON.parse(text);
    } catch {
        return null;
    }
    if (!Array.isArray(rows)) return null;
    return rows.some((row) => {
        const type = row && typeof row.DiffType === 'string' ? row.DiffType : null;
        if (!type || !BD_DIFF_KNOWN_TYPES.has(type)) return true;
        if (type !== 'added') return false;
        const status = row.NewValue && typeof row.NewValue.status === 'string' ? row.NewValue.status : null;
        return status === null || status === 'closed';
    });
}

/** Branch names bd may report that are safe to put in a command string on
 *  any member shell (no whitespace, quotes or shell metacharacters). */
const SAFE_DOLT_BRANCH_RE = /^[A-Za-z0-9._/-]+$/;

/**
 * Does a beads clone still hold changes its Dolt remote-tracking branch
 * lacks? Reads the current branch from `bd vc status --json`, then diffs
 * remotes/origin/<branch> against it. Transport-agnostic: `runBd` runs one bd
 * command line (e.g. `bd vc status --json`) wherever the clone lives and
 * resolves `{ ok, output, error? }` (or the raw output text). Never throws.
 * `bd vc status --json` (bd 1.3.0) reports no working-set state, so only
 * committed-but-unpushed changes are detected; the remedy commits first.
 * @param {(cmd: string, label: string) => Promise<{ok?: boolean, output?: string, error?: string}|string>} runBd
 * @returns {Promise<{ pending: boolean|null, why?: string }>}
 */
export async function readUnpushedWith(runBd) {
    const diff = await readBranchDiffWith(runBd);
    if (diff.output === null) return { pending: null, why: diff.why };
    const pending = parseBdDiffPending(diff.output);
    return pending === null ? { pending: null, why: 'bd diff output was not recognized' } : { pending };
}

/**
 * `bd diff remotes/origin/<branch> <branch> --json` for the clone's current
 * branch. Never throws.
 * @returns {Promise<{ output: string|null, why?: string }>}
 */
async function readBranchDiffWith(runBd) {
    let branch = null;
    try {
        const res = await runBd('bd vc status --json', 'branch read');
        if (res && res.ok !== false) {
            const parsed = JSON.parse(String((typeof res === 'object' ? res.output : res) || ''));
            if (parsed && typeof parsed.branch === 'string') branch = parsed.branch;
        }
    } catch { /* unknown branch -> inconclusive below */ }
    if (!branch || !SAFE_DOLT_BRANCH_RE.test(branch)) return { output: null, why: 'could not read the clone\'s Dolt branch' };
    let res;
    try {
        res = await runBd(`bd diff remotes/origin/${branch} ${branch} --json`, 'unpushed-change read');
    } catch (err) {
        return { output: null, why: `bd diff threw: ${(err && err.message) || err}` };
    }
    if (!res || res.ok === false) return { output: null, why: `bd diff failed: ${res ? res.error : 'no result'}` };
    return { output: String((typeof res === 'object' ? res.output : res) ?? '') };
}

async function readUnpushedDoltChanges(member, { command }) {
    return readUnpushedWith((cmd, what) => command(cmd, {
        member_name: member, silent: true, failSoft: true,
        label: `D-push landed check: ${what} for '${member}'`, timeout_s: DOLT_BD_CHECK_TIMEOUT_S,
    }));
}

/**
 * In-sync prune+flatten suspicion after a successful launch/member-set-up
 * pull: does the clone hold a closed bead its remote-tracking branch lacks?
 * @returns {Promise<{ suspect: boolean|null, why?: string }>}
 */
async function readKeptClosedBeads(member, { command }) {
    const diff = await readBranchDiffWith((cmd, what) => command(cmd, {
        member_name: member, silent: true, failSoft: true,
        label: `in-sync prune+flatten check: ${what} for '${member}'`, timeout_s: DOLT_BD_CHECK_TIMEOUT_S,
    }));
    if (diff.output === null) return { suspect: null, why: diff.why };
    const suspect = parseBdDiffKeptClosed(diff.output);
    return suspect === null ? { suspect: null, why: 'bd diff output was not recognized' } : { suspect };
}

/**
 * Start the D-push landed check: resolve the ls-remote URL from the memoized
 * sync.remote and read refs/dolt/data before the push.
 * @returns {Promise<{ url: string|null, preTip: string|null, preEmpty: boolean, why?: string }>}
 */
async function beginDoltPushLandedCheck(member, { command, log }) {
    let url = null;
    try {
        const raw = (await readMemberSyncRemote(member, { command, log })).url;
        // Only a git-transport Dolt remote (bd spells it `git+<url>`) publishes
        // refs/dolt/data. A Dolt-native remote (file://, DoltHub, cloud
        // storage) keeps its own chunk store; a directory that merely also
        // happens to be a git repo would answer ls-remote with no refs both
        // before and after a push that did land.
        url = typeof raw === 'string' && raw.trim().startsWith('git+') ? toGitLsRemoteUrl(raw) : null;
    } catch { url = null; }
    if (!url) return { url: null, preTip: null, preEmpty: false, why: 'sync.remote is not a git-transport (git+) URL whose refs/dolt/data can be read' };
    const pre = await readTipForPushCheck(member, { command, url, when: 'pre' });
    return { url, preTip: pre.sha, preEmpty: !!pre.empty, why: pre.why };
}

/**
 * Finish the D-push landed check after a push reported success.
 * @returns {Promise<{ status: 'moved'|'up-to-date'|'not-landed'|'unverified', tip?: string, why?: string }>}
 */
async function checkDoltPushLanded(member, { command, check }) {
    if (!check.url || (!check.preTip && !check.preEmpty)) return { status: 'unverified', why: check.why };
    const post = await readTipForPushCheck(member, { command, url: check.url, when: 'post' });
    if (!post.sha) {
        if (post.empty) return { status: 'not-landed', why: `the remote still has no ${DOLT_DATA_REF} after the push` };
        return { status: 'unverified', why: post.why };
    }
    if (post.sha !== check.preTip) return { status: 'moved', tip: post.sha };
    const unpushed = await readUnpushedDoltChanges(member, { command });
    if (unpushed.pending === false) return { status: 'up-to-date', tip: post.sha };
    if (unpushed.pending === true) return { status: 'not-landed', tip: post.sha, why: `${DOLT_DATA_REF} is still ${post.sha} and the clone still holds changes the remote lacks` };
    return { status: 'unverified', tip: post.sha, why: `${DOLT_DATA_REF} did not move (${post.sha}) and whether the clone had anything to publish could not be read: ${unpushed.why}` };
}

export async function doltPullBefore(member, opts = {}) {
    // `maxTransientRetries` is deliberately NOT defaulted here: runDoltStep()
    // must see whether the caller passed it (an explicit value caps both
    // retry ladders; undefined selects each ladder's own default).
    const { command, log = () => {}, maxTransientRetries, checkSyncRemoteConfigured, skipPull = false, onAuthFailure, sleep, backoffBaseMs, timeoutS, maxTotalS, settle, remoteTipFingerprint = true, spawnOutageBudgetMs, now, memberTarget, lockProbeAfterMs, lockProbeTimer, onAbandonedAttempt, flattenConflictRecovery } = opts;
    if (typeof command !== 'function') {
        throw new Error("doltPullBefore requires an injected command() in opts");
    }

    // Gate BEFORE issuing, so a neutralized clone never lets `bd dolt` re-arm
    // a Dolt-level remote as a side effect (see the doc comment above).
    const preGateCheckFn = checkSyncRemoteConfigured || isMemberSyncRemoteConfigured;
    if (!(await preGateCheckFn(member, { command, log }))) {
        log(`[Dolt] D-pull for member '${member}' skipped pre-attempt: bd-level sync.remote neutralized/absent -- no pull command issued`);
        return { ok: true, member, skipped: true, reason: 'no-remote' };
    }

    // skipPull suppresses only the `bd dolt pull` SPAWN; the pre-gate probe
    // above still runs, so a sync.remote-absent clone issues an identical
    // command sequence with or without this flag.
    if (skipPull) {
        log(`[Dolt] D-pull for member '${member}': skipping the 'bd dolt pull' spawn (beads clone already freshened by the orchestrator's pre-sprint D-pull, nothing mutated since -- first Planner dispatch).`);
        return { ok: true, member, skipped: true, reason: 'already-fresh' };
    }

    // Remote-tip fingerprint (see the section comment above doltPullBefore).
    // `observedTip` is the SHA read BEFORE the pull; it is only committed to
    // lastSyncedTips once the pull below actually succeeds.
    let observedTip = null;
    let probeUrl = null;
    if (remoteTipFingerprint) {
        probeUrl = await resolveTipProbeUrl(member, { command, log });
        if (probeUrl) {
            observedTip = await readRemoteDoltTip(member, { command, log, url: probeUrl });
            if (observedTip) {
                const verdict = await confirmSkipAfterDispatch(member, { observedTip, probeUrl, command, log });
                if (verdict.skip && verdict.reason === 'no-remote') {
                    return { ok: true, member, skipped: true, reason: 'no-remote' };
                }
                if (verdict.skip) {
                    log(`[Dolt] D-pull for member '${member}' skipped: remote ${DOLT_DATA_REF} is unchanged at ${observedTip} since this member last synchronized -- the shared remote is the only cross-machine channel, so the clone is provably current.`);
                    return { ok: true, member, skipped: true, reason: 'remote-unchanged', remoteTip: observedTip };
                }
                if (!verdict.recordable) observedTip = null;
            }
        }
    }

    const pull = await runDoltStep({
        command, member, cmd: 'bd dolt pull',
        label: `D-pull for '${member}'`, log, maxTransientRetries, onAuthFailure, sleep, backoffBaseMs, timeoutS, maxTotalS, spawnOutageBudgetMs, now, memberTarget, lockProbeAfterMs, lockProbeTimer, onAbandonedAttempt,
    });
    if (!pull.ok) {
        if (pull.kind === 'no-remote') {
            log(`[Dolt] D-pull for member '${member}' skipped: no dolt remote configured (nothing to pull)`);
            return { ok: true, member, skipped: true, reason: 'no-remote' };
        }
        if (pull.kind === 'empty-remote') {
            // sync.remote IS configured but has never had anything pushed
            // into it -- nothing to reconcile, so this is a benign no-op, not
            // a divergence. Genuine conflicts still fall through to the
            // DoltDivergedError branch below.
            log(`[Dolt] D-pull for member '${member}' skipped: dolt remote has zero branches (nothing pushed yet, nothing to pull)`);
            return { ok: true, member, skipped: true, reason: 'empty-remote' };
        }
        if (pull.kind === 'diverged') {
            // The pull-side divergence terminal. Before this was wired
            // (docs/dolt-sync-redesign.md Part 2.3), a clone wedged by an
            // earlier failed reconcile had NO recovery seam here at all and
            // hard-aborted the next sprint at its readiness gate.
            const diverged = new DoltDivergedError(
                `[Dolt] D-pull for member '${member}' hit an unmergeable beads conflict and must not be auto-resolved by judgment: ${pull.error}`,
                { member, doltOutput: pull.error, operation: 'pull' },
            );
            // A divergence (and any settle that republishes to resolve it)
            // leaves this clone at a tip we did not observe -- forget the
            // recorded fingerprint so the next D-pull is unconditionally real
            // rather than skipped against a stale SHA.
            clearLastSyncedTip(member);
            // ORDER: flattened-remote check FIRST, settle second. A clone
            // behind a pruned+flattened remote fails its pull with an ordinary
            // merge-conflict sentence (vcs-providers/dolt.mjs MERGE_CONFLICT);
            // settle would merge against the flattened root and republish the
            // rows the prune deleted. So when the caller opted in (the launch
            // beads-health gate and the member beads set-up only -- never a
            // mid-sprint dispatch bracket), the recovery runs before settle:
            // it re-bootstraps only on positive flatten evidence with no
            // local-only work, refuses (throws) on evidence plus local work,
            // and otherwise puts the clone back so this ordinary conflict
            // continues to settle exactly as before.
            if (flattenConflictRecovery && pull.vcsKind === VCS_FAILURE_KINDS.MERGE_CONFLICT) {
                const rec = await recoverFlattenedClone({
                    command, member, shell: flattenConflictRecovery, log, doltOutput: pull.error,
                    requireFlattenEvidence: true,
                });
                if (rec.recovered) return { ok: true, member, recovered: true, backup: rec.backup, totalIssues: rec.totalIssues };
                log(`[Dolt] D-pull for member '${member}': no sign of a flattened remote (${rec.reason}); the clone was left as it was, treating this as an ordinary conflict.`);
            }
            const settled = await attemptSettle({ settle, member, operation: 'D-pull', error: diverged, log });
            if (settled) {
                // settle ends with its own `bd dolt pull` + `bd dolt push`, so
                // a resolved settle means this clone is already current --
                // there is nothing left for this bracket to pull.
                return { ok: true, member, recovered: true, settledTables: settled.resolvedTables || [] };
            }
            throw diverged;
        }
        if (pull.kind === 'unrelated-history') {
            // No common ancestor: settle needs one, so the settle callback is
            // deliberately NOT run. Recovery is a separate step; this only
            // makes the condition detectable. The recorded fingerprint is
            // forgotten so the next D-pull is unconditionally real.
            clearLastSyncedTip(member);
            throw unrelatedHistoryError(member, 'pull', pull);
        }
        if (pull.kind === 'auth') {
            // apra-fleet-spp: a credential failure is its own class. It is NOT
            // a divergence (nothing conflicted) and must not be described as
            // one; the remedy is re-provisioning this member's VCS auth, which
            // the bounded one-shot onAuthFailure self-heal above already tried.
            throw new DoltSyncError(
                `[Dolt] D-pull for member '${member}' failed on VCS CREDENTIALS, not a data divergence -- ${DOLT_CREDENTIAL_REMEDY} Raw: ${pull.error}`,
                { member, doltOutput: pull.error, details: { kind: 'auth', operation: 'pull' } },
            );
        }
        if (pull.kind === 'missing-tool') {
            throw missingToolSyncError(member, 'pull', pull);
        }
        if (pull.kind === 'remote-unreachable') {
            const url = extractDoltRemoteUrl(pull.error);
            throw new DoltSyncError(
                `[Dolt] member '${member}' beads sync remote is unreachable/misconfigured${url ? ` (${url})` : ''} -- the clone's sync.remote points at a path or URL that cannot be opened (e.g. a deleted test sandbox). Repair the member's .beads sync remote before re-running; retrying cannot succeed. Raw: ${pull.error}`,
                { member, doltOutput: pull.error, remoteUrl: url },
            );
        }
        const typedPullError = typedStepError(member, 'pull', pull);
        if (typedPullError) throw typedPullError;
        throw new DoltSyncError(
            `[Dolt] D-pull failed for member '${member}': ${pull.error}`,
            { member, doltOutput: pull.error },
        );
    }

    // The pull landed, so this clone is current with the remote AS OF the SHA
    // read BEFORE it. Deliberately not a post-pull read: a push that raced in
    // during the pull is not included in what we just fetched, and recording
    // the later SHA would claim freshness this clone does not have. Recording
    // the earlier one can only cost one redundant future pull.
    if (observedTip && probeUrl) setLastSyncedTip(member, observedTip, probeUrl);

    // PULL BRACKET (invariant H5): this pull really ran, so it may have merged
    // remote changes -- and a conflicted merge on the pinned bd can leave the
    // merged links uncommitted in the working set or drop them. The member
    // now owes a commit of the merged working set plus a link verify before
    // its FIRST push, even one that fast-forwards with no reconcile (see
    // doltPushAfter's `verifyLinks`). A pull skipped above merged nothing and
    // owes neither.
    if (!membersOwingLinkVerify.has(member)) membersOwingLinkVerify.set(member, 'after an earlier beads pull merged remote changes');

    // IN-SYNC CLONE AFTER PRUNE + FLATTEN: a clone that was in sync with the
    // remote before the maintenance does NOT fail its pull (flatten keeps the
    // root commit, so the merge succeeds with exit 0) -- it silently keeps the
    // rows the prune deleted, and its next push republishes them. Only at the
    // opted-in callers (launch gate, member set-up). Cheap pre-check: a clone
    // that holds nothing the remote-tracking branch lacks (a plain
    // fast-forward) cannot be carrying republishable rows, and neither can one
    // whose only differences are edits (`modified` rows) or new open beads: a
    // pruned row is a CLOSED bead the clone holds and the remote-tracking
    // branch lacks (an `added` row with status closed). So the bootstrap
    // comparison runs only on a POSITIVE suspicion (parseBdDiffKeptClosed).
    // An unreadable diff is logged and skipped: a speculative re-bootstrap of
    // every healthy member whose diff cannot be read would be destructive,
    // and any failure in it would abort the launch. The comparison itself
    // requires positive prune evidence, so an ordinary merge leaves the clone
    // untouched; evidence plus local-only work throws
    // BeadsFlattenRecoveryRefusedError before any push.
    if (flattenConflictRecovery) {
        const kept = await readKeptClosedBeads(member, { command });
        if (kept.suspect === null) {
            log(`[Dolt] D-pull for member '${member}': could not tell whether the clone holds closed beads the remote lacks after its pull (${kept.why || 'unknown'}) -- skipping the in-sync prune+flatten check`);
        } else if (kept.suspect === true) {
            const rec = await recoverFlattenedClone({
                command, member, shell: flattenConflictRecovery, log,
                requireFlattenEvidence: true, syncedPull: true,
            });
            if (rec.recovered) {
                clearLastSyncedTip(member);
                return { ok: true, member, recovered: true, backup: rec.backup, totalIssues: rec.totalIssues };
            }
        }
    }

    return { ok: true, member };
}

/**
 * Best-effort extraction of the beads/dolt table name(s) implicated in a
 * diverged `bd dolt pull`'s raw output, for preflightBeadsHealthGate()'s
 * one-line cause. Dolt's conflict text has no single stable grammar (it
 * varies with the conflict kind -- schema vs data, pull vs merge), so this
 * matches several shapes (`table <name>`, `` `<name>` table``, `conflict in
 * <name>`) rather than assuming a canonical format. Never throws; an output
 * with no recognizable table name returns `[]` so the caller can say
 * 'unknown' explicitly rather than silently omit the field.
 *
 * @param {string|null|undefined} doltOutput
 * @returns {string[]}
 */
export function extractConflictingTables(doltOutput) {
    const text = String(doltOutput == null ? '' : doltOutput);
    const tables = new Set();
    const patterns = [
        /\btables?\s+`?([A-Za-z_][\w.]*)`?/gi,
        /`([A-Za-z_][\w.]*)`\s+table/gi,
        /conflict(?:s|ed)? in\s+`?([A-Za-z_][\w.]*)`?/gi,
    ];
    for (const re of patterns) {
        let m;
        while ((m = re.exec(text)) !== null) {
            tables.add(m[1]);
        }
    }
    return [...tables];
}

/**
 * True when a failed D-pull carries the signature of a clone whose bd
 * auto-applied schema migrations were never published: dolt refuses the merge
 * because uncommitted local changes (the migrated `events` table) would be
 * stomped. Only a DoltSyncError (not a divergence/auth classification, which
 * keep their own handling) can match.
 */
export function isUnpublishedMigrationPullFailure(err) {
    if (!(err instanceof DoltSyncError) || err instanceof DoltDivergedError) return false;
    if (err.details && err.details.kind === 'auth') return false;
    return /local changes would be stomped by merge/i.test(String(err.doltOutput || err.message || ''));
}

/**
 * Heal for the signature above: publish the migrations with `bd dolt push`
 * (through doltPushAfter, so it takes the global push mutex when one is
 * supplied) and retry the pull exactly once. Any failure becomes an
 * UnpublishedSchemaMigrationsError naming the cause and the fix commands.
 */
async function publishMigrationsAndRetryPull(member, opts, firstErr) {
    const { log = () => {} } = opts;
    log(`[Dolt] D-pull for member '${member}' failed because its beads clone holds unpublished local schema migrations (bd auto-applied them); publishing with 'bd dolt push' and retrying the pull once.`);
    try {
        await doltPushAfter(member, { ...opts, pushBeads: true });
        // The pull must really run: a fingerprint skip would claim freshness.
        clearLastSyncedTip(member);
        return await doltPullBefore(member, opts);
    } catch (healErr) {
        throw new UnpublishedSchemaMigrationsError(
            `[Dolt] member '${member}' beads clone has unpublished local schema migrations (bd auto-applied them), so the D-pull fails with "local changes would be stomped by merge" -- and publishing them failed: ${healErr.message}. ` +
            `Fix: give '${member}' a valid VCS credential (provision_vcs_auth), then run 'bd dolt push' in its beads workspace to publish the migration, then 'bd dolt pull', and relaunch.`,
            { member, doltOutput: firstErr.doltOutput, cause: healErr },
        );
    }
}

/**
 * Re-bootstrap `member`'s clone after its pull failed with unrelated history
 * (beads-flatten-recovery.mjs recoverFlattenedClone; refuses -- and throws --
 * when the clone holds local-only work). The recorded remote tip is
 * forgotten either way, so the next D-pull is real.
 */
async function recoverUnrelatedHistory(member, { command, log, shell, cause }) {
    clearLastSyncedTip(member);
    const rec = await recoverFlattenedClone({ command, member, shell, log, doltOutput: cause && cause.doltOutput });
    return { ok: true, member, recovered: true, backup: rec.backup, totalIssues: rec.totalIssues };
}

/**
 * Pre-flight beads-health gate: the same D-pull probe as doltPullBefore(),
 * run before a sprint issues any mutating git or PR command, so a diverged
 * beads clone aborts the run before setup has changed anything.
 *
 * On divergence it composes and logs a single actionable line matching
 * /beads DB diverged/ naming the workspace path (a best-effort `pwd` probe on
 * `member`, falling back to the member id -- diagnostics must never block the
 * abort or throw a second, different error), the conflicting table(s) from
 * extractConflictingTables() (or 'unknown'), and the remediation text. That
 * composed string becomes the re-thrown DoltDivergedError's `.message`, which
 * the typed-abort handling persists verbatim, so one string reaches both the
 * main log and the dashboard.
 *
 * Any non-divergence outcome (DoltSyncError, or a benign skip) is passed
 * through unchanged -- it already carries doltPullBefore()'s own message.
 *
 * FLATTENED REMOTE: with `opts.flattenRecovery` (the member's SE command
 * primitives, or an async `(member) => primitives` resolver) the gate first
 * restores a recovery backup an interrupted recovery left behind, and an
 * unrelated-history pull (DoltUnrelatedHistoryError) is recovered by
 * re-bootstrapping the clone (beads-flatten-recovery.mjs): success resolves
 * `{ ok: true, recovered: true, backup }` and the launch continues; a clone
 * holding local-only work is left as it was and
 * BeadsFlattenRecoveryRefusedError is thrown. Without it the
 * DoltUnrelatedHistoryError propagates unchanged.
 *
 * PRUNED + FLATTENED REMOTE: a clone behind a remote the maintenance playbook
 * pruned and flattened fails its pull with an ordinary merge-conflict
 * sentence, not "no common ancestor" (vcs-providers/dolt.mjs MERGE_CONFLICT).
 * With `opts.flattenRecovery` the gate also passes the resolved primitives to
 * doltPullBefore as `flattenConflictRecovery`, which runs the recovery with
 * requireFlattenEvidence BEFORE settle: re-bootstrapped (`recovered: true`)
 * only on positive prune evidence and no local-only work; refused on
 * evidence plus local work; otherwise the clone is put back and settle, then
 * the DoltDivergedError below, run as before.
 *
 * @param {string} member
 * @param {{ command: Function, log?: Function, maxTransientRetries?: number, checkSyncRemoteConfigured?: Function, flattenRecovery?: object|Function }} opts
 * @returns {Promise<{ ok: true, member: string, skipped?: true, recovered?: true, backup?: string, reason?: 'no-remote'|'empty-remote'|'already-fresh'|'remote-unchanged' }>}
 */
export async function preflightBeadsHealthGate(member, opts = {}) {
    const { command, log = () => {}, flattenRecovery } = opts;
    // Flattened-remote recovery (beads-flatten-recovery.mjs), opt-in: a
    // caller passes the member's SE command primitives (or a resolver).
    const recoveryShell = flattenRecovery ? await resolveRecoveryShell(member, flattenRecovery) : null;
    if (flattenRecovery && !recoveryShell) {
        log(`[Beads Health] no command primitives could be resolved for member '${member}'; a flattened beads remote will not be recovered automatically.`);
    }
    if (recoveryShell) {
        // A crash mid-recovery left the original clone aside: put it back
        // before the pull reads anything.
        const leftover = await restoreLeftoverFlattenBackup({ command, member, shell: recoveryShell, log });
        if (leftover.restored) clearLastSyncedTip(member);
    }
    // A merge-conflicted pull is checked for a pruned+flattened remote inside
    // doltPullBefore, BEFORE its settle runs (see the ORDER note there).
    const pullOpts = recoveryShell ? { ...opts, flattenConflictRecovery: recoveryShell } : opts;
    try {
        try {
            return await doltPullBefore(member, pullOpts);
        } catch (firstErr) {
            if (recoveryShell && firstErr instanceof DoltUnrelatedHistoryError) {
                return await recoverUnrelatedHistory(member, { command, log, shell: recoveryShell, cause: firstErr });
            }
            if (!isUnpublishedMigrationPullFailure(firstErr)) throw firstErr;
            return await publishMigrationsAndRetryPull(member, opts, firstErr);
        }
    } catch (err) {
        if (!(err instanceof DoltDivergedError)) {
            throw err;
        }
        let workspace = member;
        try {
            const pwdRes = await command('pwd', {
                member_name: member,
                silent: true,
                failSoft: true,
                label: `Resolve workspace path for member '${member}' (beads-health gate diagnostics)`,
            });
            if (pwdRes && pwdRes.ok && String(pwdRes.output || '').trim()) {
                workspace = String(pwdRes.output).trim();
            }
        } catch (pwdErr) {
            log(`[Beads Health] could not resolve workspace path for member '${member}' (falling back to member id): ${(pwdErr && pwdErr.message) || pwdErr}`);
        }
        const tables = extractConflictingTables(err.doltOutput);
        const tablesText = tables.length > 0 ? tables.join(', ') : 'unknown';
        const cause =
            `[Beads Health] beads DB diverged from the shared Dolt remote (member '${member}', workspace: ${workspace}; ` +
            `conflicting table(s): ${tablesText}) -- local beads DB diverged from remote; resolve or re-init from the ` +
            `shared remote, then relaunch.`;
        log(cause);
        throw new DoltDivergedError(cause, { member, doltOutput: err.doltOutput, operation: err.operation });
    }
}

/**
 * D-push: publish `member`'s committed beads changes to the shared remote
 * after a beads-mutating step -- `bd dolt push` with a mechanical,
 * first-successful-pusher-wins reconcile. If the push is rejected because the
 * remote moved first (a race with another writer, logged as one info line,
 * not as a failure), run a BOUNDED loop of `bd dolt pull` (reconciling
 * ours/theirs by which clone resolves -- never per-conflict judgment) plus a
 * re-push: at most `maxRaceReconciles` cycles (DOLT_PUSH_RACE_MAX_RECONCILES),
 * each after a jittered wait drawn from the injected `sleep`
 * (doltRaceJitterDelayMs; `random` is injectable). A reconcile pull that cannot
 * merge is a real conflict: DoltDivergedError (after settle, when wired). Out
 * of cycles, settle runs and then a typed DoltPushRaceError (a DoltDivergedError
 * subtype, kind 'remote-race') is raised. Transient (network / server / lock)
 * failures are retried up to `maxTransientRetries`; an auth failure takes the
 * one-shot self-heal path and never enters the race loop.
 *
 * `pushBeads: false` makes this a no-op (a read-only bracket has nothing to
 * publish). Every command is issued via the injected command() with an
 * explicit member_name.
 *
 * The actual push is serialized behind a GLOBAL push mutex because two
 * concurrent dolt pushes can produce row-level conflicts, and a single
 * unresolved conflict wedges an entire clone's sync. `opts.mutex` is a client
 * with acquire()/release(); it is acquired before the first push attempt and
 * released in a `finally` on EVERY terminal path -- success, transient
 * exhaustion, and divergence -- so a failed push can never leak it. A crashed
 * holder is reclaimed by the mutex's own lease expiry, not by this bracket.
 *
 * Two paths return the benign `{ ok: true, pushed: false, reconciled: false,
 * skipped: true, reason: 'no-remote' }` instead of throwing: a 'no-remote'
 * classification, and -- defense in depth -- any non-diverged failure
 * classifyDoltFailure cannot recognize as 'no-remote' from stderr alone (e.g.
 * a credentials error from a mis-wired Dolt-level remote) when `member`'s
 * bd-level sync.remote is itself absent/neutralized, since nothing is
 * supposed to leave such a clone. A clone with an actively configured
 * sync.remote still throws DoltSyncError on that failure. Override the check
 * with `opts.checkSyncRemoteConfigured` (same `(member, {command, log}) =>
 * Promise<boolean>` shape) in tests.
 *
 * `onAuthFailure` is threaded through to every runDoltStep call below
 * (including the reconcile/re-push) -- see runDoltStep's AUTH SELF-HEAL
 * CONTRACT.
 *
 * REMOTE-TIP FINGERPRINT: a successful push (first attempt or a re-push
 * after a reconcile) FORGETS this member's recorded tip and issues no
 * `git ls-remote` at all -- see "WHY A PUSH CANNOT MINT A FINGERPRINT" above
 * doltPullBefore. The pusher's next D-pull is therefore always real.
 *
 * `opts.settle` is the optional deterministic conflict-settlement callback
 * (buildSettleCallback, dolt-settle.mjs). When present, a divergence that
 * outlives the bounded reconcile runs settle before the DoltDivergedError is
 * surfaced as BEADS_SYNC_CONFLICT; when absent the divergence propagates
 * immediately (pre-settle behavior).
 *
 * `opts.verifyLinks(member)` is the optional VERIFY-BEFORE-PUSH hook
 * (beadsScope.verifyLinksBeforePush, wired through git-sync.mjs). Invariant
 * H5: a parent-child or blocks link a conflicted pull dropped is never
 * absent from what a beads push publishes. A conflicted reconcile
 * `bd dolt pull` on the pinned bd can leave the merged links uncommitted
 * in the working set (so the push publishes a commit without them) or drop
 * them outright, so after EVERY reconcile pull in this push path (each race
 * cycle and the second, auth-shaped reconcile) and BEFORE the re-push this
 * function first commits the merged working set
 * (DOLT_COMMIT_MERGED_WORKING_SET_CMD), then runs the hook, which restores
 * any link still missing on this clone. When it throws (a restore failed, or the links
 * could not be read) NO re-push is issued and that typed error
 * (ParentLinkRestoreError) propagates; the member is then remembered as
 * owing a verify, so its next doltPushAfter runs the hook before its FIRST
 * push too (the lossy merge is already in its local clone and a plain push
 * would publish it). The same commit + verify runs before the FIRST push of
 * a member whose pull in doltPullBefore (pre-dispatch or the launch gate)
 * really ran, even when that push fast-forwards with no reconcile: the
 * merge that pull made is in the working set. The hook restores only links
 * a conflicted pull dropped on that clone (beads-scope.mjs pull bracket), so
 * links an agent removed after the pull are not restored. Without the
 * option this function behaves exactly as before.
 *
 * @param {string} member
 * @param {{ command: Function, pushBeads?: boolean, log?: Function, maxTransientRetries?: number, mutex?: { acquire: Function, release: Function }, sprintId?: string, checkSyncRemoteConfigured?: Function, onAuthFailure?: Function, settle?: () => Promise<{ ok: boolean, resolvedTables?: string[] }>, verifyLinks?: (member: string) => Promise<unknown> }} opts
 * @returns {Promise<{ ok: true, member: string, pushed: boolean, reconciled: boolean, skipped?: true, reason?: 'no-remote', recovered?: true, settledTables?: string[] }>}
 */
/**
 * Members that owe a commit of the merged working set plus a link verify
 * before their next push attempt (see doltPushAfter's `verifyLinks`), with
 * why: a pull in doltPullBefore merged remote changes into the clone, or
 * the member's last verify-before-push failed (its clone may still lack a
 * link). Paid off by the first verify that succeeds.
 */
const membersOwingLinkVerify = new Map();

/** Forget every owed link verify (tests). */
export function clearMembersOwingLinkVerify() { membersOwingLinkVerify.clear(); }

/** The commit doltPushAfter's verify-before-push issues before reading links (see verifyLinksBeforePush there). */
export const DOLT_COMMIT_MERGED_WORKING_SET_CMD = 'bd dolt commit -m "fleet-sprint: commit merged working set before push"';

export async function doltPushAfter(member, opts = {}) {
    // `maxTransientRetries` is deliberately NOT defaulted here -- see
    // doltPullBefore. `remoteTipFingerprint` is accepted for call-site parity
    // with doltPullBefore but has nothing to switch off on the push side any
    // more: a push never probes and never records (it only forgets).
    const { command, pushBeads = true, log = () => {}, maxTransientRetries, mutex, sprintId, checkSyncRemoteConfigured, onAuthFailure, sleep, backoffBaseMs, timeoutS, maxTotalS, settle, renewIntervalMs = DOLT_MUTEX_RENEW_INTERVAL_MS, spawnOutageBudgetMs, now, memberTarget, lockProbeAfterMs, lockProbeTimer, maxRaceReconciles, random = Math.random, abandonedHoldMs, verifyLinks } = opts;
    // Bounded race-reconcile loop (see doltPushGuarded): cycle count and the
    // jittered wait before each cycle, drawn from the injectable `sleep`.
    const raceMaxReconciles = Number.isInteger(maxRaceReconciles) && maxRaceReconciles > 0 ? maxRaceReconciles : DOLT_PUSH_RACE_MAX_RECONCILES;
    const raceSleep = typeof sleep === 'function' ? sleep : defaultSleep;
    const raceJitterDelayMs = (cycle) => doltRaceJitterDelayMs(cycle, backoffBaseMs === undefined || backoffBaseMs === null ? DOLT_PUSH_RACE_BACKOFF_BASE_MS : backoffBaseMs, random);
    // Sync commands this push gave up on while they were still running on the
    // member (a lock-held fail-fast, see runDoltStep). The push mutex is kept
    // until they end -- see the release in the finally below.
    const abandonedAttempts = [];
    const onAbandonedAttempt = (pending) => {
        abandonedAttempts.push(pending);
        if (typeof opts.onAbandonedAttempt === 'function') opts.onAbandonedAttempt(pending);
    };
    if (typeof command !== 'function') {
        throw new Error("doltPushAfter requires an injected command() in opts");
    }

    if (!pushBeads) {
        return { ok: true, member, pushed: false, reconciled: false };
    }

    // Gate BEFORE issuing: bd auto-provisions a Dolt-level remote from git's
    // own origin on the push attempt itself, so merely ATTEMPTING the push on
    // a clone with valid credentials can succeed against the real shared
    // remote even though bd-level sync.remote is neutralized. The check fails
    // CLOSED (any inconclusive read reports configured), so it can only ever
    // suppress a push that was already declared must not happen. The
    // failure-path downgrade below stays as defense in depth.
    const preGateCheckFn = checkSyncRemoteConfigured || isMemberSyncRemoteConfigured;
    // apra-fleet-7h6n.5: cache the pre-gate's boolean result so the
    // failure-path downgrade below (which used to re-invoke the same probe a
    // second time in this call) can reuse it instead of re-probing. By the
    // time the failure path runs, this pre-gate has already returned `true`
    // (a `false` result exits right here), so reusing it there is
    // behavior-preserving, not a new assumption.
    const syncRemoteConfiguredAtPreGate = await preGateCheckFn(member, { command, log });
    if (!syncRemoteConfiguredAtPreGate) {
        log(`[Dolt] D-push for member '${member}' skipped pre-attempt: bd-level sync.remote neutralized/absent -- no push command issued`);
        return { ok: true, member, pushed: false, reconciled: false, skipped: true, reason: 'no-remote' };
    }

    // Serialize this push behind the global mutex: acquire (waiting our FIFO
    // turn) before touching the remote; release on every exit.
    //
    // LEASE RENEWAL (docs/dolt-sync-redesign.md Part 3.4): the mutex lease is
    // 60s and reclaimExpired() force-evicts at expiry EVEN IF the holder is
    // alive. This bracket can legitimately outlive that -- a push, a reconcile
    // pull, and now a full settle (ephemeral server spawn + merge + resolve +
    // republish) -- so acquiring once and never renewing silently loses mutual
    // exclusion mid-operation. Renew on an interval well under the lease while
    // we hold it, and stop renewing in the same `finally` that releases.
    let grant = null;
    /** The pre-push refs/dolt/data read; set inside the mutex below. */
    let landedCheck = { url: null, preTip: null, preEmpty: false, why: 'not read' };
    if (mutex && typeof mutex.acquire === 'function') {
        grant = await mutex.acquire(sprintId || member, { pid: process.pid });
    }
    let renewTimer = null;
    if (grant && mutex && typeof mutex.renew === 'function') {
        renewTimer = setInterval(() => {
            Promise.resolve()
                .then(() => mutex.renew(grant.token))
                .then((renewed) => {
                    if (renewed === false) {
                        log(`[Dolt] mutex lease renewal for member '${member}' was REFUSED (the lease was already reclaimed) -- another sprint may now hold the push mutex.`);
                    }
                })
                .catch((renewErr) => {
                    log(`[Dolt] mutex lease renewal for member '${member}' failed (non-fatal; the lease may expire): ${(renewErr && renewErr.message) || renewErr}`);
                });
        }, renewIntervalMs);
        if (typeof renewTimer.unref === 'function') renewTimer.unref();
    }
    try {
        // Read refs/dolt/data before the first push so a push that reports
        // success can be checked against it (see "D-push landed check" above).
        // Inside the mutex: no other push from this fleet can move the tip
        // between this read and our push.
        landedCheck = await beginDoltPushLandedCheck(member, { command, log });
        return await doltPushGuarded();
    } finally {
        const releaseMutex = async () => {
            if (renewTimer) clearInterval(renewTimer);
            if (grant && mutex && typeof mutex.release === 'function') {
                try {
                    await mutex.release(grant.token);
                } catch (relErr) {
                    log(`[Dolt] mutex release after D-push for member '${member}' failed (non-fatal; lease will expire): ${relErr.message}`);
                }
            }
        };
        if (abandonedAttempts.length > 0 && grant) {
            // A `bd dolt push` this bracket stopped waiting for is still
            // running on the member and could still publish once the lock
            // frees. Releasing the mutex now would let another writer push
            // concurrently with it, so the mutex (and its lease renewal) is
            // held until that command ends -- while this call returns
            // immediately. BOUNDED: the heartbeat wrapper keeps that command
            // alive up to the total limit even while bd only waits on the
            // lock, so the hold is capped at the silence limit + grace (the
            // bound before the heartbeat existed); past it the mutex is
            // released with a loud line. A late publish by the abandoned
            // command is then a remote that moved, which the next push's
            // landed check and race reconcile already handle.
            const holdMs = Number(abandonedHoldMs) > 0
                ? Number(abandonedHoldMs)
                : (Number(timeoutS) > 0 ? Number(timeoutS) : DOLT_STEP_TIMEOUT_S) * 1000 + DOLT_SYNC_CLIENT_GRACE_MS;
            log(`[Dolt] D-push for member '${member}' stopped waiting for a sync command that is still running on the member; keeping the push mutex until that command ends (at most ${Math.round(holdMs / 1000)}s) so it cannot publish concurrently with another writer.`);
            let holdTimer = null;
            const bounded = new Promise((resolve) => {
                holdTimer = setTimeout(() => {
                    log(`[Dolt] D-push for member '${member}': the abandoned sync command is STILL running on the member after ${Math.round(holdMs / 1000)}s (blocked behind the beads lock holder named above); releasing the push mutex now so other writers are not blocked. That command may still publish once the lock frees -- stop the lock holder on that member.`);
                    resolve();
                }, holdMs);
                if (holdTimer && typeof holdTimer.unref === 'function') holdTimer.unref();
            });
            Promise.race([Promise.allSettled(abandonedAttempts), bounded])
                .then(() => { clearTimeout(holdTimer); return releaseMutex(); });
        } else {
            await releaseMutex();
        }
    }

    // The push-side divergence terminal. A divergence that outlives the
    // bounded first-successful-pusher-wins reconcile is exactly the
    // wedged-clone failure settleDoltConflicts() exists for. When an
    // `opts.settle` callback is wired (runner.js builds it via
    // buildSettleCallback and threads it through DoltSync.syncAfter), this
    // terminal runs it, and only surfaces the DoltDivergedError (which
    // runner.js classifies as the terminal BEADS_SYNC_CONFLICT) if settle
    // itself failed operationally. Unlike the retired Tier 2, a settle that
    // resolves IS a verified recovery: it republishes and verifies the push
    // before returning. With no settle callback wired the behavior is
    // unchanged: the DoltDivergedError propagates immediately.
    async function surfaceDivergence(divergedError, operation) {
        // Either terminal leaves the remote at a SHA this member never
        // observed (settle republishes; an unrecovered divergence leaves the
        // clone wedged), so drop the fingerprint and force a real next pull.
        clearLastSyncedTip(member);
        const settled = await attemptSettle({ settle, member, operation: `D-push (${operation})`, error: divergedError, log });
        if (settled) {
            return { ok: true, member, pushed: true, reconciled: true, recovered: true, settledTables: settled.resolvedTables || [] };
        }
        throw divergedError;
    }

    /**
     * A push landed. The remote's refs/dolt/data is now a SHA minted inside
     * the push that this module has no local, network-free way to learn (see
     * "WHY A PUSH CANNOT MINT A FINGERPRINT" above doltPullBefore), and any
     * post-push network read could observe an unrelated machine's later push
     * instead of ours. So the only correct bookkeeping is to FORGET whatever
     * fingerprint this member carried: the next D-pull is real. Local-only,
     * no command is issued.
     */
    function forgetTipAfterPush() {
        if (clearLastSyncedTip(member) > 0) {
            log(`[Dolt] D-push for member '${member}' landed; forgetting its remote-tip fingerprint (the remote is now at a SHA only the push knows) so the next D-pull is real.`);
        }
    }

    /**
     * runDoltStep's checkLandedAfterTimeout for every push step: after a
     * timed-out push and before any retry, did the push land anyway? Reads
     * the CURRENT landedCheck (re-read before each re-push). Returns the
     * verdict when it landed ('moved') or the remote already has everything
     * ('up-to-date'), else null (retry as before).
     */
    async function pushLandedAfterTimeout() {
        const verdict = await checkDoltPushLanded(member, { command, check: landedCheck });
        return verdict.status === 'moved' || verdict.status === 'up-to-date' ? verdict : null;
    }

    /**
     * A push step reported success. Decide whether it actually landed (see
     * "D-push landed check" above) before logging it as landed or returning
     * success. A push that provably did not land is retried once; if it still
     * did not land, a DoltSyncError with details.kind 'push-not-landed' is
     * thrown for the caller's degrade/fatal policy (DoltSync.syncAfter).
     */
    async function confirmPushLanded(result, label) {
        let verdict = await checkDoltPushLanded(member, { command, check: landedCheck });
        if (verdict.status === 'not-landed') {
            log(`[Dolt] ${label} reported success but the push did NOT land: ${verdict.why}. Retrying the push once.`);
            const retry = await runDoltStep({
                command, member, cmd: 'bd dolt push',
                label: `D-push retry after an unlanded push for '${member}'`, log, maxTransientRetries, onAuthFailure, sleep, backoffBaseMs, timeoutS, maxTotalS, spawnOutageBudgetMs, now, memberTarget, lockProbeAfterMs, lockProbeTimer, onAbandonedAttempt,
                checkLandedAfterTimeout: pushLandedAfterTimeout,
            });
            const typedRetryError = retry.ok ? null : typedStepError(member, 'push retry after an unlanded push', retry);
            if (typedRetryError) {
                clearLastSyncedTip(member);
                throw typedRetryError;
            }
            const firstWhy = verdict.why;
            verdict = retry.ok
                ? await checkDoltPushLanded(member, { command, check: landedCheck })
                : { status: 'not-landed', why: `${firstWhy}; the retry push failed: ${retry.error}` };
            if (verdict.status === 'not-landed') {
                clearLastSyncedTip(member);
                throw new DoltSyncError(
                    `[Dolt] D-push for member '${member}' did not land on the remote: \`bd dolt push\` reported success but ${verdict.why}. The member's beads changes have NOT reached the shared remote.`,
                    { member, doltOutput: verdict.why, details: { kind: 'push-not-landed', operation: 'push' } },
                );
            }
        }
        if (verdict.status === 'up-to-date') {
            clearLastSyncedTip(member);
            log(`[Dolt] D-push for member '${member}': nothing to publish (${DOLT_DATA_REF} unchanged and the clone holds no changes the remote lacks).`);
            return { ...result, upToDate: true };
        }
        if (verdict.status === 'unverified' && landedCheck.url) {
            log(`[Dolt] D-push for member '${member}' reported success, but whether it landed could not be verified: ${verdict.why}`);
        }
        forgetTipAfterPush();
        return result;
    }

    /**
     * Invariant H5 (see the `verifyLinks` note above): after a pull inside
     * this push path and before the next push, restore every vanished
     * in-scope link on this clone. A throw aborts the push (no push command
     * is issued after it) and leaves the member owing a verify.
     */
    async function verifyLinksBeforePush(when, { commitWorkingSet = true } = {}) {
        if (typeof verifyLinks !== 'function') return;
        try {
            if (commitWorkingSet) {
                // First COMMIT the merged working set. Measured on the pinned bd
                // (1.3.x, embedded): after a conflicted `bd dolt pull` that
                // auto-merges, the merged dependency rows (parent-child AND blocks
                // links) sit in the clone's working set UNCOMMITTED -- `bd list`
                // on this clone shows every link, yet `bd dolt push` publishes
                // only the commit, which lacks them, so every other clone loses
                // them on its next pull. A link read alone can never see that
                // loss; committing first makes what is pushed equal what is read.
                // A clean working set answers "Nothing to commit." with exit 0.
                const commit = await runDoltStep({
                    command, member, cmd: DOLT_COMMIT_MERGED_WORKING_SET_CMD,
                    label: `D-push commit of the merged working set for '${member}'`, log, maxTransientRetries, sleep, backoffBaseMs, timeoutS, maxTotalS, spawnOutageBudgetMs, now, memberTarget, lockProbeAfterMs, lockProbeTimer, onAbandonedAttempt,
                });
                if (!commit.ok) {
                    const typed = typedStepError(member, 'commit of the merged working set before push', commit);
                    throw typed || new ParentLinkRestoreError(
                        `ERROR: could not commit member '${member}' merged beads working set before its push: ${commit.error}. ` +
                        'Links a conflicted pull merged into the working set would not be published, so the push is aborted; ' +
                        `commit it by hand with '${DOLT_COMMIT_MERGED_WORKING_SET_CMD}' on that clone, or let the next push retry.`,
                        { edges: [] },
                    );
                }
            }
            await verifyLinks(member);
        } catch (err) {
            membersOwingLinkVerify.set(member, 'an earlier verify for this member failed');
            log(`[Dolt] D-push for member '${member}' ABORTED ${when}: the beads links could not be verified/restored, so the push is not issued and nothing lossy is published. ${(err && err.message) || err}`);
            throw err;
        }
        membersOwingLinkVerify.delete(member);
    }

    async function doltPushGuarded() {
    if (membersOwingLinkVerify.has(member) && typeof verifyLinks === 'function') {
        await verifyLinksBeforePush(`before its first push (${membersOwingLinkVerify.get(member)})`);
    } else {
        // Every push reads the pushing clone first, even with nothing owed:
        // a link it lost since its last read with no pull in between was
        // removed on purpose there, and the hook records it run-wide so no
        // other clone's pull comparison restores it (beads-scope.mjs).
        await verifyLinksBeforePush('before its first push', { commitWorkingSet: false });
    }
    let push = await runDoltStep({
        command, member, cmd: 'bd dolt push',
        label: `D-push for '${member}'`, log, maxTransientRetries, onAuthFailure, sleep, backoffBaseMs, timeoutS, maxTotalS, spawnOutageBudgetMs, now, memberTarget, lockProbeAfterMs, lockProbeTimer, onAbandonedAttempt,
        expectedFailureKinds: ['diverged'], checkLandedAfterTimeout: pushLandedAfterTimeout,
    });
    if (push.ok) {
        return await confirmPushLanded({ ok: true, member, pushed: true, reconciled: false }, `D-push for member '${member}'`);
    }

    if (push.kind === 'no-remote') {
        log(`[Dolt] D-push for member '${member}' skipped: no dolt remote configured (nothing to push)`);
        return { ok: true, member, pushed: false, reconciled: false, skipped: true, reason: 'no-remote' };
    }

    if (push.kind !== 'diverged') {
        // Transient-exhausted or unknown failure -- not a divergence, so no
        // reconcile. Before surfacing it as fatal, consult the member's OWN
        // bd-level sync.remote, independent of Dolt's raw remote wiring and
        // of classifyDoltFailure's stderr pattern matching (which can
        // misclassify a neutralized-sandbox failure as 'unknown'). An
        // absent sync.remote means nothing is supposed to be pushed from this
        // clone, so the failure is the same benign no-remote skip.
        // apra-fleet-7h6n.5: reuse the pre-gate's cached probe result instead
        // of re-invoking checkSyncRemoteConfigured/isMemberSyncRemoteConfigured
        // a second time -- see the pre-gate's comment above for why this is
        // always `true` by the time this failure path is reachable.
        const syncRemoteConfigured = syncRemoteConfiguredAtPreGate;
        if (!syncRemoteConfigured) {
            log(`[Dolt] D-push for member '${member}' skipped: no dolt remote configured (bd-level sync.remote neutralized/absent; push failure treated as benign: ${push.error})`);
            return { ok: true, member, pushed: false, reconciled: false, skipped: true, reason: 'no-remote' };
        }
        if (push.kind === 'unrelated-history') {
            throw unrelatedHistoryError(member, 'push', push);
        }
        if (push.kind === 'auth') {
            // apra-fleet-spp: the live 2026-08-02 fleet-mac failure. This used
            // to reach the reconcile ladder and end as DoltDivergedError
            // ("still rejected after one reconcile pull"), which was simply
            // false -- nothing had diverged. It is now its own terminal class,
            // reached only after the bounded one-shot auth self-heal above.
            throw new DoltSyncError(
                `[Dolt] D-push for member '${member}' failed on VCS CREDENTIALS, not a data divergence -- ${DOLT_CREDENTIAL_REMEDY} Raw: ${push.error}`,
                { member, doltOutput: push.error, details: { kind: 'auth', operation: 'push' } },
            );
        }
        if (push.kind === 'missing-tool') {
            throw missingToolSyncError(member, 'push', push);
        }
        if (push.kind === 'remote-unreachable') {
            const url = extractDoltRemoteUrl(push.error);
            throw new DoltSyncError(
                `[Dolt] member '${member}' beads sync remote is unreachable/misconfigured${url ? ` (${url})` : ''} -- the clone's sync.remote points at a path or URL that cannot be opened (e.g. a deleted test sandbox). Repair the member's .beads sync remote before re-running; retrying cannot succeed. Raw: ${push.error}`,
                { member, doltOutput: push.error, remoteUrl: url },
            );
        }
        const typedPushError = typedStepError(member, 'push', push);
        if (typedPushError) throw typedPushError;
        throw new DoltSyncError(
            `[Dolt] D-push for member '${member}' failed: ${push.error}`,
            { member, doltOutput: push.error },
        );
    }

    // Push loser: another writer published first. Reconcile MECHANICALLY
    // (ours/theirs fixed by which clone resolves -- first-successful-pusher-
    // wins) with a D-pull then a re-push, as a BOUNDED loop: a busy remote can
    // reject the re-push again, which is the same race, not a data conflict.
    // Each cycle waits a jittered backoff first so racing writers spread out.
    // Still inside the push mutex. A reconcile pull that cannot merge is a
    // real data conflict and keeps the settle/surfaceDivergence terminal;
    // running out of cycles throws DoltPushRaceError.
    let reconcileCycles = 0;
    while (push.kind === 'diverged') {
        if (reconcileCycles >= raceMaxReconciles) {
            // Out of cycles. A push that stays rejected after clean pulls is
            // either a remote that never went quiet or a wedged clone, and
            // the two cannot be told apart here, so the deterministic settle
            // still gets its chance (surfaceDivergence) before the typed race
            // error surfaces.
            log(`[Dolt] D-push for member '${member}' still rejected after ${reconcileCycles} reconcile cycle(s), each pull merging cleanly -- other writers kept publishing first.`);
            return await surfaceDivergence(
                new DoltPushRaceError(
                    `[Dolt] D-push for member '${member}' kept losing a race with other writers on the shared remote: the push was rejected non-fast-forward after each of ${reconcileCycles} reconcile pull(s), and every pull merged cleanly. Not a credential problem. The member's beads changes are safe in its local clone but have not reached the remote.`,
                    { member, doltOutput: push.error, operation: 'push', details: { attempts: reconcileCycles } },
                ),
                'push',
            );
        }
        reconcileCycles += 1;
        log(`[Dolt] D-push for member '${member}' lost a race with another writer; reconciling (cycle ${reconcileCycles}/${raceMaxReconciles}: D-pull then re-push, first-successful-pusher-wins).`);
        const delayMs = raceJitterDelayMs(reconcileCycles);
        if (delayMs > 0) await raceSleep(delayMs);
        const reconcile = await runDoltStep({
            command, member, cmd: 'bd dolt pull',
            label: `D-push reconcile pull for '${member}'`, log, maxTransientRetries, onAuthFailure, sleep, backoffBaseMs, timeoutS, maxTotalS, spawnOutageBudgetMs, now, memberTarget, lockProbeAfterMs, lockProbeTimer, onAbandonedAttempt,
        });
        if (!reconcile.ok) {
            if (reconcile.kind === 'diverged') {
                return await surfaceDivergence(
                    new DoltDivergedError(
                        `[Dolt] D-push reconcile pull for member '${member}' hit an unmergeable beads conflict -- must not be retried blindly: ${reconcile.error}`,
                        { member, doltOutput: reconcile.error, operation: 'push-reconcile' },
                    ),
                    'push-reconcile',
                );
            }
            const typedReconcileError = typedStepError(member, 'push reconcile pull', reconcile);
            if (typedReconcileError) throw typedReconcileError;
            throw new DoltSyncError(
                `[Dolt] D-push reconcile pull for member '${member}' failed: ${reconcile.error}`,
                { member, doltOutput: reconcile.error },
            );
        }

        // H5: the reconcile pull may have dropped links; restore them on
        // this clone BEFORE the re-push publishes the merge.
        await verifyLinksBeforePush(`after reconcile pull ${reconcileCycles}`);

        // The remote moved under the rejected push (that is why it was
        // rejected), so the landed check's pre-push tip is re-read now:
        // compared against the stale one, another writer's push would read
        // as ours landing.
        landedCheck = await beginDoltPushLandedCheck(member, { command, log });
        push = await runDoltStep({
            command, member, cmd: 'bd dolt push',
            label: `D-push re-push after reconcile for '${member}'`, log, maxTransientRetries, onAuthFailure, sleep, backoffBaseMs, timeoutS, maxTotalS, spawnOutageBudgetMs, now, memberTarget, lockProbeAfterMs, lockProbeTimer, onAbandonedAttempt,
            expectedFailureKinds: ['diverged'], checkLandedAfterTimeout: pushLandedAfterTimeout,
        });
        if (push.ok) {
            return await confirmPushLanded({ ok: true, member, pushed: true, reconciled: true }, `D-push re-push after reconcile for member '${member}'`);
        }
    }

    if (push.kind === 'auth' && !push.selfHealed) {
        // apra-fleet-spp.3: same mislabel class as the first-push/pull paths,
        // just reached via the post-reconcile re-push -- a credential that
        // lapsed mid-reconcile is not a data divergence, so it must not be
        // folded into DoltDivergedError below.
        //
        // Reached only when the bounded self-heal did NOT re-provision (no
        // onAuthFailure wired, or the self-heal itself threw). With no
        // evidence that the credentials were refreshed, a stale credential is
        // still the best explanation and this stays an auth terminal.
        throw new DoltSyncError(
            `[Dolt] D-push re-push after reconcile for member '${member}' failed on VCS CREDENTIALS, not a data divergence -- ${DOLT_CREDENTIAL_REMEDY} Raw: ${push.error}`,
            { member, doltOutput: push.error, details: { kind: 'auth', operation: 'push-reconcile-repush' } },
        );
    }

    if (push.kind === 'auth') {
        // AUTH-SHAPED BUT PROVABLY NOT AUTH (live 2026-09-11, fleet-lin-dev1).
        //
        // Reaching this line means ALL THREE of the following already
        // happened, in this order, against this same remote:
        //   1. the FIRST push was rejected non-fast-forward ('diverged') --
        //      which is itself PROOF the remote authenticated this clone:
        //      a remote cannot compare refs and reject a push it never let in;
        //   2. the bounded reconcile D-pull SUCCEEDED;
        //   3. the re-push failed auth-shaped, runDoltStep's one-shot
        //      self-heal re-provisioned the credentials (`selfHealed`), and
        //      the retry with the FRESH credentials failed identically.
        //
        // So the credentials are demonstrably fine and re-minting them again
        // cannot help. Dolt's chunk-upload phase ('addTableFiles,
        // updateManifestAddFiles') reports a stale/unfinished-reconcile push
        // with git's credential-prompt text ("could not read Username"),
        // which classifyDoltFailure -- correctly, in isolation -- reads as
        // auth. Treating it as auth here is what produced the observed
        // production pathology: the engine looped provision_vcs_auth (51
        // repeated failures across one run's logs, each reporting
        // "provision_vcs_auth succeeded" and then failing identically) and
        // terminated with the misleading "failed on VCS CREDENTIALS, not a
        // data divergence" reason, when the actual cause was a local Dolt
        // clone behind the remote that a plain pull-then-push cleared.
        //
        // Do NOT fix this by loosening the 'auth' patterns: each message
        // classifies correctly on its own, and widening them would regress
        // apra-fleet-spp (a real credential failure being read as
        // divergence). The signal is the SEQUENCE, so it is judged here.
        //
        // Remedy = the reconcile that did not finish: ONE more bounded
        // D-pull + re-push cycle, deliberately WITHOUT `onAuthFailure`, so
        // this path can never re-enter the credential-reprovision loop it
        // exists to break. Still bounded (two cycles total, never a loop),
        // keeping apra-fleet-417.3's first-successful-pusher-wins contract.
        log(`[Dolt] D-push re-push after reconcile for member '${member}' failed with auth-shaped text, but VCS credentials are provably NOT the cause: the first push's non-fast-forward rejection proves the remote authenticated this clone moments earlier, and the credentials have since been re-provisioned and still fail identically. Treating it as an unfinished reconcile (a local clone behind the remote) and running ONE more bounded D-pull + re-push, with credential self-heal disabled. Raw: ${push.error}`);

        const secondReconcile = await runDoltStep({
            command, member, cmd: 'bd dolt pull',
            label: `D-push second reconcile pull for '${member}'`, log, maxTransientRetries, sleep, backoffBaseMs, timeoutS, maxTotalS, spawnOutageBudgetMs, now, memberTarget, lockProbeAfterMs, lockProbeTimer, onAbandonedAttempt,
        });
        if (!secondReconcile.ok) {
            if (secondReconcile.kind === 'diverged') {
                return await surfaceDivergence(
                    new DoltDivergedError(
                        `[Dolt] D-push second reconcile pull for member '${member}' hit an unmergeable beads conflict -- must not be retried blindly: ${secondReconcile.error}`,
                        { member, doltOutput: secondReconcile.error, operation: 'push-reconcile' },
                    ),
                    'push-reconcile',
                );
            }
            const typedSecondReconcileError = typedStepError(member, 'push second reconcile pull', secondReconcile);
            if (typedSecondReconcileError) throw typedSecondReconcileError;
            throw new DoltSyncError(
                `[Dolt] D-push second reconcile pull for member '${member}' failed: ${secondReconcile.error}`,
                { member, doltOutput: secondReconcile.error },
            );
        }

        // H5: same verify as every reconcile cycle above.
        await verifyLinksBeforePush('after the second reconcile pull');

        landedCheck = await beginDoltPushLandedCheck(member, { command, log });
        push = await runDoltStep({
            command, member, cmd: 'bd dolt push',
            label: `D-push second re-push after reconcile for '${member}'`, log, maxTransientRetries, sleep, backoffBaseMs, timeoutS, maxTotalS, spawnOutageBudgetMs, now, memberTarget, lockProbeAfterMs, lockProbeTimer, onAbandonedAttempt,
            checkLandedAfterTimeout: pushLandedAfterTimeout,
        });
        if (push.ok) {
            return await confirmPushLanded({ ok: true, member, pushed: true, reconciled: true }, `D-push second re-push after reconcile for member '${member}'`);
        }

        return await surfaceDivergence(
            new DoltDivergedError(
                `[Dolt] D-push for member '${member}' still rejected after TWO bounded reconcile pulls -- refusing to retry further. The failure text names VCS credentials, but they were re-provisioned mid-ladder and the remote authenticated this clone earlier in the same ladder, so this is a stale/unmergeable clone, not a credential problem: ${push.error}`,
                { member, doltOutput: push.error, operation: 'push' },
            ),
            'push',
        );
    }

    // The re-push failed for a reason that is neither the race nor auth
    // (e.g. an unknown failure the one-shot self-heal could not clear).
    return await surfaceDivergence(
        new DoltDivergedError(
            `[Dolt] D-push for member '${member}' re-push failed (${push.kind}) after ${reconcileCycles} reconcile pull(s) -- refusing to retry further: ${push.error}`,
            { member, doltOutput: push.error, operation: 'push' },
        ),
        'push',
    );
    } // end doltPushGuarded
}

// ---------------------------------------------------------------------------
// Structured outcomes and the bounded DEGRADED-BUT-NON-FATAL path
// (apra-fleet-417.3.1 / apra-fleet-417.3)
// ---------------------------------------------------------------------------
//
// PRODUCT DECISION (417.3, do not relitigate): concurrent multi-agent dolt
// push/pull is a NORMAL condition, and a beads-sync hiccup must never
// hard-abort an otherwise healthy sprint. The primitives above still THROW --
// that is what the fatal call sites and the existing DoltDivergedError /
// DoltSyncError consumers (terminal-reason resolution, conflict-dump capture,
// PostDispatchSyncError wrapping) rely on. What changes here is the DEFAULT at
// the purpose-based entry points: syncBefore()/syncAfter() answer with a
// STRUCTURED OUTCOME instead of throwing, and a hard abort is now something a
// call site asks for EXPLICITLY (`fatal: true`), not what it gets by accident.
//
// Outcome shape (a superset of the primitives' old return objects, so every
// existing consumer of `.skipped` / `.reason` / `.pushed` / `.reconciled`
// keeps working unchanged):
//
//   { ok, kind, degraded, detail, member, operation, error?, ...legacy fields }
//
//   ok        -- did the sync do what it was asked to do (a benign skip is ok)
//   kind      -- 'synced' | 'no-remote' | 'empty-remote' | 'already-fresh'
//                | 'remote-unchanged' | 'diverged' | 'auth' | 'transient'
//                | 'remote-unreachable' | 'unknown'
//   degraded  -- true when the sync FAILED and the sprint is continuing anyway
//   detail    -- one human-readable line (the underlying error's message)
//   error     -- the underlying typed error, retained for later escalation
//
// VISIBILITY: a degraded outcome is never silent. It is logged loudly, passed
// to the optional `onDegraded` hook (the seam a caller uses to file a flagged
// follow-up bead), and appended to a module-level record list that
// getDegradedSyncRecords() exposes so a sprint can report "these syncs did not
// land". A record for `member` is retired when a later syncAfter() for the same
// member succeeds -- i.e. the NEXT bracket IS the queued retry; no separate
// retry timer exists or is wanted.

const degradedSyncRecords = [];

/**
 * Append a degraded-sync record to the module-level visibility list.
 *
 * @param {{ member: string, operation: string, kind: string, detail: string }} record
 * @returns {object} the stored record (timestamped)
 */
export function recordDegradedSync(record) {
    const stored = { at: new Date().toISOString(), pendingRetry: true, ...record };
    degradedSyncRecords.push(stored);
    return stored;
}

/**
 * Every degraded sync recorded so far this process, oldest first. Optionally
 * filtered to one member. Returns copies: callers cannot mutate the log.
 *
 * @param {{ member?: string, pendingOnly?: boolean }} [filter]
 * @returns {object[]}
 */
export function getDegradedSyncRecords(filter = {}) {
    const { member, pendingOnly = false } = filter;
    return degradedSyncRecords
        .filter((r) => (member ? r.member === member : true))
        .filter((r) => (pendingOnly ? r.pendingRetry : true))
        .map((r) => ({ ...r }));
}

/**
 * Retire this member's pending degraded records after a later sync for the
 * same member succeeded (the queued retry landed). With no member, clears the
 * whole list -- test hygiene only.
 *
 * @param {string} [member]
 * @returns {number} how many records were retired
 */
export function clearDegradedSyncRecords(member) {
    if (member === undefined) {
        const n = degradedSyncRecords.length;
        degradedSyncRecords.length = 0;
        return n;
    }
    let n = 0;
    for (const r of degradedSyncRecords) {
        if (r.member === member && r.pendingRetry) {
            r.pendingRetry = false;
            r.resolvedAt = new Date().toISOString();
            n += 1;
        }
    }
    return n;
}

/**
 * Classify a thrown dolt-sync error into an outcome `kind`. A DoltDivergedError
 * is 'diverged' by construction; anything else is re-derived from its captured
 * raw dolt output, so a credential failure reports 'auth' (never 'diverged') --
 * apra-fleet-spp.
 *
 * @param {Error} err
 * @returns {string}
 */
export function classifySyncError(err) {
    if (err instanceof DoltDivergedError) return 'diverged';
    if (err instanceof DoltUnrelatedHistoryError) return 'unrelated-history';
    // Its raw text is a timeout, which would re-derive as 'transient'; the
    // total time limit is not transient (the same transfer hits it again).
    if (err instanceof DoltSyncTimeLimitError) return 'time-limit';
    const raw = err && err.doltOutput ? err.doltOutput : (err && err.message) || '';
    const kind = classifyDoltFailure(raw);
    return kind === 'unknown' && !(err instanceof DoltSyncError) ? 'error' : kind;
}

// ---------------------------------------------------------------------------
// Backend-neutral degraded.kind taxonomy (docs/adr-taskdb-backend-neutral-
// interface.md Decision 2, apra-fleet-417.5)
// ---------------------------------------------------------------------------
//
// The ADR's TaskDBModule contract carries failure classification in a
// backend-neutral vocabulary: 'transient', 'auth', 'conflict-resolvable',
// 'conflict-unresolvable', 'store-unreachable', 'no-store',
// 'coordination-unavailable', 'unknown'. The adapter-level `kind` this module
// already produces (classifyDoltFailure / classifySyncError) stays exactly as
// it is -- runner.js and the fault-tolerance/health-gate test suites branch on
// its Dolt-flavored values ('diverged', 'no-remote', 'remote-unreachable',
// ...) today, and `degraded` is a hard boolean those same suites assert with
// `assert.equal(outcome.degraded, true/false)`. Neither can change shape
// without breaking passing tests, so the neutral taxonomy is exposed as a
// SIBLING field, `degradedKind`, set only when `degraded: true`, rather than
// nesting it under `degraded` the way the ADR's prose literally shows.
//
// This mapping is the adapter's declaration of "which neutral kind is this
// Dolt-specific failure an instance of" -- the direct analogue of 647.1's
// classifyFailure() kind set. A diverged outcome only ever reaches the
// degraded path after the one bounded reconcile has already failed (see
// doltPushAfter), so it always maps to 'conflict-unresolvable' here, never
// 'conflict-resolvable' (that state exists only transiently, mid-reconcile,
// and is never itself reported as a degraded terminal outcome).
export const NEUTRAL_KIND_MAP = Object.freeze({
    diverged: 'conflict-unresolvable',
    auth: 'auth',
    transient: 'transient',
    'no-remote': 'no-store',
    'empty-remote': 'no-store',
    'remote-unreachable': 'store-unreachable',
    // No common ancestor with the remote: not a mergeable conflict (settle
    // cannot run), so never 'conflict-*'. The clone must be re-bootstrapped (or
    // its local work republished); the store itself is reachable.
    'unrelated-history': 'unknown',
    // A missing bd/dolt binary on the member (GitHub #616). The ADR taxonomy
    // has no environment-fault kind, and 'store-unreachable' would misreport a
    // reachable store, so it maps to 'unknown' -- explicitly, not by fallback.
    'missing-tool': 'unknown',
    // A sync that ran out of its total time limit: the store is reachable but
    // too large/slow to transfer; no neutral kind fits, so 'unknown' explicitly.
    'time-limit': 'unknown',
    unknown: 'unknown',
    error: 'unknown',
});

/**
 * Map an adapter-flavored outcome `kind` (classifySyncError's return value) to
 * the ADR's backend-neutral failure taxonomy. Unrecognized kinds map to
 * 'unknown' rather than throwing, since this runs on the degraded (already
 * failure) path and must never itself raise.
 *
 * @param {string} kind
 * @returns {'transient'|'auth'|'conflict-resolvable'|'conflict-unresolvable'|'store-unreachable'|'no-store'|'coordination-unavailable'|'unknown'}
 */
export function toNeutralDegradedKind(kind) {
    return NEUTRAL_KIND_MAP[kind] || 'unknown';
}

/**
 * TaskDBModule capabilities descriptor (ADR Decision 2/3) for the Dolt/beads
 * adapter: declares which neutral degraded.kind values this backend can ever
 * produce, plus the booleans callers use instead of assuming Dolt semantics.
 *
 * `supportsRepair: true` reflects that `repair()` below runs the real
 * deterministic settle (settleDoltConflicts, dolt-settle.mjs) rather than
 * being a named seam only -- see the CONFLICT-RECOVERY DISPOSITION note in
 * this file's header.
 *
 * @returns {{ wholeStatePublish: boolean, supportsRepair: boolean, supportsCoordinationLock: boolean, kinds: string[] }}
 */
export function capabilities() {
    return {
        wholeStatePublish: true,
        supportsRepair: true,
        supportsCoordinationLock: true,
        kinds: ['transient', 'auth', 'conflict-resolvable', 'conflict-unresolvable', 'store-unreachable', 'no-store', 'unknown'],
    };
}

/**
 * Normalize a primitive's successful return value into the structured outcome.
 *
 * @param {object} result
 * @param {string} member
 * @param {'pull'|'push'} operation
 * @returns {object}
 */
function successOutcome(result, member, operation) {
    const res = result && typeof result === 'object' ? result : {};
    const kind = res.skipped && res.reason ? res.reason : 'synced';
    return {
        ...res,
        ok: true,
        kind,
        degraded: false,
        detail: res.skipped
            ? `[Dolt] D-${operation} for member '${member}' was a benign no-op (${kind}).`
            : `[Dolt] D-${operation} for member '${member}' completed.`,
        member,
        operation,
    };
}

/**
 * Run one primitive bracket under the degraded-by-default policy.
 *
 * With `fatal: true` the primitive's typed error propagates untouched -- that
 * is how the explicitly-fatal call sites (the pre-flight beads-health gate,
 * the pre-dispatch D-pull, the post-dispatch sync bracket) keep their existing
 * DoltDivergedError / DoltSyncError behavior and their terminal-reason
 * plumbing. Hard abort is now the explicit last resort, not the default.
 *
 * @param {Function} run - () => Promise<object>, the throwing primitive
 * @param {{ member: string, operation: 'pull'|'push', fatal?: boolean, log?: Function, onDegraded?: Function }} ctx
 * @returns {Promise<object>} structured outcome
 */
async function runDegradable(run, ctx) {
    const { member, operation, fatal = false, log = () => {}, onDegraded } = ctx;
    let result;
    try {
        result = await run();
    } catch (err) {
        if (fatal) throw err;
        const kind = classifySyncError(err);
        const outcome = {
            ok: false,
            kind,
            degraded: true,
            // Backend-neutral classification (ADR Decision 2, apra-fleet-417.5)
            // alongside the adapter-flavored `kind` above -- see the
            // NEUTRAL_KIND_MAP comment for why this is a sibling field rather
            // than nested under `degraded`.
            degradedKind: toNeutralDegradedKind(kind),
            detail: (err && err.message) || String(err),
            member,
            operation,
            error: err,
        };
        log(
            `[Dolt] DEGRADED (non-fatal): D-${operation} for member '${member}' did not land (${kind}). ` +
            `The sprint CONTINUES -- this member's beads mutations are safe in its local clone and the next ` +
            `D-${operation} bracket for '${member}' is the queued retry. Cause: ${outcome.detail}`,
        );
        // `errorKind` keeps the typed error's own finer kind (e.g. a
        // DoltPushRaceError's 'remote-race', which classifies 'diverged').
        const errorKind = (err && (err.kind || (err.details && err.details.kind))) || kind;
        const record = recordDegradedSync({ member, operation, kind, errorKind, detail: outcome.detail });
        if (typeof onDegraded === 'function') {
            try {
                await onDegraded({ ...outcome, record });
            } catch (hookErr) {
                log(`[Dolt] degraded-sync onDegraded hook failed for member '${member}' (non-fatal): ${(hookErr && hookErr.message) || hookErr}`);
            }
        }
        return outcome;
    }
    const outcome = successOutcome(result, member, operation);
    // The next successful bracket IS the queued retry: retire this member's
    // outstanding degraded records once one lands.
    if (operation === 'push' && outcome.ok) {
        const retired = clearDegradedSyncRecords(member);
        if (retired > 0) {
            log(`[Dolt] D-push for member '${member}' succeeded; retired ${retired} previously degraded sync record(s) for this member.`);
        }
    }
    return outcome;
}

// ---------------------------------------------------------------------------
// Public API -- the only supported entry points (see the module header)
// ---------------------------------------------------------------------------

/**
 * BEFORE bracket. Freshen `member`'s beads clone so whatever happens next --
 * a dispatch, or an orchestrator-side read of cross-member beads state --
 * sees the shared remote's current truth rather than a stale local copy.
 *
 * `opts.readinessGate: true` (apra-fleet-417.5 rename of `healthGate`, ADR
 * Decision 2) selects the pre-flight variant used once per run before any
 * mutating git/PR command: identical probe, but a divergence is re-thrown
 * with the composed, actionable "beads DB diverged" line (workspace path +
 * conflicting tables + remediation) that the dashboard persists.
 *
 * Returns a STRUCTURED OUTCOME ({ ok, kind, degraded, degradedKind, detail,
 * ... }) and, by default, does NOT throw: a sync failure the module cannot
 * resolve is surfaced as `degraded: true` (with `degradedKind` carrying the
 * ADR's backend-neutral taxonomy) so the sprint loop continues
 * (apra-fleet-417.3). Pass `fatal: true` to restore the throwing behavior at a
 * call site that genuinely must abort the run -- `readinessGate: true`
 * implies `fatal: true`, since that gate exists precisely to stop a run
 * before it mutates anything.
 *
 * `opts.skipRefresh` (apra-fleet-417.5 rename of `skipPull`, ADR Decision 2)
 * is threaded through to doltPullBefore()'s `skipPull` -- see that function's
 * doc comment for what it suppresses. The legacy spellings `healthGate` and
 * `skipPull` are REJECTED (thrown) rather than silently ignored: silently
 * dropping either into the `...rest` passthrough would leave a stale call
 * site with `fatal` quietly defaulting to `false`, turning a hard pre-flight
 * abort into a silent degrade.
 *
 * All other opts are passed through unchanged to doltPullBefore():
 * `command` (required), `log`, `maxTransientRetries`, `onAuthFailure`,
 * `checkSyncRemoteConfigured`, `sleep`, `backoffBaseMs`, `timeoutS` (defaults
 * to DOLT_STEP_TIMEOUT_S -- override only for a call site with a known-
 * different Dolt DB size/latency profile), `maxTotalS` (total time limit of
 * one sync attempt, defaults to DOLT_SYNC_MAX_TOTAL_S).
 *
 * @param {string} member
 * @param {{ command: Function, readinessGate?: boolean, fatal?: boolean, onDegraded?: Function, log?: Function, maxTransientRetries?: number, checkSyncRemoteConfigured?: Function, skipRefresh?: boolean, onAuthFailure?: Function, sleep?: Function, backoffBaseMs?: number }} opts
 * @returns {Promise<object>} structured outcome
 * @throws {DoltDivergedError|DoltSyncError} only when `fatal`/`readinessGate` is set
 */
export async function syncBefore(member, opts = {}) {
    const { readinessGate = false, skipRefresh, fatal, onDegraded, healthGate, skipPull, ...rest } = opts;
    // Both renames (healthGate -> readinessGate, skipPull -> skipRefresh) came
    // from apra-fleet-417.5 (ADR Decision 2). The tracker id lives here, in a
    // comment, because the thrown messages below are runtime strings.
    if (healthGate !== undefined) {
        throw new Error(
            "DoltSync.syncBefore: opts.healthGate is retired -- pass opts.readinessGate instead " +
            "(docs/adr-taskdb-backend-neutral-interface.md Decision 2).",
        );
    }
    if (skipPull !== undefined) {
        throw new Error(
            "DoltSync.syncBefore: opts.skipPull is retired -- pass opts.skipRefresh instead " +
            "(docs/adr-taskdb-backend-neutral-interface.md Decision 2).",
        );
    }
    const adapterOpts = { ...rest, skipPull: skipRefresh };
    const run = readinessGate
        ? () => preflightBeadsHealthGate(member, adapterOpts)
        : () => doltPullBefore(member, adapterOpts);
    return runDegradable(run, {
        member,
        operation: 'pull',
        fatal: fatal === undefined ? readinessGate : fatal,
        log: rest.log,
        onDegraded,
    });
}

/**
 * AFTER bracket. Publish `member`'s committed beads mutations to the shared
 * remote, serialized behind the global push mutex, with the single bounded
 * first-successful-pusher-wins reconcile (one D-pull, one re-push).
 *
 * `pushBeads: false` makes it an explicit no-op, so a read-only bracket can
 * call the same entry point unconditionally instead of branching at the call
 * site. All opts are passed through unchanged to doltPushAfter().
 *
 * Returns a STRUCTURED OUTCOME ({ ok, kind, degraded, detail, pushed,
 * reconciled, ... }) and, by default, does NOT throw. A push that is still
 * unresolved after the bounded transient retries, the one-shot auth self-heal
 * and the single reconcile is reported as `degraded: true` and the sprint
 * CONTINUES: the member's beads mutations are already committed in its local
 * clone, and the next syncAfter() for that member is the queued retry. Pass
 * `fatal: true` at a call site that must still hard-abort (the post-dispatch
 * sync bracket does, so an unreachable close can never be advertised).
 *
 * This is the seam settle is wired behind: an `opts.settle` callback is passed
 * straight through to doltPushAfter(), whose divergence terminal invokes it --
 * see the CONFLICT-RECOVERY DISPOSITION note in the module header.
 *
 * `opts.mutatedItemIds` (ADR Decision 2/3, apra-fleet-417.5) is accepted per
 * the TaskDBModule contract but INTENTIONALLY NOT CONSUMED by this adapter:
 * the Dolt/beads backend publishes whole state (`capabilities().
 * wholeStatePublish === true`), so a later successful push always implicitly
 * carries any earlier one and a per-item publish ledger keyed on these ids
 * buys nothing here. A future non-whole-state backend (e.g. the ADR's Jira
 * walk-through) is the one that must thread `mutatedItemIds` into a real
 * per-item retry ledger -- this parameter exists on the interface today so
 * that backend does not need a signature change to land.
 *
 * @param {string} member
 * @param {{ command: Function, pushBeads?: boolean, fatal?: boolean, onDegraded?: Function, log?: Function, maxTransientRetries?: number, mutex?: { acquire: Function, release: Function }, sprintId?: string, checkSyncRemoteConfigured?: Function, onAuthFailure?: Function, sleep?: Function, backoffBaseMs?: number, mutatedItemIds?: string[] }} opts
 * @returns {Promise<object>} structured outcome
 * @throws {DoltDivergedError|DoltSyncError} only when `fatal: true` is set
 */
export async function syncAfter(member, opts = {}) {
    const { fatal = false, onDegraded, mutatedItemIds, ...rest } = opts;
    void mutatedItemIds; // see doc comment: accepted for interface parity, not consumed by this whole-state-publish adapter
    return runDegradable(() => doltPushAfter(member, rest), {
        member,
        operation: 'push',
        fatal,
        log: rest.log,
        onDegraded,
    });
}

/**
 * Read-only status probe: is `member`'s beads clone actually wired to a shared
 * remote? Issues NO `bd dolt` command (so it can never re-arm a deliberately
 * neutralized remote as a side effect) and never throws -- an inconclusive
 * read reports `syncRemoteConfigured: true`, matching the fail-closed stance
 * of the brackets themselves.
 *
 * @param {string} member
 * @param {{ command: Function, log?: Function, checkSyncRemoteConfigured?: Function }} opts
 * @returns {Promise<{ member: string, syncRemoteConfigured: boolean }>}
 */
export async function status(member, opts = {}) {
    const { command, log = () => {}, checkSyncRemoteConfigured } = opts;
    if (typeof command !== 'function') {
        throw new Error('DoltSync.status requires an injected command() in opts');
    }
    const checkFn = checkSyncRemoteConfigured || isMemberSyncRemoteConfigured;
    return { member, syncRemoteConfigured: await checkFn(member, { command, log }) };
}

// ---------------------------------------------------------------------------
// TaskDBModule contract completion (docs/adr-taskdb-backend-neutral-
// interface.md Decision 2, apra-fleet-417.5): refreshView / ensureReady /
// flush / repair, each delegating to the machinery above rather than
// introducing new dolt call sites -- this module remains the SINGLE permitted
// dolt command surface (see the module header).
// ---------------------------------------------------------------------------

/**
 * Make `member`'s local view current before the orchestrator reads task
 * state. Delegates to the same D-pull bracket syncBefore() uses, non-fatal by
 * default (a stale-but-present view is reported via `fresh: false`, not
 * thrown) -- ADR Decision 2: "Never throws; fresh:false means reads are
 * possibly stale, so callers treat verification as INCONCLUSIVE rather than
 * failed."
 *
 * `opts.purpose` is accepted for interface parity (a future backend may use
 * it to decide whether a cache invalidation is warranted) but this adapter's
 * refresh is unconditional, so it is not otherwise consulted.
 *
 * @param {string} member
 * @param {{ command: Function, purpose?: string, fatal?: boolean, log?: Function, [key: string]: any }} opts
 * @returns {Promise<{ fresh: boolean, degraded?: object }>}
 */
export async function refreshView(member, opts = {}) {
    const { purpose, fatal = false, ...rest } = opts;
    void purpose; // interface parity only -- see doc comment
    const outcome = await syncBefore(member, { ...rest, fatal });
    return outcome.degraded ? { fresh: false, degraded: outcome } : { fresh: outcome.ok };
}

/**
 * Sprint-start gate: bring `member`'s local view of the task store into a
 * usable state before any work is dispatched. The one method permitted to
 * refuse to start -- delegates to syncBefore's `readinessGate` (pre-flight
 * beads-health) variant, which is fatal by default, so a genuinely unusable
 * store still aborts the run rather than reporting `ready: false` and
 * continuing.
 *
 * @param {string} member
 * @param {{ command: Function, fatal?: boolean, log?: Function, [key: string]: any }} opts
 * @returns {Promise<{ ready: boolean, degraded?: object }>}
 */
export async function ensureReady(member, opts = {}) {
    const outcome = await syncBefore(member, { ...opts, readinessGate: true });
    return outcome.degraded ? { ready: false, degraded: outcome } : { ready: outcome.ok };
}

/**
 * End-of-run: report the degradation ledger a terminal summary is built from.
 *
 * This adapter does not attempt a fresh publish here -- the ADR's "attempt
 * publication for every view still marked unpublished" is already satisfied
 * incrementally by this adapter's own retry contract: the NEXT syncAfter()
 * bracket for a given member IS its queued retry (see the module-level
 * "Structured outcomes" section above), and getDegradedSyncRecords() already
 * retires a member's records the moment one of those retries lands. flush()
 * is therefore a read of that ledger, not a second retry mechanism.
 *
 * @param {{ member?: string }} [filter]
 * @returns {{ published: boolean, degradations: object[] }}
 */
export function flush(filter = {}) {
    const degradations = getDegradedSyncRecords({ ...filter, pendingOnly: true });
    return { published: degradations.length === 0, degradations };
}

/**
 * Explicit remediation entry point (ADR Decision 2): "recovery ladder plus
 * credential re-provisioning. Called by operators/tools and by ensureReady();
 * never inline from a per-operation sync path."
 *
 * WIRED: runs the real deterministic settle (settleDoltConflicts,
 * dolt-settle.mjs) against a wedged beads clone and reports whether it was
 * repaired. This is the operator/tool entry point onto the SAME function both
 * divergence terminals invoke -- one implementation, three callers -- so a
 * manual repair and an automatic one behave identically. `command` is
 * required (settle issues every `bd dolt`/`dolt` command through it);
 * `platform`/`arch` are optional and probed from the member when absent.
 * `opts.settle` may be supplied to override the callback (tests do this).
 *
 * `opts.shell` threads the member's REGISTERED shell into dolt-settle
 * (apra-fleet-7dir.16/.24) the same way every other buildSettleCallback call
 * site does -- omitted (defaulting to '', the PowerShell dialect on
 * Windows) is the pre-shell-aware behavior, not a regression, for any
 * caller that has not resolved it.
 *
 * UNRELATED HISTORY: with `opts.flattenRecovery` (the member's SE command
 * primitives or a resolver, as preflightBeadsHealthGate takes it) repair()
 * first restores a backup an interrupted recovery left behind, and when
 * `opts.kind === 'unrelated-history'` (or `opts.cause` is a
 * DoltUnrelatedHistoryError) it runs the flattened-remote recovery instead of
 * settle (settle needs a common ancestor) -- the same routine the sprint
 * launch uses. Resolves `{ repaired: true, result: { recovered, backup } }`,
 * or `{ repaired: false, escalation: 'flatten-recovery-refused' |
 * 'flatten-recovery-failed', result: { error } }`.
 *
 * @param {string} member
 * @param {{ command?: Function, log?: Function, platform?: string, arch?: string, shell?: string, settle?: Function, flattenRecovery?: object|Function, kind?: string, cause?: Error, [key: string]: any }} [opts]
 * @returns {Promise<{ repaired: boolean, escalation?: string, result?: object }>}
 */
export async function repair(member, opts = {}) {
    const { command, log = () => {}, platform, arch, shell = '', flattenRecovery, kind, cause } = opts;
    if (typeof command !== 'function') {
        return { repaired: false, escalation: 'not-configured: repair() requires an injected command() to run settle' };
    }
    // An operator/tool remediation can rewire this clone's remote and always
    // moves it off whatever tip we last observed, so drop both memos up front
    // (a repair must never be decided against, or leave behind, cached state).
    forgetMemberSyncState(member);
    const unrelated = kind === 'unrelated-history' || cause instanceof DoltUnrelatedHistoryError;
    if (flattenRecovery || unrelated) {
        const recoveryShell = flattenRecovery ? await resolveRecoveryShell(member, flattenRecovery) : null;
        if (!recoveryShell && unrelated) {
            return { repaired: false, escalation: 'not-configured: an unrelated-history repair needs opts.flattenRecovery (the member command primitives)' };
        }
        try {
            if (recoveryShell) await restoreLeftoverFlattenBackup({ command, member, shell: recoveryShell, log });
            if (unrelated) {
                const res = await recoverUnrelatedHistory(member, { command, log, shell: recoveryShell, cause });
                return { repaired: true, result: res };
            }
        } catch (err) {
            const refused = err && err.code === BEADS_FLATTEN_RECOVERY_REFUSED_CODE;
            log(`[Dolt] repair() could not recover member '${member}' from its flattened beads remote: ${(err && err.message) || err}`);
            return { repaired: false, escalation: refused ? 'flatten-recovery-refused' : 'flatten-recovery-failed', result: { error: (err && err.message) || String(err), details: err && err.details } };
        }
    }
    const settle = typeof opts.settle === 'function'
        ? opts.settle
        : buildSettleCallback(member, { command, log, platform, arch, shell });
    let result = null;
    try {
        result = await settle({ operation: 'repair' });
    } catch (err) {
        log(`[Dolt] repair() failed operationally for member '${member}' (an infra failure, NOT an unresolvable conflict): ${(err && err.message) || err}`);
        return { repaired: false, escalation: 'settle-operational-failure', result: { error: (err && err.message) || String(err) } };
    }
    if (result && result.ok) {
        log(`[Dolt] repair() settled member '${member}' (tables: ${(result.resolvedTables || []).join(', ') || 'none'}).`);
        return { repaired: true, result };
    }
    log(`[Dolt] repair() did NOT settle member '${member}'.`);
    return { repaired: false, escalation: 'unrecovered', result };
}

export const DoltSync = {
    syncBefore,
    syncAfter,
    status,
    refreshView,
    ensureReady,
    flush,
    repair,
    capabilities,
    getDegradedSyncRecords,
    clearDegradedSyncRecords,
    // sync.remote memo (apra-fleet-akuv) -- noteMemberCommand() is the seam the
    // runner's central command() wrapper calls on every member-bound command;
    // noteMemberDispatchCompleted() is the soft seam its central agent()
    // wrapper calls once per settled dispatch (agent-side bd commands never
    // pass through command(), so this is how a member gets marked for the
    // lazy sync.remote re-check before any fingerprint skip).
    noteMemberCommand,
    noteMemberDispatchCompleted,
    invalidateSyncRemoteCache,
    // Remote-tip fingerprint state, exposed for tests and operator tooling.
    getLastSyncedTip,
    setLastSyncedTip,
    clearLastSyncedTip,
};

export default DoltSync;
