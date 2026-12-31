// Pure scenario planning for the member-host upgrade passes: the pass list,
// the expected outcome per pass, the pre/post snapshot comparison that proves a
// refusal changed nothing, baseline resolution (reusing fresh-install's
// baseline logic) and the checklist the shared verdict logic evaluates.
// Unit-tested by tests/member-host-harness.test.ts; runnable on any OS.
import { baselineAsset, baselineStaleness, newestBaselineTag } from '../../fresh-install/lib/baseline.mjs';
import { QUOTE_LED_CASES, LONG_COMMAND_CASES } from './commands.mjs';

/** The install guard's refusal (the release binary's `install`, RBS). */
export const REFUSAL_CODE = 'E-FLEET-SE-RUNNING';
/** 0.4.6+ install's refusal of a full install over a member host (RBS, the bare reinstall). */
export const MEMBER_HOST_REFUSAL_CODE = 'E-MEMBER-HOST-FULL-INSTALL';
/** update_member's structuredContent.reason when replace-full refuses under a running sprint (RFS). */
export const REPLACE_REFUSAL_REASON = 'fleet-se-running';

/**
 * Known product gap, printed verbatim in the report: on Windows the member's
 * HTTP server is a scheduled task that runs only in an interactive logon
 * session, so a member reached only over SSH never gets a running server
 * (call --list-tools times out auto-starting it). rf-tools is ENV-LIMITED
 * (non-blocking) with this note ONLY when the failure has the gap's
 * signature, the server log the error names shows no crash, and the
 * candidate predates the fix; anything else stays FAIL.
 */
export const KNOWN_GAP_MEMBER_SERVER = 'KNOWN-GAP (member server needs an interactive logon on Windows; tracked for v0.4.7)';
/** The first core version expected to fix the gap: from it on the gap is a plain FAIL. */
export const KNOWN_GAP_FIXED_IN = [0, 4, 7];
/** rf-outlives-session keyline: the server started over a closed SSH connection still runs. */
export const SERVER_SURVIVED = 'SURVIVED';

/**
 * rf-outlives-session keyline. SURVIVED only when the start over the separate
 * SSH connection exited 0, launched a NEW server ("Server started at ...
 * pid=N", never "already running"), said it outlives the session (the
 * breakaway fallback note), and `apra-fleet status` from a later session
 * reports that same pid running. START-FAILED: the start failed or did not
 * start a server; NOT-DETACHED: no outlives note; SERVER-GONE: status does
 * not show pid N running.
 */
export function outlivesKeyline(startExit, startText, statusText) {
  const start = String(startText ?? '');
  const pid = /Server started at \S+ pid=(\d+)/.exec(start)?.[1];
  if (startExit !== 0 || !pid) return 'START-FAILED';
  if (!/It outlives this session/.test(start)) return 'NOT-DETACHED';
  const status = String(statusText ?? '');
  return /State:\s+running/.test(status) && new RegExp(`PID:\\s+${pid}\\b`).test(status) ? SERVER_SURVIVED : 'SERVER-GONE';
}

/** rf-tools keyline when the member's server could not be auto-started (the known gap's signature). */
export const SERVER_NOT_STARTED = 'SERVER-NOT-STARTED';
/** rf-tools keyline when the gap's signature came with a crash in the named server log (never excused). */
export const SERVER_CRASHED = 'SERVER-CRASHED';

/** Whether a candidate version string (e.g. v0.4.6_3e4540) is older than KNOWN_GAP_FIXED_IN; unknown is NOT older. */
export function predatesGapFix(version) {
  const m = /(\d+)\.(\d+)\.(\d+)/.exec(String(version ?? ''));
  if (!m) return false;
  const v = m.slice(1, 4).map(Number);
  for (let i = 0; i < 3; i++) if (v[i] !== KNOWN_GAP_FIXED_IN[i]) return v[i] < KNOWN_GAP_FIXED_IN[i];
  return false;
}

/**
 * rf-tools keyline from the FULL `call --list-tools` output (the recorded
 * `observed` is only its tail, which cuts the error code off): TOOLS-OK;
 * SERVER-NOT-STARTED when the client's auto-start handed the start to the
 * service manager and the server never answered, and the candidate predates
 * the gap's fix; else TOOLS-WRONG. This signature alone cannot tell the gap
 * from a member-mode server that crashed on start (nothing else in the
 * regression suite starts a --member http server on Windows), so the driver
 * also reads the server log the error names (serverLogCrashed).
 */
