// =============================================================================
// fleet-sprint supervisor -- combined member + issue-scope reservation ledger
// (apra-fleet-eft.5.1, Plan Part 2.2)
// =============================================================================
//
// ONE combined, supervisor-owned ledger of every live sprint's reservations:
//
//   reservations: {
//     [sprintId]: { members, issueRoots, childPid, reservedAt, branch, base, goal }
//   }
//
// apra-fleet-3i3.2: branch/base/goal are OPTIONAL launch metadata (persisted
// at claim() time, defaulting to null when omitted or absent from a
// pre-existing on-disk entry written before these fields existed) -- enough,
// together with the two reservation axes already stored, for a future
// Restart control to reconstruct the original POST /api/sprints request
// without operator re-entry. This module still does not know or care what a
// Restart DOES with them; it only stores and returns them like every other
// reservation field.
//
// The two reservation axes -- the member set and the issue-scope root ids -- are
// claimed and released in EXACT LOCKSTEP:
//
//   * the SAME launch event claims members AND issueRoots,
//   * the SAME terminal event releases BOTH,
//   * in ONE atomic disk write, with ONE restart-reconciliation path.
//
// There is deliberately no separate "member ledger" and "issue ledger": a torn
// state where a sprint holds one axis but not the other is unrepresentable here.
//
// This module is pure storage + lockstep transactionality. Overlap DETECTION
// (member union all-or-nothing on POST /api/sprints, and live-expanded issue
// subtree recomputation) is layered on top by eft.5.2 / eft.5.3, which read this
// ledger via list()/get(). Restart PID-probe reconciliation (eft.5.4 / eft.4.5)
// likewise drives release() from the reloaded on-disk state.
//
// Atomicity guarantees (acceptance criteria):
//   * claim() writes BOTH axes or NEITHER -- the in-memory reservation is
//     committed only after the disk write succeeds, so an injected mid-write
//     failure leaves the sprint entirely unreserved (not half-claimed).
//   * The on-disk file is replaced atomically (temp file + rename), so a
//     concurrent reader can never observe a torn/partial JSON document.
//   * The ledger reloads EXACTLY from disk across a process restart.
//
// Intra-sprint memberLocks in fleet-sprint/runner.js is a DIFFERENT, orthogonal
// mechanism (role-level, within one sprint) and is intentionally left untouched.
// =============================================================================

import fsp from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';

import { renameWithRetry } from './rename-with-retry.mjs';

/** On-disk schema version for the persisted ledger document. */
export const LEDGER_VERSION = 1;

/** Default file name for the persisted ledger inside the service data dir. */
export const LEDGER_FILENAME = 'reservations.json';

/**
 * The persisted-shape schema other eft.5 tasks build on. This is the contract
 * for what claim()/release() write and what a restarted supervisor re-adopts.
 *
 * @typedef {object} Reservation
 * @property {string[]} members      Full member set reserved (union of members +
 *                                   every roleMap value incl. the backlog role).
 * @property {string[]} issueRoots   Root issue id(s) the sprint launched with;
 *                                   the identity key for the issue-scope axis.
 * @property {number|null} childPid  Detached child PID (for restart PID-probe
 *                                   reconciliation); null until known.
 * @property {string} reservedAt     ISO-8601 timestamp of the claim.
 * @property {string|null} branch    apra-fleet-3i3.2: the launch's `--branch`
 *                                   argv value, persisted so a Restart can
 *                                   reconstruct the original POST /api/sprints
 *                                   request without operator re-entry. Also
 *                                   (apra-fleet-k7b.2) the watchdog's
 *                                   hasTerminalState() fallback lookup key for
 *                                   a reservation claimed BEFORE k7b.1 shipped,
 *                                   whose terminal state (if any) was persisted
 *                                   under the pre-fix branch-keyed old_runs/
 *                                   filename, not this reservation's sprintId.
 *                                   Null for pre-existing on-disk entries
 *                                   written before this field existed.
 * @property {string|null} base      apra-fleet-3i3.2: the launch's `--base`
 *                                   argv value. Same null-for-legacy-entries
 *                                   contract as branch above.
 * @property {string|null} goal      apra-fleet-3i3.2: the launch's `--goal`
 *                                   argv value (undefined/omitted at launch
 *                                   normalizes to null, same as a legacy entry
 *                                   that predates this field).
 * @property {number|null} exitCode  apra-fleet-k7b.3: the detached child's own
 *                                   process 'exit' code, recorded by
 *                                   recordExit() the moment the SAME-instance
 *                                   spawner observes it exit; null until then
 *                                   (or forever, for an entry re-adopted after
 *                                   a restart with no in-memory exit listener).
 * @property {string|null} signal    apra-fleet-k7b.3: the signal that killed
 *                                   the child (e.g. 'SIGKILL'), or null if it
 *                                   exited normally / is unknown.
 * @property {string|null} exitedAt  apra-fleet-k7b.3: ISO-8601 timestamp of
 *                                   the recorded exit, or null until known.
 * @property {string|null} logPath   apra-fleet-ou7.1: path to this sprint's
 *                                   raw stdout/stderr log file (spawner.mjs's
 *                                   resolveSprintLogPath()), recorded at the
 *                                   SAME claim() call that sets childPid;
 *                                   null only for a reservation claimed
 *                                   before this field existed.
 *
 * @typedef {object} LedgerDocument
 * @property {number} version                              Equals LEDGER_VERSION.
 * @property {Record<string, Reservation>} reservations    Keyed by sprintId.
 * @property {string|null} [scopeFreshness.lastSyncedAt]   ISO-8601 timestamp of
 *                                                         the last successful bd sync,
 *                                                         or null if never synced.
 */
