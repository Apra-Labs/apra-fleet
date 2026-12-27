/**
 * Sprint texts, the local files (no cloud code here, so the server start may
 * load it on every computer). The recording side is
 * packages/apra-fleet-se/src/sprint-texts.mjs; the names below are a contract
 * with it, which a test checks.
 *
 *   <fleet data dir>/cloud-sprint-texts.on              the switch
 *   <fleet data dir>/cloud-sprint-texts/<run>/seq       the last number given
 *   <fleet data dir>/cloud-sprint-texts/<run>/<n>.jsonl one file per prompt
 *   <fleet data dir>/cloud-sprint-texts/<run>/log.jsonl the log lines
 *
 * Only the cloud sprint texts of the fleet server (cloud-sprint-texts.ts) make
 * the switch, and only while the computer is joined, its cloud device sync is
 * on and the workspace keeps texts. Where that sync does not run, the server
 * start removes whatever is left (removeAllSprintTexts).
 */
import fs from 'node:fs';
import path from 'node:path';
import { FLEET_DIR } from '../paths.js';

export const SPRINT_TEXTS_SWITCH_FILE = 'cloud-sprint-texts.on';
/** The environment values the texts are cleaned of, encrypted; there only while texts are on. */
export const SPRINT_TEXTS_ENV_FILE = 'cloud-sprint-texts.env.json';
export const SPRINT_TEXTS_DIR = 'cloud-sprint-texts';
export const SPRINT_TEXTS_SEQ_FILE = 'seq';
export const SPRINT_TEXTS_LOG_FILE = 'log.jsonl';

export function sprintTextsDataDir(): string {
  return process.env.APRA_FLEET_DATA_DIR ?? FLEET_DIR;
}

/** One flat folder name for a run id (the same rule as the recorder's). */
export function sprintTextsRunDirName(runId: string): string {
  const s = String(runId).replace(/[^A-Za-z0-9._-]/g, '_');
  return /^\.*$/.test(s) ? `_${s}` : s;
}

export function sprintTextsPaths(dataDir: string = sprintTextsDataDir()) {
  const root = path.join(dataDir, SPRINT_TEXTS_DIR);
  return {
    switchFile: path.join(dataDir, SPRINT_TEXTS_SWITCH_FILE),
    root,
    runDir: (runId: string) => path.join(root, sprintTextsRunDirName(runId)),
  };
}

/** The switch first, then every recorded text. Never throws; creates nothing; costs two stats when there is nothing. */
export function removeAllSprintTexts(dataDir?: string): void {
  const p = sprintTextsPaths(dataDir);
  try { if (fs.existsSync(p.switchFile)) fs.rmSync(p.switchFile, { force: true }); } catch { /* tried again at the next start */ }
  try { fs.rmSync(path.join(path.dirname(p.root), SPRINT_TEXTS_ENV_FILE), { force: true }); } catch { /* tried again at the next start */ }
  try { if (fs.existsSync(p.root)) fs.rmSync(p.root, { recursive: true, force: true }); } catch { /* tried again at the next start */ }
}
