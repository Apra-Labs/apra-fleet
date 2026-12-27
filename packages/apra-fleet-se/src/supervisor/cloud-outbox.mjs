// The cloud outbox: files the supervisor hands to the fleet server of this
// computer for the cloud (the shared hand-off).
//
//   <dataDir>/cloud-outbox.on          the switch: written by the fleet server
//                                      while cloud device sync runs (joined AND
//                                      cloud.deviceSync on), removed when it ends
//   <dataDir>/cloud-outbox/<kind>/<name>   the files, one folder per kind
//
// Without the switch nothing is written (and the folder is not created).
// Every file is written to a temporary name in its kind folder (a name that
// starts with '.' and ends with '.tmp', which the reader skips) and renamed;
// the switch is checked before the rename and after it, so a switch removed
// meanwhile leaves no file. Folders are owner-only. The fleet server watches
// the folder, looks at it at its normal passes too, and deletes its contents
// when the switch goes.
//
// These names are a contract with the fleet server (src/services/cloud-outbox.ts);
// a test checks both sides agree.

import fs from 'node:fs';
import path from 'node:path';
import { renameWithRetry } from './rename-with-retry.mjs';

export const CLOUD_OUTBOX_SWITCH_FILE = 'cloud-outbox.on';
export const CLOUD_OUTBOX_DIR = 'cloud-outbox';
const KIND_RE = /^[a-z][a-z0-9-]{0,31}$/;
const NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;

export function cloudOutboxPaths(dataDir) {
    return {
        switchFile: path.join(dataDir, CLOUD_OUTBOX_SWITCH_FILE),
        dir: path.join(dataDir, CLOUD_OUTBOX_DIR),
        kindDir: (kind) => path.join(dataDir, CLOUD_OUTBOX_DIR, kind),
    };
}

/**
 * @param {{ dataDir: string, fs?: typeof fs }} deps
 */
export function createCloudOutbox(deps) {
    const fsx = deps.fs ?? fs;
    const p = cloudOutboxPaths(deps.dataDir);
    const switchOn = () => { try { return fsx.existsSync(p.switchFile); } catch { return false; } };
    const fileOf = (kind, name) => {
        if (!KIND_RE.test(kind) || !NAME_RE.test(name)) throw new TypeError(`cloud outbox: bad kind or name '${kind}/${name}'`);
        return path.join(p.kindDir(kind), name);
    };
    const ownerOnlyDir = (dir) => {
        fsx.mkdirSync(dir, { recursive: true, mode: 0o700 });
        if (process.platform !== 'win32') { try { fsx.chmodSync(dir, 0o700); } catch { /* best effort */ } }
    };
    return {
        switchOn,
        exists: (kind, name) => { try { return fsx.existsSync(fileOf(kind, name)); } catch { return false; } },
        remove: (kind, name) => { try { fsx.rmSync(fileOf(kind, name), { force: true }); } catch { /* tried again later */ } },
        /**
         * Removes the temporary files left in `<kind>/` by a write that never
         * finished (a crash, or a stop during an export). Only the supervisor
         * writes there, one write at a time: call it between writes.
         * @returns {number} how many were removed
         */
        removeTemps(kind) {
            if (!KIND_RE.test(kind)) throw new TypeError(`cloud outbox: bad kind ${JSON.stringify(kind)}`);
            let names = [];
            try { names = fsx.readdirSync(p.kindDir(kind)); } catch { return 0; }
            let n = 0;
            for (const f of names) {
                if (!f.startsWith('.') || !f.endsWith('.tmp')) continue;
                try { fsx.rmSync(path.join(p.kindDir(kind), f), { force: true }); n += 1; } catch { /* still open: the next round */ }
            }
            return n;
        },
        /**
         * Writes `<kind>/<name>`: `fill(tmpPath)` writes the temporary file and
         * resolves `{ ok: true, ... }` or `{ ok: false, ... }`; only an ok fill
         * is renamed into place. Resolves the fill's result, or
         * `{ ok: false, off: true }` when the switch is not (or no longer) there.
         */
        async write(kind, name, fill) {
            const file = fileOf(kind, name);
            if (!switchOn()) return { ok: false, off: true };
            ownerOnlyDir(p.dir);
            ownerOnlyDir(p.kindDir(kind));
            const tmp = path.join(p.kindDir(kind), `.${name}.${process.pid}.tmp`);
            try {
                const res = await fill(tmp);
                if (!res || !res.ok) return res ?? { ok: false };
                if (!switchOn()) return { ok: false, off: true };
                await renameWithRetry(fsx.promises, tmp, file);
                if (process.platform !== 'win32') { try { fsx.chmodSync(file, 0o600); } catch { /* best effort */ } }
                if (!switchOn()) { try { fsx.rmSync(file, { force: true }); } catch { /* best effort */ } return { ok: false, off: true }; }
                return res;
            } finally {
                try { fsx.rmSync(tmp, { force: true }); } catch { /* best effort */ }
            }
        },
    };
}