/** An audit actor: `{ sub, name }` (docs/supervisor-auth.md). */
const ACTOR_SCHEMA = Object.freeze({
    type: 'object',
    required: ['sub'],
    additionalProperties: false,
    properties: { sub: { type: 'string' }, name: { type: ['string', 'null'] } },
});

/** What the operator does about a ledger file that cannot be read. */
const LEDGER_REPAIR_HINT = 'The file is left untouched. Repair it, or, only if no sprint is running, move it away; then restart the supervisor.';

export const LEDGER_SCHEMA = Object.freeze({
    $id: 'apra-fleet-se/supervisor-reservation-ledger@1',
    type: 'object',
    required: ['version', 'reservations'],
    additionalProperties: false,
    properties: {
        version: { const: LEDGER_VERSION },
        reservations: {
            type: 'object',
            additionalProperties: {
                type: 'object',
                required: ['members', 'issueRoots', 'childPid', 'reservedAt'],
                additionalProperties: false,
                properties: {
                    members: { type: 'array', items: { type: 'string' } },
                    issueRoots: { type: 'array', items: { type: 'string' } },
                    childPid: { type: ['integer', 'null'] },
                    reservedAt: { type: 'string' },
                    // apra-fleet-3i3.2 / apra-fleet-k7b.2: optional launch
                    // metadata, persisted so a Restart can reconstruct the
                    // original POST /api/sprints request, and so the watchdog
                    // has a fallback branch-keyed lookup key. NOT in
                    // `required` -- a pre-existing on-disk entry written
                    // before this field existed must still load
                    // (normalizeReservation() below defaults each to null).
                    branch: { type: ['string', 'null'] },
                    base: { type: ['string', 'null'] },
                    goal: { type: ['string', 'null'] },
                    // Launch tier policy (preset name + raw overrides); optional, null for legacy entries.
                    tierPolicy: { type: ['string', 'null'] },
                    tierOverrides: { type: ['object', 'null'] },
                    // apra-fleet-k7b.3: optional (not in `required`) so a
                    // ledger file persisted before this field existed still
                    // loads -- normalizeReservation() below defaults every
                    // one of these to null when absent.
                    exitCode: { type: ['integer', 'null'] },
                    signal: { type: ['string', 'null'] },
                    exitedAt: { type: ['string', 'null'] },
                    // apra-fleet-ou7.1: same optional/null-defaulted convention.
                    logPath: { type: ['string', 'null'] },
                    // docs/supervisor-auth.md audit: who launched / asked to
                    // stop this sprint. Optional and absent (not null) on
                    // entries that predate the fields.
                    launchedBy: ACTOR_SCHEMA,
                    stoppedBy: ACTOR_SCHEMA,
                    // The launch's maxCycles (GET /api/sprints maxCycles).
                    // Present only when the launch set it.
                    maxCycles: { type: 'integer', minimum: 1 },
                    // The launch's dispatchTimeoutS (GET /api/sprints
                    // dispatchTimeoutS). Present only when the launch set it.
                    dispatchTimeoutS: { type: 'integer', minimum: 60 },
                    // The launch's human-readable sprint name (POST
                    // /api/sprints `name`, or the supervisor's default).
                    // Present only when recorded: entries that predate it load
                    // unchanged and read as "no name".
                    name: { type: 'string' },
                    // The child was told that the supervisor reports how it
                    // ends (--supervised), and the notification setting for
                    // that (sprint-notices.mjs). Present only when recorded.
                    supervised: { type: 'boolean' },
                    decisionNotify: { type: 'object' },
                },
            },
        },
        scopeFreshness: {
            type: 'object',
            additionalProperties: false,
            properties: {
                lastSyncedAt: { type: ['string', 'null'] },
            },
        },
    },
});

