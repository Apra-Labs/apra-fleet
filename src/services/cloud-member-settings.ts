/**
 * What the owner of this computer allows the cloud console to do with members
 * (settings `cloud.mainFolder` and `cloud.allowedGit` in config.json), and the
 * heartbeat fact that tells the cloud. Set only here, with
 * `apra-fleet cloud main-folder` and `apra-fleet cloud allow-git`; the cloud
 * can change neither. Read from the file at every use: the command runs beside
 * the server. Loads no other cloud module.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { FLEET_DIR } from '../paths.js';
import { cloudDeviceSyncSwitchOn } from './user-config.js';

export const MAX_MAIN_FOLDER_LENGTH = 1024;
const CONFIG = (): string => path.join(FLEET_DIR, 'config.json');
const isObj = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

export interface CloudMemberSettings {
  mainFolder?: string;
  /** `<host>/<account>`, lower case. */
  allowedGit: string[];
}

/** `github.com/acme` in the one spelling that is stored and compared, or null. */
export function gitAccountKey(text: string): string | null {
  const m = /^([A-Za-z0-9](?:[A-Za-z0-9.-]{0,251}[A-Za-z0-9])?)\/([A-Za-z0-9][A-Za-z0-9._-]{0,99})$/.exec(text.trim());
  return m && m[1].includes('.') ? `${m[1]}/${m[2]}`.toLowerCase() : null;
}

/** The settings as they are in the file now. A damaged file gives none. */
export function readCloudMemberSettings(file: string = CONFIG()): CloudMemberSettings {
  let cloud: unknown;
  try { cloud = (JSON.parse(fs.readFileSync(file, 'utf-8')) as { cloud?: unknown } | null)?.cloud; } catch { /* none */ }
  if (!isObj(cloud)) return { allowedGit: [] };
  const allowed = Array.isArray(cloud.allowedGit) ? cloud.allowedGit : [];
  return {
    ...(typeof cloud.mainFolder === 'string' && path.isAbsolute(cloud.mainFolder) && cloud.mainFolder.length <= MAX_MAIN_FOLDER_LENGTH ? { mainFolder: cloud.mainFolder } : {}),
    allowedGit: allowed.flatMap((a) => (typeof a === 'string' && gitAccountKey(a)) || []),
  };
}

/**
 * Changes cloud settings (the two for members, and the switch of the sync) and
 * keeps everything else of the file. A linked file is changed at its target.
 * Throws, with nothing written, when the file is damaged or write protected.
 */
export function writeCloudMemberSettings(change: { mainFolder?: string | null; allowedGit?: string[]; deviceSync?: boolean }, file: string = CONFIG()): void {
  let text: string | null = null;
  try { file = fs.realpathSync(file); } catch { /* not there yet */ }
  try { text = fs.readFileSync(file, 'utf-8'); } catch (err: any) { if (err?.code !== 'ENOENT') throw err; }
  let cfg: unknown = {};
  if (text !== null) {
    // The rename below would replace a write-protected file on Linux and macOS.
    try { fs.accessSync(file, fs.constants.W_OK); } catch { throw new Error(`${file} is write protected; nothing was changed.`); }
    try { cfg = JSON.parse(text.replace(/^\uFEFF/, '')); } catch { cfg = undefined; }
    if (!isObj(cfg) || (cfg.cloud !== undefined && !isObj(cfg.cloud))) throw new Error(`${file} is not valid; nothing was changed. Repair it first.`);
  }
  const cloud: Record<string, unknown> = { ...((cfg as { cloud?: Record<string, unknown> }).cloud ?? {}) };
  if (change.mainFolder === null) delete cloud.mainFolder;
  else if (change.mainFolder !== undefined) cloud.mainFolder = change.mainFolder;
  if (change.allowedGit) { if (change.allowedGit.length) cloud.allowedGit = change.allowedGit; else delete cloud.allowedGit; }
  if (change.deviceSync !== undefined) cloud.deviceSync = change.deviceSync;
  const next: Record<string, unknown> = { ...(cfg as Record<string, unknown>), cloud };
  if (Object.keys(cloud).length === 0) delete next.cloud;
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const tmp = `${file}.${process.pid}.tmp`;
  try {
    fs.writeFileSync(tmp, `${JSON.stringify(next, null, 2)}\n`, { mode: 0o600, flush: true });
    fs.renameSync(tmp, file);
  } finally { fs.rmSync(tmp, { force: true }); }
}

/** The form in which two paths of this computer are compared: on Windows and macOS a name is the same in any case. */
export const pathKey = (p: string): string => {
  const n = path.normalize(p).replace(/(?<=[^\\/:])[\\/]+$/, '');
  return process.platform === 'linux' ? n : n.toLowerCase();
};
/** Whether `inner` is `outer` or below it. Both with links resolved. */
export function isWithin(inner: string, outer: string): boolean {
  const rel = path.relative(pathKey(outer), pathKey(inner));
  return rel === '' || (!path.isAbsolute(rel) && rel !== '..' && !rel.startsWith(`..${path.sep}`));
}
const real = (p: string): string => { try { return fs.realpathSync.native(p); } catch { return path.resolve(p); } };

export type MainFolderCheck = { ok: true; folder: string } | { ok: false; why: string };

/**
 * Whether members can be made in this folder; `folder` has every link and
 * short name resolved. Says in plain words what is wrong. Writes nothing that
 * stays: an empty folder is made and removed to prove that it is writable.
 */
export function checkMainFolder(dir: string, home: string = os.homedir()): MainFolderCheck {
  const no = (why: string): MainFolderCheck => ({ ok: false, why });
  if (!path.isAbsolute(dir) || dir.includes('\0')) return no('it is not a full path');
  let folder: string;
  try {
    folder = fs.realpathSync.native(dir);
    if (!fs.statSync(folder).isDirectory()) return no('it is not a folder');
  } catch (err: any) {
    return no(err?.code === 'ENOENT' ? 'it does not exist' : `it cannot be opened (${err?.code ?? 'error'})`);
  }
  if (folder.length > MAX_MAIN_FOLDER_LENGTH) return no('its path is too long');
  if (pathKey(path.parse(folder).root) === pathKey(folder)) return no('it is the root of a drive');
  if (isWithin(real(home), folder)) return no(pathKey(real(home)) === pathKey(folder) ? 'it is the home folder' : 'the home folder is in it');
  for (const data of [FLEET_DIR, process.env.APRA_FLEET_DATA_DIR ?? FLEET_DIR, path.join(home, '.apra-fleet')]) {
    if (isWithin(folder, real(data)) || isWithin(real(data), folder)) return no('the data of apra-fleet is there');
  }
  try { fs.rmdirSync(fs.mkdtempSync(path.join(folder, '.af-'))); } catch (err: any) { return no(`this user cannot write to it (${err?.code ?? 'error'})`); }
  return { ok: true, folder };
}

/** `facts.memberOrders` of a heartbeat. */
export function memberOrdersFact(syncOn: boolean = cloudDeviceSyncSwitchOn()): { orders: string[]; mainFolder?: string } {
  if (!syncOn) return { orders: [] };
  const { mainFolder } = readCloudMemberSettings();
  return { orders: ['addMember', 'removeMember'], ...(mainFolder !== undefined ? { mainFolder } : {}) };
}