export function toolListKeyline(exitCode, text, candidateVersion) {
  const t = String(text ?? '');
  if (exitCode === 0 && /kb_/.test(t) && /code_/.test(t) && !/execute_|register_|credential_/.test(t)) return 'TOOLS-OK';
  if (exitCode !== 0 && /AUTOSTART_TIMEOUT/.test(t) && /via service manager/.test(t) && predatesGapFix(candidateVersion)) return SERVER_NOT_STARTED;
  return 'TOOLS-WRONG';
}

/**
 * The server log an AUTOSTART_TIMEOUT names ("Check the last server log:
 * <path>."), as a plain Windows path (JSON escaping undone), or null.
 */
export function namedServerLog(text) {
  const m = /Check the last server log: (.+?\.log)/.exec(String(text ?? ''));
  const p = m ? m[1].replace(/\\\\/g, '\\') : null;
  // It goes into a member command: a plain drive path only.
  return p && /^[A-Za-z]:[\\\w .()-]+\.log$/.test(p) ? p : null;
}

/**
 * Whether server log text shows a crash or an error exit:
 * - the server's own shutdown record (uncaughtException / unhandledRejection),
 *   a fatal entry, or a nonzero exit;
 * - Node's default crash text, which ends with the `Node.js vX.Y.Z` footer: a
 *   throw before the server installs its handlers leaves no record of its
 *   own, only that text, which the task wrapper appends to data/fleet.log;
 * - an error-level start-up record (`"level":"error","tag":"startup"`, or its
 *   stderr mirror `[fleet:error] startup`): a port conflict or an
 *   unresponsive instance, which exits 0.
 * A bare error-level record is NOT a crash: the named log can be the `start`
 * CLI's own, which logs `Start failed` at error level (tag cli) in the gap.
 * An absent or empty log shows no crash; it does not prove the server never
 * ran (taskRunState decides that).
 */
export function serverLogCrashed(logText) {
  const t = String(logText ?? '');
  return /uncaughtException|unhandledRejection|\bfatal\b|exit(?:ed)?(?: with)? code [1-9]|exitCode"?:\s*[1-9]/i.test(t)
    || /^Node\.js v\d+\.\d+\.\d+\s*$/m.test(t)
    || t.includes('"level":"error","tag":"startup"')
    || t.includes('[fleet:error] startup ');
}

/**
 * Task Scheduler "Last Result" codes that mean the task never ran its action
 * (the gap): SCHED_S_TASK_HAS_NOT_RUN, and the run being refused or failing
 * to log on (no interactive session for an InteractiveToken task).
 */
export const TASK_NEVER_RAN_CODES = Object.freeze([
  0x41303, // 267011 SCHED_S_TASK_HAS_NOT_RUN
  0x800710e0, // the operator or administrator has refused the request
  0x80070520, // a specified logon session does not exist
  0x8007052e, // logon failure: unknown user name or bad password
]);
/** SCHED_S_TASK_RUNNING: the action is running (yet the server did not answer /health). */
export const TASK_RUNNING_CODE = 0x41301;

/**
 * What the ApraFleet task's "Last Result" (serviceDiagCommand output) says:
 * 'never-ran' (a TASK_NEVER_RAN_CODES value: the gap), 'running' (alive but
 * not answering: not the gap), 'exited' (the action ran and ended, any code
 * including 0: a server that exits is not the gap) or 'unknown' (no task or
 * no readable Last Result; never excused either). Decimal or 0x hex, signed or not.
 */
export function taskRunState(diagText) {
  const m = /Last Result:\s*(-?0x[0-9a-f]+|-?\d+)/i.exec(String(diagText ?? ''));
  if (!m) return { state: 'unknown', code: null };
  const neg = m[1].startsWith('-');
  const raw = neg ? m[1].slice(1) : m[1];
  let n = raw.toLowerCase().startsWith('0x') ? parseInt(raw, 16) : Number(raw);
  if (neg) n = -n;
  const code = n < 0 ? (n >>> 0) : n; // -2147020576 -> 0x800710E0
  if (TASK_NEVER_RAN_CODES.includes(code)) return { state: 'never-ran', code };
  if (code === TASK_RUNNING_CODE) return { state: 'running', code };
  return { state: 'exited', code };
}

