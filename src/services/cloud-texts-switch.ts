/**
 * Sprint texts, the switch (cloud contract: docs/api-contract.md "Sprint
 * texts", "The switch"): the newest word of the cloud, kept as the switch file
 * that fleet-sprint looks at before it records anything. Exists only while the
 * cloud device sync runs (joined AND cloud.deviceSync on), so nothing is ever
 * recorded without both and the cloud's own switch. Words: the heartbeat's
 * `sprintTexts` (missing: off), a state row answer's `texts`, a 403
 * `texts_off`. Off removes the switch, then every recorded text (the number
 * counters stay, so no number is given twice in a run).
 */
import fs from 'node:fs';
import path from 'node:path';
import { logSafe } from './cloud-http.js';
import { enforceOwnerOnly } from '../utils/file-permissions.js';
import { ensureOwnerOnlyDir, type OwnerOnlyDeps } from '../utils/owner-only-fs.js';
import { SPRINT_TEXTS_ENV_FILE, SPRINT_TEXTS_SEQ_FILE, sprintTextsDataDir, sprintTextsPaths } from './sprint-texts-files.js';

export const DEFAULT_DAYS = 90;
/** Recorded texts never stay longer than this after a sprint's last write (its end), uploaded or not. */
export const TEXTS_KEEP_MS = 7 * 24 * 60 * 60_000;
/** A sprint folder with only its number counter left goes this long after its last write. */
export const SEQ_KEEP_MS = 30 * 24 * 60 * 60_000;
/** How often the recorded texts are looked over, also while no cloud sprint is known. */
export const HOUSEKEEP_MS = 10 * 60_000;

type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => typeof v === 'object' && v !== null && !Array.isArray(v);

export interface TextsSwitch {
  /** The cloud's newest word. `days` is kept when not given. */
  learn(on: boolean, days?: unknown): void;
  /** The heartbeat reply's `sprintTexts`; null or anything else than {on: true}: off. */
  fromHeartbeat(raw: unknown): void;
  on(): boolean;
  days(): number;
  /** `fn` is told each time the switch turns on or off. */
  subscribe(fn: (on: boolean) => void): void;
  /** Looks over the recorded texts now: deletes them while off, and a sprint's folder 7 days after its last write. */
  housekeep(): void;
  stop(): void;
}

/** The computer's join: the switch file names it, so a file of another join counts as off. */
export interface TextsBinding { deviceId: string; workspaceId: string }

/**
 * Deletes the folder of every sprint whose newest file is older than `keepMs`:
 * a sprint writes until it ends, so this is 7 days after its end, whether its
 * texts were uploaded or not.
 */
export function sweepOldTexts(dataDir: string | undefined, nowMs: number, keepMs = TEXTS_KEEP_MS): number {
  const p = sprintTextsPaths(dataDir);
  let runs: string[] = [];
  try { runs = fs.readdirSync(p.root); } catch { return 0; }
  let removed = 0;
  for (const r of runs) {
    const dir = path.join(p.root, r);
    try {
      let newest = fs.statSync(dir).mtimeMs;
      for (const f of fs.readdirSync(dir)) { try { newest = Math.max(newest, fs.statSync(path.join(dir, f)).mtimeMs); } catch { /* gone meanwhile */ } }
      if (nowMs - newest > SEQ_KEEP_MS) { fs.rmSync(dir, { recursive: true, force: true }); removed++; continue; }
      if (nowMs - newest > keepMs) {
        // The texts go; the number counter stays a while longer, so a sprint paused longer than a week never gives a number twice.
        for (const f of fs.readdirSync(dir)) if (f !== SPRINT_TEXTS_SEQ_FILE) { fs.rmSync(path.join(dir, f), { recursive: true, force: true }); removed++; }
      }
    } catch { /* the next look */ }
  }
  return removed;
}

/** Deletes every recorded text, keeping the counters so no number is given twice in a run. */
export function deleteRecordedTexts(dataDir?: string): void {
  const p = sprintTextsPaths(dataDir);
  let runs: string[] = [];
  try { runs = fs.readdirSync(p.root); } catch { return; }
  for (const r of runs) {
    const dir = path.join(p.root, r);
    let names: string[] = [];
    try { names = fs.readdirSync(dir); } catch { continue; }
    for (const n of names) if (n !== SPRINT_TEXTS_SEQ_FILE) { try { fs.rmSync(path.join(dir, n), { force: true }); } catch { /* tried again later */ } }
  }
}

export interface TextsSwitchDeps {
  log(msg: string): void;
  dataDir?: string;
  binding?(): TextsBinding | null;
  now?(): number;
  /** The look-over timer; none given: a real unref'd interval. */
  setInterval?(fn: () => void, ms: number): unknown;
  clearInterval?(h: unknown): void;
  /** For the owner-only folder (icacls on Windows, chmod elsewhere). */
  ownerOnly?: OwnerOnlyDeps;
}