/** An empty, well-formed ledger document. */
export function emptyLedgerDocument() {
    return { version: LEDGER_VERSION, reservations: {}, scopeFreshness: { lastSyncedAt: null } };
}

/**
 * The default service data directory. Overridable via the FLEET_SE_DATA_DIR env
 * var, otherwise `~/.apra-fleet-se`.
 * @returns {string}
 */
export function defaultDataDir() {
    return process.env.FLEET_SE_DATA_DIR
        ? path.resolve(process.env.FLEET_SE_DATA_DIR)
        : path.join(os.homedir(), '.apra-fleet-se');
}

/** Normalize a claim's axes into a frozen, deduped, sorted-copy reservation. */
function normalizeReservation(input, now) {
    const toStringArray = (v, label) => {
        if (v == null) return [];
        if (!Array.isArray(v)) throw new TypeError(`${label} must be an array of strings`);
        const out = [];
        const seen = new Set();
        for (const item of v) {
            if (typeof item !== 'string' || item.length === 0) {
                throw new TypeError(`${label} must contain only non-empty strings`);
            }
            if (!seen.has(item)) { seen.add(item); out.push(item); }
        }
        return out;
    };

    const members = toStringArray(input.members, 'members');
    const issueRoots = toStringArray(input.issueRoots, 'issueRoots');
    let childPid = input.childPid;
    if (childPid === undefined) childPid = null;
    if (childPid !== null && !Number.isInteger(childPid)) {
        throw new TypeError('childPid must be an integer or null');
    }
    const reservedAt = typeof input.reservedAt === 'string' ? input.reservedAt : now();

    // apra-fleet-3i3.2 / apra-fleet-k7b.2: optional launch metadata.
    // `undefined`/`null` both normalize to `null` -- this is what makes a
    // pre-existing on-disk entry (written before these fields existed, so
    // `input.branch` etc. are `undefined`) load without error, identically
    // to a fresh launch that simply omitted `goal`. `branch` doubles as the
    // watchdog's hasTerminalState() fallback lookup key for a reservation
    // claimed BEFORE k7b.1 shipped, whose terminal state (if any) was
    // persisted under the pre-fix branch-keyed old_runs/ filename, not under
    // this reservation's own sprintId.
    const toNullableString = (v, label) => {
        if (v === undefined || v === null) return null;
        if (typeof v !== 'string') throw new TypeError(`${label} must be a string or null`);
        return v;
    };
    const branch = toNullableString(input.branch, 'branch');
    const base = toNullableString(input.base, 'base');
    const goal = toNullableString(input.goal, 'goal');
    const tierPolicy = toNullableString(input.tierPolicy, 'tierPolicy');
    let tierOverrides = input.tierOverrides ?? null;
    if (tierOverrides !== null && (typeof tierOverrides !== 'object' || Array.isArray(tierOverrides))) {
        throw new TypeError('tierOverrides must be an object or null');
    }

    // apra-fleet-k7b.3: exitCode/signal/exitedAt default to null (unknown --
    // the child hasn't exited, or this reservation predates the field/was
    // re-adopted after a restart with no in-memory exit listener), exactly
    // like childPid's own null-until-known convention above.
    let exitCode = input.exitCode;
    if (exitCode === undefined) exitCode = null;
    if (exitCode !== null && !Number.isInteger(exitCode)) {
        throw new TypeError('exitCode must be an integer or null');
    }
    let signal = input.signal;
    if (signal === undefined) signal = null;
    if (signal !== null && typeof signal !== 'string') {
        throw new TypeError('signal must be a string or null');
    }
    let exitedAt = input.exitedAt;
    if (exitedAt === undefined) exitedAt = null;
    if (exitedAt !== null && typeof exitedAt !== 'string') {
        throw new TypeError('exitedAt must be a string or null');
    }

    // apra-fleet-ou7.1: logPath defaults to null (unknown -- a reservation
    // predating this field), same convention as above.
    let logPath = input.logPath;
    if (logPath === undefined) logPath = null;
    if (logPath !== null && typeof logPath !== 'string') {
        throw new TypeError('logPath must be a string or null');
    }

    // The beads identity the supervisor resolved when it launched this sprint
    // (src/supervisor/beads-identity.mjs's toBeadsSummary() shape: dir,
    // prefix, syncRemote, repoRemote -- all strings). null for a reservation
    // predating this field, same convention as above.
    const beads = normalizeBeadsSummary(input.beads);

    // docs/supervisor-auth.md audit fields: only present when recorded, so an
    // entry (and every reader's view of it) without them is unchanged.
    const launchedBy = normalizeActor(input.launchedBy, 'launchedBy');
    const stoppedBy = normalizeActor(input.stoppedBy, 'stoppedBy');

    // The launch's maxCycles: present only when the launch set it, so an
    // entry without it (and every reader's view of it) is unchanged.
    let maxCycles = input.maxCycles ?? null;
    if (maxCycles !== null && !(Number.isInteger(maxCycles) && maxCycles >= 1)) {
        throw new TypeError('maxCycles must be a positive integer or null');
    }
    // The launch's dispatchTimeoutS: same present-only-when-set convention.
    const dispatchTimeoutS = input.dispatchTimeoutS ?? null;
    if (dispatchTimeoutS !== null && !(Number.isInteger(dispatchTimeoutS) && dispatchTimeoutS >= 60)) {
        throw new TypeError('dispatchTimeoutS must be an integer >= 60 or null');
    }

    // The human-readable sprint name: present only when recorded, so an entry
    // without it (and every reader's view of it) is unchanged.
    let name = input.name ?? null;
    if (name !== null && typeof name !== 'string') throw new TypeError('name must be a string or null');
    if (name === '') name = null;

    return {
        members, issueRoots, childPid, reservedAt, branch, base, goal, tierPolicy, tierOverrides, exitCode, signal, exitedAt, logPath, beads,
        ...(launchedBy ? { launchedBy } : {}),
        ...(stoppedBy ? { stoppedBy } : {}),
        ...(maxCycles !== null ? { maxCycles } : {}),
        ...(dispatchTimeoutS !== null ? { dispatchTimeoutS } : {}),
        ...(name !== null ? { name } : {}),
        ...noticeFields(input),
    };
}