/**
 * Files in the member data dir that are one-shot messages, not state, and so
 * are left out of every "unchanged" / "restored" listing compare:
 * - service-notice.json: a pending notice for the next service verb. The
 *   release's first install writes one (its MCP access-restart note, written
 *   whenever stdout is not a console), the reinstall in the rollback does not
 *   (the restored access key means nothing changed) and its task
 *   registration clears a stale one; the release's install guard writes one
 *   when it refuses (RBS). Losing or gaining it destroys nothing.
 * - client-autostart.lock: the client auto-start mutex ({pid, at}). A process
 *   that exits while its auto-start waits for /health leaves it behind (the
 *   unlink is in a `finally` that process.exit skips): here the idle
 *   supervisor, whose backlog-member retry keeps auto-starting the member
 *   server that never answers on an SSH-only Windows member, is stopped by
 *   replace-full mid-attempt, and the lock rides the moved-aside data/ back
 *   through the rollback. The next auto-start treats it as stale (dead pid
 *   or older than its timeout) and removes it: no state.
 */
export const TRANSIENT_DATA_FILES = Object.freeze(['service-notice.json', 'client-autostart.lock']);

/** A data dir listing without TRANSIENT_DATA_FILES, sorted. */
export function stateListing(listing) {
  return [...(listing ?? [])].filter(x => !TRANSIENT_DATA_FILES.includes(x)).sort();
}

/** ts-task-started keyline when the task could not start (SKIPPED, with the schtasks output as the reason). */
export const TASK_SKIPPED = 'TASK-SKIPPED';

/**
 * The step is recorded SKIPPED (ENV-LIMITED in the verdict, listed at the top
 * of the report): the harness user is a key-auth SSH user with no interactive
 * logon, so a run-only-when-logged-on task may never start. Not a PASS (nothing
 * was proven) and not a FAIL (the product did not misbehave).
 */
export const KNOWN_GAP_TASK_NOT_RUN = 'SKIPPED (the Task Scheduler task could not start for the SSH-only member user: no interactive logon on this host; schtasks output in the step and the report notes)';

/**
 * The passes, in run order. `expected` is the outcome the driver must observe;
 * `refusalKeepsState` marks passes that must prove NO destructive change on
 * refusal (binary version, data dir listing, fleet.key hash unchanged).
 */
