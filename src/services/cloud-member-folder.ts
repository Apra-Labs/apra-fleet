/**
 * The folders of the members that the cloud console asks for: what stands at a
 * place below the main folder, and the deletion of one. Nothing here decides
 * whether an order may do it.
 *
 * Every path is compared with its links and short names resolved. A name that
 * is there in another spelling (upper and lower case) counts as the same one
 * on every system.
 */
import fs from 'node:fs';
import path from 'node:path';
import { isWithin, pathKey } from './cloud-member-settings.js';
import type { FolderId } from './cloud-member-order-log.js';

/** Which folder it is: device and inode. null: nothing is there, or no folder. */
export function folderId(p: string): FolderId | null {
  try {
    const s = fs.lstatSync(p, { bigint: true });
    return s.isDirectory() ? `${s.dev}:${s.ino}` : null;
  } catch { return null; }
}

export type Place =
  | { kind: 'free' | 'empty' | 'folder'; at: string }
  /** Something that is no folder, or a name in another spelling. */
  | { kind: 'taken'; at: string }
  /** A link: the folder is elsewhere. */
  | { kind: 'outside'; at: string };

/** What stands at `name` in `main` (links resolved). Throws when it cannot be read. */
export function lookAt(main: string, name: string): Place {
  const there = fs.readdirSync(main).filter((n) => n.toLowerCase() === name.toLowerCase());
  // On Linux both can be there: the exact one is the one meant.
  const found = there.includes(name) ? name : there[0];
  if (found === undefined) return { kind: 'free', at: path.join(main, name) };
  const at = path.join(main, found);
  const s = fs.lstatSync(at);
  if (s.isSymbolicLink()) return { kind: 'outside', at };
  if (!s.isDirectory()) return { kind: 'taken', at };
  if (pathKey(path.dirname(fs.realpathSync.native(at))) !== pathKey(main)) return { kind: 'outside', at };
  if (found !== name) return { kind: 'taken', at };
  return { kind: fs.readdirSync(at).length === 0 ? 'empty' : 'folder', at };
}

/** Whether `folder` (as it was resolved before) still is a real folder directly below the main folder, and which one. */
export function stillBelow(folder: string, main: string): 'below' | 'outside' | 'gone' {
  let real: string;
  try {
    if (!fs.lstatSync(folder).isDirectory()) return 'outside';
    real = fs.realpathSync.native(folder);
  } catch (err: any) {
    if (err?.code !== 'ENOENT') return 'outside';
    return pathKey(path.dirname(folder)) === pathKey(main) ? 'gone' : 'outside';
  }
  return pathKey(real) === pathKey(folder) && pathKey(path.dirname(real)) === pathKey(main) && isWithin(real, main) ? 'below' : 'outside';
}

/** The path with its links resolved; as it is when it is not there. */
export function resolved(p: string): string {
  try { return fs.realpathSync.native(p); } catch { return path.resolve(p); }
}

/** Whether two folders are the same one, or one is in the other, however they are written; also when they are not there. */
export function overlaps(a: string, b: string): boolean {
  // Never two names that differ only in case: they are one folder on many disks.
  const key = (p: string): string => {
    const full = path.resolve(p);
    const up = path.dirname(full);
    return (fs.existsSync(full) || up === full ? resolved(full) : path.join(resolved(up), path.basename(full))).toLowerCase();
  };
  return isWithin(key(a), key(b)) || isWithin(key(b), key(a));
}

/** Whether a program holds this file open, so that it cannot be deleted. Only Windows knows that; changes nothing. */
export function heldOpen(file: string): boolean {
  if (process.platform !== 'win32') return false;
  try {
    if (!fs.lstatSync(file).isFile()) return false;
    fs.renameSync(file, file);
    return false;
  } catch (err: any) { return ['EBUSY', 'EPERM', 'EACCES'].includes(err?.code); }
}

/**
 * Deletes a folder with everything in it. Links in it are deleted, never
 * followed. Only when it is the folder `id` names. True: it is gone.
 */
export async function deleteFolder(folder: string, id: FolderId | undefined): Promise<boolean> {
  const there = folderId(folder);
  if (there === null) return !fs.existsSync(folder);
  if (there !== id) return false;
  try {
    // A program that was just stopped, or a virus scanner, can hold a file for a moment.
    await fs.promises.rm(folder, { recursive: true, force: true, maxRetries: 8, retryDelay: 250 });
  } catch { /* judged by what is there */ }
  return folderId(folder) === null;
}

/** Moves the complete checkout to its place. An empty folder that is there makes room; anything else is an error. */
export async function moveFolder(from: string, to: string): Promise<void> {
  for (let i = 0; ; i++) {
    try {
      if (folderId(to) !== null) fs.rmdirSync(to);
      else if (fs.existsSync(to)) throw Object.assign(new Error('something is there'), { code: 'ENOTEMPTY' });
      fs.renameSync(from, to);
      return;
    } catch (err: any) {
      if (i >= 20 || !['EPERM', 'EACCES', 'EBUSY'].includes(err?.code)) throw err;
      await new Promise((r) => setTimeout(r, 250));
    }
  }
}