/**
 * The supervised mark and the notification setting, each only when usable: a
 * bad value costs a message, never the reservation.
 */
function noticeFields(r) {
    const notify = r.decisionNotify;
    return {
        ...(r.supervised === true ? { supervised: true } : {}),
        ...(notify && typeof notify === 'object' && !Array.isArray(notify) ? { decisionNotify: structuredClone(notify) } : {}),
    };
}

/**
 * An audit actor `{ sub, name }`, or null when absent.
 * @param {unknown} v
 * @param {string} label
 * @returns {{ sub: string, name: string|null }|null}
 */
export function normalizeActor(v, label = 'actor') {
    if (v === undefined || v === null) return null;
    if (typeof v !== 'object' || Array.isArray(v) || typeof v.sub !== 'string' || v.sub.length === 0) {
        throw new TypeError(`${label} must be an object with a non-empty string sub`);
    }
    if (v.name !== undefined && v.name !== null && typeof v.name !== 'string') throw new TypeError(`${label}.name must be a string or null`);
    return { sub: v.sub, name: v.name ?? null };
}

/** @param {unknown} v @returns {{ dir: string, prefix: string, syncRemote: string, repoRemote: string }|null} */
function normalizeBeadsSummary(v) {
    if (v === undefined || v === null) return null;
    if (typeof v !== 'object' || Array.isArray(v)) throw new TypeError('beads must be an object or null');
    const out = {};
    for (const k of ['dir', 'prefix', 'syncRemote', 'repoRemote']) {
        const f = v[k];
        if (f !== undefined && f !== null && typeof f !== 'string') throw new TypeError(`beads.${k} must be a string`);
        out[k] = f ?? '';
    }
    return out;
}