export const PASSES = Object.freeze([
  {
    id: 'Q', title: 'quote-led and long commands reach the member intact',
    expected: 'each quote-led command is echoed back with the exact argv; each long command (~6KB, ~12KB) reports the exact length and sha256 of its quoted string',
    refusalKeepsState: false,
    steps: [...QUOTE_LED_CASES, ...LONG_COMMAND_CASES].map(c => ({ id: `q-${c.id}`, title: c.title, expect: { exit: 0, keyline: '^MATCH$' } })),
  },
  {
    id: 'RF', title: 'replace-full from the latest release (no supervisor)',
    expected: 'replace-full succeeds; member --version equals the candidate; member-install.json exists; member tools include kb_ and code_ and exclude execute_/register_/credential_',
    refusalKeepsState: false,
    steps: [
      { id: 'rf-baseline-installed', title: 'latest release installed as a full install on the member', expect: { exit: 0 } },
      { id: 'rf-replace', title: 'update_member fleet_install replace-full', expect: { exit: 0 } },
      { id: 'rf-version', title: 'member --version equals the candidate', expect: { exit: 0, keyline: '^MATCH$' } },
      { id: 'rf-marker', title: 'member-install.json exists', expect: { exit: 0 } },
      {
        id: 'rf-tools', title: 'member tool list: kb_ and code_ present, execute_/register_/credential_ absent', expect: { exit: 0, keyline: '^TOOLS-OK$' },
        envLimited: [{ platforms: ['windows'], keyline: `^${SERVER_NOT_STARTED}$`, note: KNOWN_GAP_MEMBER_SERVER }],
      },
      {
        id: 'rf-outlives-session', title: 'apra-fleet stop + start over a separate SSH connection that then closes; a later session sees the server running (status, no auto-start)',
        expect: { exit: 0, keyline: `^${SERVER_SURVIVED}$` },
      },
    ],
  },
  {
    id: 'RB', title: 'forced rollback from the RF end state',
    expected: 'the documented rollback restores the release version, and the data dir listing and fleet.key hash recorded before replace-full',
    refusalKeepsState: false,
    requires: 'RF',
    steps: [
      { id: 'rb-backup', title: 'the replace-full backup (data/, fleet.key, old binary) is found on the member', expect: { exit: 0 } },
      { id: 'rb-rollback', title: 'documented Rollback steps run, each gated on the previous one', expect: { exit: 0 } },
      { id: 'rb-version', title: 'member reports the release version again', expect: { exit: 0, keyline: '^MATCH$' } },
      { id: 'rb-data', title: 'data dir listing equals the one taken before replace-full', expect: { exit: 0, keyline: '^MATCH$' } },
      { id: 'rb-key', title: 'fleet.key hash equals the one taken before replace-full', expect: { exit: 0, keyline: '^MATCH$' } },
    ],
  },
  {
    // Since #872 replace-full STOPS an idle supervisor itself (and says so) and
    // refuses only while a sprint runs (update_member isError, reason
    // fleet-se-running). The old "refused because a supervisor runs" check was
    // obsolete; its equivalent is the refusal under a live sprint plus the
    // idle-supervisor stop. The sprint is a stand-in process holding a sprint
    // lock, which is exactly what the install guard's detection counts.
    id: 'RFS', title: 'replace-full with fleet-sprint work running',
    expected: `with a supervisor and a sprint running, replace-full refuses (reason ${REPLACE_REFUSAL_REASON}) and makes no destructive change; with only the idle supervisor left it stops that supervisor, says so, and replaces the install with the candidate`,
    refusalKeepsState: true,
    refusalCode: REPLACE_REFUSAL_REASON,
    steps: [
      { id: 'rfs-baseline-installed', title: 'latest release installed as a full install on the member', expect: { exit: 0 } },
      { id: 'rfs-workflows-copied', title: 'the installed fleet-sprint runtime (workflows/ + node_modules/) copied aside for RBS', expect: { exit: 0 } },
      { id: 'rfs-supervisor-started', title: 'fleet-sprint supervisor running on the member host (seen by fleet-se-check in a later session)', expect: { exit: 0 } },
      { id: 'rfs-sprint-started', title: 'a running sprint (stand-in holding a sprint lock) seen by fleet-se-check', expect: { exit: 0 } },
      { id: 'rfs-refused', title: `replace-full refused (isError, reason ${REPLACE_REFUSAL_REASON})`, expect: { exit: 0, keyline: `^${REPLACE_REFUSAL_REASON}$` } },
      { id: 'rfs-unchanged', title: 'binary version, data dir listing and fleet.key hash unchanged after the refusal', expect: { exit: 0, keyline: '^UNCHANGED$' } },
      { id: 'rfs-sprint-stopped', title: 'the sprint ended; the idle supervisor still runs', expect: { exit: 0 } },
      { id: 'rfs-replace', title: 'replace-full succeeds and reports it stopped the idle supervisor', expect: { exit: 0, keyline: '^IDLE-SUPERVISOR-STOPPED$' } },
      { id: 'rfs-supervisor-gone', title: 'no supervisor runs after the replacement', expect: { exit: 0 } },
      { id: 'rfs-version', title: 'member --version equals the candidate', expect: { exit: 0, keyline: '^MATCH$' } },
    ],
  },
  {
    id: 'RBS', title: 'rollback with a supervisor running',
    expected: `the rollback's guarded reinstall (the release binary's install, run alone over the member install, so nothing before it can destroy state): bare, a 0.4.6+ release refuses it with ${MEMBER_HOST_REFUSAL_CODE}; with --convert-member-host (0.4.6+) or bare (older) it refuses with ${REFUSAL_CODE} under the supervisor; each refusal makes no destructive change; after the supervisor is stopped the full gated rollback succeeds and restores the release version, the data dir and fleet.key`,
    refusalKeepsState: true,
    refusalCode: REFUSAL_CODE,
    requires: 'RFS',
    steps: [
      { id: 'rbs-backup', title: 'the replace-full backup (data/, fleet.key, old binary) is found on the member', expect: { exit: 0 } },
      { id: 'rbs-member-host-refused', title: `the bare reinstall over the member install refused with ${MEMBER_HOST_REFUSAL_CODE}, nothing changed (N/A before 0.4.6)`, expect: { exit: 0, keyline: `^${MEMBER_HOST_REFUSAL_CODE}$` } },
      { id: 'rbs-supervisor-started', title: 'fleet-sprint supervisor running on the member host', expect: { exit: 0 } },
      { id: 'rbs-refused', title: `the rollback's guarded reinstall, run alone (with --convert-member-host on 0.4.6+), refused with ${REFUSAL_CODE}`, expect: { exit: 0, keyline: `^${REFUSAL_CODE}$` } },
      { id: 'rbs-unchanged', title: 'binary version, data dir listing and fleet.key hash unchanged after the refusal', expect: { exit: 0, keyline: '^UNCHANGED$' } },
      { id: 'rbs-supervisor-stopped', title: 'supervisor stopped', expect: { exit: 0 } },
      { id: 'rbs-rollback', title: 'full rollback succeeds after the supervisor is stopped, each step gated on the previous one', expect: { exit: 0 } },
      { id: 'rbs-version', title: 'member reports the release version again', expect: { exit: 0, keyline: '^MATCH$' } },
      { id: 'rbs-data', title: 'data dir listing equals the one taken before replace-full', expect: { exit: 0, keyline: '^MATCH$' } },
      { id: 'rbs-key', title: 'fleet.key hash equals the one taken before replace-full', expect: { exit: 0, keyline: '^MATCH$' } },
    ],
  },
  {
    // Runs after RBS and installs the CANDIDATE on the member itself (its
    // serve.mjs carries the detach launcher under test), so it needs no earlier
    // pass and leaves no state the RF/RB/RFS/RBS baselines depend on (each of
    // those reinstalls its own baseline with --force).
    id: 'DS', title: 'supervisor started through the detach launch path',
    expected: 'serve.mjs --detach (explicit, so the detach branch really runs, unlike the RFS/RBS foreground launch) returns after /api/health answers; the launcher printed "supervisor started: pid N", supervisor-launch.log exists, and the /api/health pid equals N (the child), not the launcher pid; stopped afterwards',
    refusalKeepsState: false,
    steps: [
      { id: 'ds-candidate-installed', title: 'the candidate installed on the member (full install, fleet-sprint runtime included)', expect: { exit: 0 } },
      { id: 'ds-detach-started', title: 'serve.mjs --detach: launcher output "supervisor started: pid N", supervisor-launch.log exists, /api/health pid equals N', expect: { exit: 0, keyline: '^DETACH-OK$' } },
      { id: 'ds-supervisor-stopped', title: 'supervisor stopped, baseline clean', expect: { exit: 0 } },
    ],
  },
  {
    id: 'TS', title: 'supervisor started by a Task Scheduler (schtasks) task',
    expected: 'a one-shot task (schtasks /Create /SC ONCE, /Run, /Delete) as the member user runs serve.mjs with no flag and the supervisor comes up; where the SSH-only member user has no interactive logon and the task cannot start, the step is recorded SKIPPED (ENV-LIMITED) with the schtasks output, not PASS and not FAIL',
    refusalKeepsState: false,
    steps: [
      { id: 'ts-candidate-installed', title: 'the candidate installed on the member (full install, fleet-sprint runtime included)', expect: { exit: 0 } },
      {
        id: 'ts-task-started', title: 'schtasks one-shot task started the supervisor (seen by fleet-se-check in a later session)', expect: { exit: 0, keyline: '^TASK-UP$' },
        envLimited: [{ platforms: ['windows'], keyline: `^${TASK_SKIPPED}$`, note: KNOWN_GAP_TASK_NOT_RUN }],
      },
      { id: 'ts-supervisor-stopped', title: 'supervisor stopped, baseline clean', expect: { exit: 0 } },
      { id: 'ts-task-deleted', title: 'the task and its script removed (schtasks /Delete)', expect: { exit: 0 } },
    ],
  },
]);

