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
import { SPRINT_TEXTS_SEQ_FILE, sprintTextsDataDir, sprintTextsPaths } from './sprint-texts-files.js';

export const DEFAULT_DAYS = 90;

type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => typeof v === 'object' && v !== null && !Array.isArray(v);

export interface TextsSwitch {
  /** The cloud's newest word. `days` is kept when not given. */
  learn(on: boolean, days?: unknown): void;
  /** The heartbeat reply's `sprintTexts`; null or anything else than {on: true}: off. */
  fromHeartbeat(raw: unknown): void;
  on(): boolean;
  days(): number;
}

function ownerOnlyDir(dir: string): void {
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  if (process.platform !== 'win32') fs.chmodSync(dir, 0o700);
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

export function createTextsSwitch(deps: { log(msg: string): void; dataDir?: string }): TextsSwitch {
  const dataDir = deps.dataDir ?? sprintTextsDataDir();
  const p = sprintTextsPaths(dataDir);
  let on = false;
  let days = DEFAULT_DAYS;
  try { on = fs.existsSync(p.switchFile); } catch { on = false; }
  let said: boolean | null = null;

  const learn = (want: boolean, d?: unknown): void => {
    if (typeof d === 'number' && Number.isInteger(d) && d > 0 && d <= 3650) days = d;
    if (want) {
      try {
        ownerOnlyDir(p.root);
        const text = JSON.stringify({ days });
        let cur: string | null = null;
        try { cur = fs.readFileSync(p.switchFile, 'utf-8'); } catch { cur = null; }
        if (cur !== text) { fs.writeFileSync(p.switchFile, text, { mode: 0o600 }); enforceOwnerOnly(p.switchFile); }
        on = true;
      } catch (err: any) {
        on = false;
        if (said !== false) deps.log(`cloud sprint texts: the switch could not be written (${logSafe(err?.code ?? 'error')}); prompts and logs of sprints are not recorded`);
        said = false;
        return;
      }
    } else {
      try { fs.rmSync(p.switchFile, { force: true }); } catch { /* tried again at the next word */ }
      if (on || said === null) deleteRecordedTexts(dataDir);
      on = false;
    }
    if (said !== on) {
      if (said !== null || on) deps.log(on ? `cloud sprint texts: on; prompts, replies and logs of sprints are kept in the cloud for ${days} days` : 'cloud sprint texts: off; prompts, replies and logs of sprints are not recorded');
      said = on;
    }
  };
  return {
    learn,
    fromHeartbeat(raw) {
      if (isObj(raw) && raw.on === true) learn(true, raw.days);
      else learn(false);
    },
    on: () => on,
    days: () => days,
  };
}