/** Deep-clone a reservation so callers can never mutate ledger-internal state. */
function cloneReservation(r) {
    return {
        members: [...r.members],
        issueRoots: [...r.issueRoots],
        childPid: r.childPid,
        reservedAt: r.reservedAt,
        branch: r.branch ?? null,
        base: r.base ?? null,
        goal: r.goal ?? null,
        tierPolicy: r.tierPolicy ?? null,
        tierOverrides: r.tierOverrides ? { ...r.tierOverrides } : null,
        exitCode: r.exitCode ?? null,
        signal: r.signal ?? null,
        logPath: r.logPath ?? null,
        exitedAt: r.exitedAt ?? null,
        beads: r.beads ? { ...r.beads } : null,
        ...(r.launchedBy ? { launchedBy: { ...r.launchedBy } } : {}),
        ...(r.stoppedBy ? { stoppedBy: { ...r.stoppedBy } } : {}),
        ...(r.maxCycles != null ? { maxCycles: r.maxCycles } : {}),
        ...(r.dispatchTimeoutS != null ? { dispatchTimeoutS: r.dispatchTimeoutS } : {}),
        ...(typeof r.name === 'string' && r.name ? { name: r.name } : {}),
        ...noticeFields(r),
    };
}

/**
 * Create the combined reservation ledger. Collaborators are injected so tests
 * can drive an in-memory temp dir and simulate a mid-write failure.
 *
 * @param {{
 *   dataDir?: string,
 *   filePath?: string,
 *   now?: () => string,
 *   fs?: {
 *     mkdir: typeof import('node:fs/promises').mkdir,
 *     readFile: typeof import('node:fs/promises').readFile,
 *     writeFile: typeof import('node:fs/promises').writeFile,
 *     rename: typeof import('node:fs/promises').rename,
 *     rm?: typeof import('node:fs/promises').rm,
 *   },
 *   logger?: { log?: Function, error?: Function },
 *   reservationClient?: {
 *     reserve: (memberId: string, sprintId: string) => Promise<any>|any,
 *     release: (memberId: string, sprintId: string) => Promise<any>|any,
 *   },
 *   renameRetry?: {
 *     maxAttempts?: number,
 *     baseDelayMs?: number,
 *     sleep?: (ms: number) => Promise<void>,
 *   },
 *     apra-fleet-ed4.1: bounded EPERM/EBUSY retry options for the persist()
 *     rename step (see rename-with-retry.mjs) -- injectable so a test can
 *     drive a fake clock with no real sleeps. Defaults to
 *     renameWithRetry()'s own defaults (5 attempts, ~10ms escalating).
 * }} [deps]
 *
 * apra-fleet-eft.10.3: when a `reservationClient` is injected, the ledger
 * becomes a CLIENT of the fleet server's per-member reservation authority --
 * every claim reserves each member on the server, and every release releases
 * them. The server (member.reservedBy) is then what execute_prompt consults to
 * reject a cross-sprint dispatch, with this ledger driving it. Without a client
 * injected the ledger behaves exactly as before (pure local storage), so the
 * server ops are opt-in and cannot break the storage-level contract.
 */