/**
 * The ts-task-started verdict from the three outputs the driver collects:
 * createRunText (`TS-CREATE rc=... / TS-RUN rc=...` lines), stateText
 * (`TS-STATE ...`, read by taskRunState) and checkText (fleet-se-check after
 * waiting for /api/health). Returns { exit, keyline, observed }:
 * - TASK-UP (exit 0): fleet-se-check sees a supervisor (PASS);
 * - TASK-SKIPPED (exit 0): creation refused, /Run failed, or the task never ran
 *   (Last Result one of TASK_NEVER_RAN_CODES) and no supervisor is up; the
 *   observed text is the schtasks output (the reason);
 * - TASK-FAIL (exit 1): anything else (no create line, or the task ran but no
 *   supervisor came up).
 */
export function supervisorTaskOutcome(createRunText, stateText = '', checkText = '') {
  const t = String(createRunText ?? '').replace(/\r/g, '');
  const brief = s => String(s ?? '').replace(/\s+/g, ' ').trim().slice(0, 300);
  const create = /^TS-CREATE rc=(-?\d+)\s*(.*)$/m.exec(t);
  if (!create) return { exit: 1, keyline: 'TASK-FAIL', observed: `no TS-CREATE line from the driver command: ${brief(t.slice(-200)) || '(no output)'}` };
  if (Number(create[1]) !== 0) return { exit: 0, keyline: TASK_SKIPPED, observed: `schtasks /Create refused (rc ${create[1]}): ${brief(create[2])}` };
  const run = /^TS-RUN rc=(-?\d+)\s*(.*)$/m.exec(t);
  if (!run) return { exit: 1, keyline: 'TASK-FAIL', observed: 'the task was created but no TS-RUN line was printed' };
  if (Number(run[1]) !== 0) return { exit: 0, keyline: TASK_SKIPPED, observed: `schtasks /Run failed (rc ${run[1]}): ${brief(run[2])}` };
  const sup = String(checkText ?? '').replace(/\r/g, '').split('\n').map(l => /^FLEET_SE supervisor pid=(\d+) port=(\d+)/.exec(l.trim())).find(Boolean);
  if (sup) return { exit: 0, keyline: 'TASK-UP', observed: `task ran; fleet-se-check: supervisor pid=${sup[1]} port=${sup[2]}` };
  const st = taskRunState(stateText);
  const state = brief(String(stateText ?? '').replace(/^TS-STATE\s*/m, ''));
  if (st.state === 'never-ran') return { exit: 0, keyline: TASK_SKIPPED, observed: `the task never ran (Last Result ${st.code}): ${state}` };
  return { exit: 1, keyline: 'TASK-FAIL', observed: `the task ${st.state} (Last Result ${st.code ?? 'unreadable'}) but no supervisor came up: ${state}` };
}