export function createTextsSwitch(deps: TextsSwitchDeps): TextsSwitch {
  const dataDir = deps.dataDir ?? sprintTextsDataDir();
  const now = deps.now ?? Date.now;
  const p = sprintTextsPaths(dataDir);
  let days = DEFAULT_DAYS;
  let said: boolean | null = null;
  const listeners: ((on: boolean) => void)[] = [];
  const binding = (): TextsBinding | null => { try { return deps.binding?.() ?? null; } catch { return null; } };
  const readFile = (): Obj | null => {
    try { const v: unknown = JSON.parse(fs.readFileSync(p.switchFile, 'utf-8')); return isObj(v) ? v : {}; } catch (err: any) { return err?.code === 'ENOENT' ? null : {}; }
  };
  const sameJoin = (f: Obj, b: TextsBinding | null): boolean => !b || (f.deviceId === b.deviceId && f.workspaceId === b.workspaceId);

  // A switch left by another join (a rejoin while the server was down) is no word of this workspace.
  let on = false;
  /** The join the switch was turned on for; a rejoin while the server runs makes it off until the cloud's next word. */
  let boundTo: TextsBinding | null = null;
  const idsOf = (f: Obj | null): TextsBinding | null => (f && typeof f.deviceId === 'string' && typeof f.workspaceId === 'string' ? { deviceId: f.deviceId, workspaceId: f.workspaceId } : null);
  const found = readFile();
  if (found) {
    if (sameJoin(found, binding())) { on = true; boundTo = idsOf(found); }
    else { try { fs.rmSync(p.switchFile, { force: true }); } catch { /* the next word */ } deleteRecordedTexts(dataDir); }
  }

  const effective = (): boolean => {
    if (!on) return false;
    const b = binding();
    if (!b || !boundTo || (b.deviceId === boundTo.deviceId && b.workspaceId === boundTo.workspaceId)) return true;
    // Joined to another workspace meanwhile: fleet-sprint looks only at the file, so the file goes at once.
    on = false;
    said = false;
    try { fs.rmSync(p.switchFile, { force: true }); } catch { /* tried again by the look-over */ }
    deleteRecordedTexts(dataDir);
    deps.log('cloud sprint texts: off; this computer joined another workspace, which has not said yet whether it keeps texts');
    tell(false);
    return false;
  };
  /** The encrypted environment values go with the texts they were kept for. */
  const dropEnvCopy = (): void => { try { fs.rmSync(path.join(dataDir, SPRINT_TEXTS_ENV_FILE), { force: true }); } catch { /* tried again by the look-over */ } };
  const tell = (v: boolean): void => { for (const fn of listeners) { try { fn(v); } catch { /* a listener never stops the switch */ } } };
  const learn = (want: boolean, d?: unknown): void => {
    if (typeof d === 'number' && Number.isInteger(d) && d > 0 && d <= 3650) days = d;
    const was = effective();
    if (want) {
      try {
        const cur = readFile();
        // Credentials that can not be read for a moment keep the join the file names.
        const b = binding() ?? idsOf(cur) ?? boundTo;
        // Recorded for another join: deleted before this one records.
        if (cur && !sameJoin(cur, b)) deleteRecordedTexts(dataDir);
        else if (!cur && boundTo && b && !sameJoin(boundTo as unknown as Obj, b)) deleteRecordedTexts(dataDir);
        if (!was || !fs.existsSync(p.root)) {
          // Lines recorded while off (the recorder looks at the switch once a second) never go to the cloud.
          if (!was) deleteRecordedTexts(dataDir);
          // Owner-only, on Windows by its ACL; what fleet-sprint writes below inherits it.
          const problems = ensureOwnerOnlyDir(p.root, deps.ownerOnly);
          // Not owner-only: nothing is recorded (the switch stays off and says why).
          if (problems.length) { deps.log(`cloud sprint texts: ${logSafe(problems[0])}`); throw Object.assign(new Error('not owner-only'), { code: 'not_owner_only' }); }
        }
        const text = JSON.stringify({ days, ...(b ? { deviceId: b.deviceId, workspaceId: b.workspaceId } : {}) });
        if (!cur || JSON.stringify(cur) !== text) { fs.writeFileSync(p.switchFile, text, { mode: 0o600 }); enforceOwnerOnly(p.switchFile); }
        on = true;
        boundTo = b;
      } catch (err: any) {
        on = false;
        if (said !== false) deps.log(`cloud sprint texts: the switch could not be written (${logSafe(err?.code ?? 'error')}); prompts and logs of sprints are not recorded`);
        said = false;
        if (was) tell(false);
        return;
      }
    } else {
      try { fs.rmSync(p.switchFile, { force: true }); } catch { /* tried again at the next word */ }
      // On every off word: what fleet-sprint wrote in the second before it saw the switch go also goes.
      deleteRecordedTexts(dataDir);
      dropEnvCopy();
      on = false;
    }
    if (said !== on) {
      if (said !== null || on) deps.log(on ? `cloud sprint texts: on; prompts, replies and logs of sprints are kept in the cloud for ${days} days` : 'cloud sprint texts: off; prompts, replies and logs of sprints are not recorded');
      said = on;
    }
    if (was !== effective()) tell(effective());
  };
  const housekeep = (): void => {
    try {
      if (!effective()) { fs.rmSync(p.switchFile, { force: true }); deleteRecordedTexts(dataDir); dropEnvCopy(); }
      sweepOldTexts(dataDir, now());
    } catch { /* the next look */ }
  };
  housekeep();
  const timer = deps.setInterval
    ? deps.setInterval(housekeep, HOUSEKEEP_MS)
    : (() => { const t = setInterval(housekeep, HOUSEKEEP_MS); t.unref?.(); return t; })();
  return {
    learn,
    housekeep,
    stop() { try { (deps.clearInterval ?? ((h: unknown) => clearInterval(h as ReturnType<typeof setInterval>)))(timer); } catch { /* stopped */ } },
    fromHeartbeat(raw) {
      if (isObj(raw) && raw.on === true) learn(true, raw.days);
      else learn(false);
    },
    on: effective,
    days: () => days,
    subscribe(fn) { listeners.push(fn); },
  };
}