export function createLedger(deps = {}) {
    const dataDir = deps.dataDir ?? defaultDataDir();
    const filePath = deps.filePath ?? path.join(dataDir, LEDGER_FILENAME);
    const tmpPath = `${filePath}.tmp`;
    const now = deps.now ?? (() => new Date().toISOString());
    const fs = deps.fs ?? fsp;
    const logger = deps.logger ?? console;
    const logError = (...a) => (logger.error ?? logger.log)?.(...a);
    const reservationClient = deps.reservationClient ?? null;
    const renameRetryOpts = deps.renameRetry ?? {};

    /**
     * Drive the server reservation op for every member in a reservation. Best
     * effort: a per-member failure is logged and does NOT roll back the local
     * ledger commit (the ledger stays the durable, restart-surviving record;
     * the server is a live overlay the watchdog reconciliation can re-drive).
     * @param {'reserve'|'release'} op
     * @param {string} sprintId
     * @param {string[]} members
     */
    async function driveServerReservation(op, sprintId, members) {
        if (!reservationClient || typeof reservationClient[op] !== 'function') return;
        for (const member of members) {
            try {
                await reservationClient[op](member, sprintId);
            } catch (err) {
                logError(`[ledger] server ${op} failed for member=${member} sprint=${sprintId}:`, err);
            }
        }
    }

    // Authoritative in-memory view. Committed to ONLY after a successful disk
    // write, so a failed persist can never leave a half-claimed reservation.
    /** @type {Map<string, Reservation>} */
    let reservations = new Map();
    let loaded = false;
    // Track the timestamp of the last successful bd sync for scope freshness.
    let lastSyncedAt = null;

    // Serialize every transaction (draft build + atomic write + commit) so
    // concurrent claim()/release() calls can never build a stale draft, nor
    // interleave their temp-file writes and renames.
    let txChain = Promise.resolve();

    function currentDocument(map = reservations) {
        const doc = emptyLedgerDocument();
        for (const [sprintId, r] of map) {
            doc.reservations[sprintId] = cloneReservation(r);
        }
        doc.scopeFreshness.lastSyncedAt = lastSyncedAt;
        return doc;
    }

    /**
     * Atomically replace the on-disk ledger with `doc` (temp file + rename).
     * Never leaves a torn file for a concurrent reader.
     */
    async function persist(doc) {
        await fs.mkdir(path.dirname(filePath), { recursive: true });
        const body = `${JSON.stringify(doc, null, 2)}\n`;
        await fs.writeFile(tmpPath, body, 'utf-8');
        // apra-fleet-ed4.1: bounded EPERM/EBUSY retry -- on Windows this
        // rename can transiently fail while the destination is momentarily
        // locked/open elsewhere, which used to silently drop this write.
        await renameWithRetry(fs, tmpPath, filePath, renameRetryOpts);
    }

    /**
     * Transactionally apply `mutate` to a clone of the CURRENT committed map,
     * persist the resulting document to disk, and only THEN commit the clone as
     * the live map. The whole transaction is serialized behind txChain, so each
     * one sees the previous commit. If persistence throws, the live map is
     * untouched -- both axes stay in their pre-call state (neither half-claimed
     * nor half-released).
     * @template T
     * @param {(draft: Map<string, Reservation>) => T} mutate
     * @returns {Promise<T>}
     */
    function transact(mutate) {
        const run = txChain.then(async () => {
            // Never persist over a file this instance has not read: a write
            // before start() would replace every reservation held on disk.
            await ensureLoaded();
            const draft = new Map();
            for (const [k, v] of reservations) draft.set(k, cloneReservation(v));
            const result = mutate(draft);
            await persist(currentDocument(draft));
            reservations = draft; // commit only after the disk write succeeded
            return result;
        });
        // Keep the chain alive regardless of this transaction's outcome so one
        // failed write can't poison every later transaction; the error still
        // propagates to this caller via the returned promise.
        txChain = run.catch(() => {});
        return run;
    }

    /**
     * Load the ledger from disk into memory. A missing file yields an empty
     * ledger. A corrupt/foreign-version file is a hard error -- the supervisor
     * must not silently drop live reservations.
     */
    async function load() {
        let raw;
        try {
            raw = await fs.readFile(filePath, 'utf-8');
        } catch (err) {
            if (err && err.code === 'ENOENT') {
                reservations = new Map();
                lastSyncedAt = null;
                loaded = true;
                return;
            }
            throw err;
        }
        let doc;
        try {
            doc = JSON.parse(raw);
        } catch (err) {
            throw new Error(`ledger file ${filePath} is not valid JSON: ${err.message}. ${LEDGER_REPAIR_HINT}`);
        }
        if (!doc || typeof doc !== 'object' || doc.version !== LEDGER_VERSION || typeof doc.reservations !== 'object') {
            throw new Error(`ledger file ${filePath} has an unexpected shape or version (expected ${LEDGER_VERSION}). ${LEDGER_REPAIR_HINT}`);
        }
        const next = new Map();
        for (const [sprintId, r] of Object.entries(doc.reservations)) {
            next.set(sprintId, normalizeReservation(r, now));
        }
        reservations = next;
        lastSyncedAt = (doc.scopeFreshness && doc.scopeFreshness.lastSyncedAt) || null;
        loaded = true;
    }

    // Loads once. Concurrent callers (start() and a first transaction) share
    // one load, so a late load cannot overwrite a committed transaction. A
    // failed load is not remembered: it rejects the caller, leaves the file
    // alone, and the next call tries again.
    let loading = null;
    async function ensureLoaded() {
        if (loaded) return;
        loading ??= load().finally(() => { loading = null; });
        await loading;
    }

    return {
        name: 'ledger',
        filePath,
        dataDir,

        // -- seam lifecycle (server.mjs calls start()/stop()) ----------------
        async start() { await ensureLoaded(); },
        async stop() { await txChain; },

        load,

        /**
         * Claim BOTH axes for a sprint in one atomic write. Storage-level only:
         * overlap rejection is layered on by eft.5.2/eft.5.3 before calling this.
         * @param {string} sprintId
         * @param {{ members?: string[], issueRoots?: string[], childPid?: number|null, reservedAt?: string, branch?: string|null, base?: string|null, goal?: string|null }} claimInput
         * @returns {Promise<Reservation>} a clone of the stored reservation
         */
        async claim(sprintId, claimInput = {}) {
            if (typeof sprintId !== 'string' || sprintId.length === 0) {
                throw new TypeError('claim() requires a non-empty sprintId');
            }
            const reservation = normalizeReservation(claimInput, now);
            await transact((draft) => {
                if (draft.has(sprintId)) {
                    throw new Error(`sprint ${sprintId} already holds a reservation; release it before re-claiming`);
                }
                draft.set(sprintId, reservation);
            });
            // eft.10.3: mirror the claim onto the server's per-member reservation
            // authority so execute_prompt rejects cross-sprint dispatch. Only
            // after the local commit succeeded (the ledger is the durable record).
            await driveServerReservation('reserve', sprintId, reservation.members);
            return cloneReservation(reservation);
        },

        /**
         * Release BOTH axes for a sprint in one atomic write. Idempotent: a
         * no-op (returns false) if the sprint held no reservation.
         * @param {string} sprintId
         * @returns {Promise<boolean>} whether a reservation was removed
         */
        async release(sprintId) {
            if (typeof sprintId !== 'string' || sprintId.length === 0) {
                throw new TypeError('release() requires a non-empty sprintId');
            }
            // Capture the member set BEFORE the delete so the terminal-event
            // server release (eft.10.3) can free exactly the members this sprint
            // held. The delete stays the atomic, transactional source of truth.
            await ensureLoaded();
            const held = reservations.get(sprintId);
            const members = held ? [...held.members] : [];
            const removed = await transact((draft) => draft.delete(sprintId));
            if (removed) {
                await driveServerReservation('release', sprintId, members);
            }
            return removed;
        },

        /**
         * Update the recorded child PID for a live reservation (used once the
         * detached child is spawned). Same lockstep atomic-write discipline.
         * @param {string} sprintId
         * @param {number|null} childPid
         * @returns {Promise<Reservation>}
         */
        async setChildPid(sprintId, childPid) {
            if (childPid !== null && !Number.isInteger(childPid)) {
                throw new TypeError('childPid must be an integer or null');
            }
            let updated;
            await transact((draft) => {
                const r = draft.get(sprintId);
                if (!r) {
                    throw new Error(`cannot set childPid: sprint ${sprintId} holds no reservation`);
                }
                r.childPid = childPid;
                updated = r;
            });
            return cloneReservation(updated);
        },

        /**
         * apra-fleet-k7b.3: record the detached child's own process exit
         * (code/signal/timestamp) onto its still-held reservation -- called by
         * the spawner's SAME-INSTANCE `child.once('exit', ...)` listener via
         * bin/serve.mjs's wiring, the moment the child actually exits. This
         * does NOT release the reservation (that stays reconcile.mjs's job on
         * restart, or an operator force-release); it only annotates it so the
         * watchdog can report e.g. "exited 1 at 2026-07-30T21:25:50.000Z"
         * instead of a bare "pid gone" for any sprint whose exit this SAME
         * supervisor instance actually witnessed.
         * @param {string} sprintId
         * @param {{ exitCode?: number|null, signal?: string|null, at?: string }} info
         * @returns {Promise<Reservation>}
         */
        async recordExit(sprintId, info = {}) {
            if (typeof sprintId !== 'string' || sprintId.length === 0) {
                throw new TypeError('recordExit() requires a non-empty sprintId');
            }
            let updated;
            await transact((draft) => {
                const r = draft.get(sprintId);
                if (!r) {
                    throw new Error(`cannot record exit: sprint ${sprintId} holds no reservation`);
                }
                r.exitCode = info.exitCode === undefined ? null : info.exitCode;
                r.signal = info.signal === undefined ? null : info.signal;
                r.exitedAt = typeof info.at === 'string' ? info.at : now();
                updated = r;
            });
            return cloneReservation(updated);
        },

        /**
         * Record who asked a live sprint to stop (docs/supervisor-auth.md
         * audit) on its still-held reservation. Does not release it.
         * @param {string} sprintId
         * @param {{ sub: string, name?: string|null }} actor
         * @returns {Promise<Reservation>}
         */
        async recordStop(sprintId, actor) {
            if (typeof sprintId !== 'string' || sprintId.length === 0) {
                throw new TypeError('recordStop() requires a non-empty sprintId');
            }
            const stoppedBy = normalizeActor(actor, 'stoppedBy');
            if (!stoppedBy) throw new TypeError('recordStop() requires an actor');
            let updated;
            await transact((draft) => {
                const r = draft.get(sprintId);
                if (!r) {
                    throw new Error(`cannot record stop: sprint ${sprintId} holds no reservation`);
                }
                r.stoppedBy = stoppedBy;
                updated = r;
            });
            return cloneReservation(updated);
        },

        /**
         * Return a clone of one sprint's reservation, or undefined.
         * @param {string} sprintId
         * @returns {Reservation|undefined}
         */
        get(sprintId) {
            const r = reservations.get(sprintId);
            return r ? cloneReservation(r) : undefined;
        },

        /**
         * Return clones of all reservations as `{ sprintId, ...reservation }`.
         * @returns {Array<Reservation & { sprintId: string }>}
         */
        list() {
            return [...reservations.entries()].map(([sprintId, r]) => ({ sprintId, ...cloneReservation(r) }));
        },

        /** Current persisted-shape document (a clone). */
        toDocument() { return currentDocument(); },

        /** Number of live reservations. */
        get size() { return reservations.size; },

        /**
         * Get the scope freshness information: timestamp of last successful bd sync
         * and derived age in seconds, or 'never-synced' marker if unknown.
         * @param {() => number} getNow optional function to get current timestamp in ms
         * @returns {{ lastSyncedAt: string|null, ageSeconds: number|string }}
         */
        getScopeFreshness(getNow) {
            if (lastSyncedAt === null) {
                return { lastSyncedAt: null, ageSeconds: 'never-synced' };
            }
            const lastTime = new Date(lastSyncedAt).getTime();
            const currentTime = (getNow && getNow()) || Date.now();
            const ageSeconds = Math.max(0, Math.floor((currentTime - lastTime) / 1000));
            return { lastSyncedAt, ageSeconds };
        },

        /**
         * Update the scope freshness timestamp to record a successful bd sync/pull.
         * @param {string} [timestamp] ISO-8601 timestamp; defaults to current time
         * @returns {Promise<{ lastSyncedAt: string, ageSeconds: number }>}
         */
        async setScopeFreshness(timestamp) {
            const newTimestamp = timestamp || now();
            return transact(() => {
                lastSyncedAt = newTimestamp;
                return { lastSyncedAt: newTimestamp, ageSeconds: 0 };
            });
        },
    };
}