export const PASS_IDS = Object.freeze(PASSES.map(p => p.id));

/** Checklist in the shape fresh-install/lib/verdict.mjs evaluatePass() reads. */
export function buildChecklist() {
  const passes = {};
  for (const p of PASSES) passes[p.id] = { title: p.title, steps: p.steps.map(s => ({ ...s })) };
  return { passes };
}

/** What `run.mjs --plan` prints: pass list with expected outcomes (no VM changes). */
export function planPasses(ids = PASS_IDS) {
  return ids.map(id => {
    const p = PASSES.find(x => x.id === id);
    if (!p) throw new Error(`unknown pass ${id}`);
    return {
      id: p.id, title: p.title, expected: p.expected,
      refusalWithoutDestructiveChange: p.refusalKeepsState,
      refusalCode: p.refusalKeepsState ? p.refusalCode : null,
      requires: p.requires ?? null,
      steps: p.steps.map(s => s.id),
    };
  });
}

/** State captured before and after an operation that must have changed nothing (TRANSIENT_DATA_FILES ignored). */
export function compareSnapshots(before, after) {
  const diffs = [];
  if (before.binaryVersion !== after.binaryVersion) diffs.push(`binary version ${before.binaryVersion} -> ${after.binaryVersion}`);
  if (before.fleetKeySha256 !== after.fleetKeySha256) diffs.push('fleet.key hash changed');
  const b = stateListing(before.dataListing);
  const a = stateListing(after.dataListing);
  if (b.join('\n') !== a.join('\n')) {
    const added = a.filter(x => !b.includes(x));
    const removed = b.filter(x => !a.includes(x));
    diffs.push(`data dir listing changed (added: ${added.join(', ') || 'none'}; removed: ${removed.join(', ') || 'none'})`);
  }
  return { unchanged: diffs.length === 0, diffs };
}

/**
 * Baseline resolution (reuses fresh-install's pins and staleness logic).
 * Returns { tag, asset, sha256, repo, reasons } where `reasons` are the
 * INCONCLUSIVE reasons: a missing pin or asset digest, an unresolvable latest
 * release, or a pin older than the latest release. Never a PASS in those cases.
 */
export function resolveBaseline({ pins, platform = 'windows', latestTag = null, lookupError = null }) {
  const tag = newestBaselineTag(pins);
  const reasons = [];
  if (!tag) return { tag: null, asset: null, sha256: null, repo: null, reasons: ['no release baseline is pinned in fresh-install/pins.json; member upgrade from the latest release is not proven'] };
  const entry = pins.baselines[tag];
  const asset = entry?.[platform]?.asset ?? baselineAsset(platform);
  const sha256 = entry?.[platform]?.sha256 ?? null;
  if (!sha256) reasons.push(`baseline ${tag} has no pinned ${platform} sha256 in pins.json; the release asset cannot be verified`);
  const s = baselineStaleness({ usedTag: tag, latestTag, lookupError });
  if (s.status !== 'current') reasons.push(s.note);
  return { tag, asset, sha256, repo: entry?.repo ?? null, reasons };
}
