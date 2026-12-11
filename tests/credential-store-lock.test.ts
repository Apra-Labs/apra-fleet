/**
 * credentials.json read-modify-write is serialized across processes by a lock
 * file next to it. Without the lock, two processes that each load the file,
 * add their own record and save lose one another's records (the rename keeps
 * the file whole, not the other writer's change).
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import os from 'node:os';
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { buildSync } from 'esbuild';
import { FLEET_DIR } from '../src/paths.js';
import { credentialList, credentialSet, withCredentialFileLock } from '../src/services/credential-store.js';

let dir: string;
const originalDataDir = process.env.APRA_FLEET_DATA_DIR;
const lockPath = () => path.join(dir, 'credentials.json.lock');

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'apra-cred-lock-'));
  process.env.APRA_FLEET_DATA_DIR = dir;
});

afterEach(() => {
  process.env.APRA_FLEET_DATA_DIR = originalDataDir;
  fs.rmSync(dir, { recursive: true, force: true });
});

describe('credentials.json lock', () => {
  it('is held during a write and removed after it', () => {
    let seen = false;
    withCredentialFileLock(() => {
      seen = fs.existsSync(lockPath());
      credentialSet('LOCK_A', 'v', true, 'allow'); // re-entrant: no self-deadlock
    });
    expect(seen).toBe(true);
    expect(fs.existsSync(lockPath())).toBe(false);
    expect(credentialList().map((c) => c.name)).toContain('LOCK_A');
  });

  it('a lock held by a live process makes a writer wait, then fail naming the lock file', () => {
    fs.writeFileSync(lockPath(), `${process.ppid}\n`); // a process that is alive
    const t = Date.now();
    expect(() => withCredentialFileLock(() => 'never', 300)).toThrow(/credentials\.json is locked by another apra-fleet process .*credentials\.json\.lock/);
    expect(Date.now() - t).toBeGreaterThanOrEqual(250);
    expect(fs.existsSync(lockPath())).toBe(true); // not ours to remove
  });

  it('a lock whose process is gone is taken over', () => {
    fs.writeFileSync(lockPath(), '2147483646\n'); // no such pid
    expect(withCredentialFileLock(() => 'ran', 300)).toBe('ran');
    expect(fs.existsSync(lockPath())).toBe(false);
  });

  it('a lock older than any write could take is taken over', () => {
    fs.writeFileSync(lockPath(), `${process.ppid}\n`);
    const old = new Date(Date.now() - 120_000);
    fs.utimesSync(lockPath(), old, old);
    expect(withCredentialFileLock(() => 'ran', 300)).toBe('ran');
  });

  it('writers in several processes at once keep every record', async () => {
    const bundle = path.join(dir, 'store.mjs');
    buildSync({
      entryPoints: [path.resolve('src/services/credential-store.ts')],
      bundle: true, platform: 'node', format: 'esm', outfile: bundle, logLevel: 'error',
    });
    credentialSet('SEED', 'v', true, 'allow');
    // crypto.ts reads its key from FLEET_DIR at import: share the parent's key.
    fs.copyFileSync(path.join(FLEET_DIR, 'salt'), path.join(dir, 'salt'));
    const writer = path.join(dir, 'writer.mjs');
    fs.writeFileSync(writer, `
      import { credentialSet } from './store.mjs';
      const id = process.argv[2];
      for (let i = 0; i < 15; i++) credentialSet('W' + id + '_' + i, 'v', true, 'allow');
    `);
    const procs = ['1', '2', '3', '4'].map((id) => {
      const child = spawn(process.execPath, [writer, id], { env: { ...process.env, APRA_FLEET_DATA_DIR: dir }, stdio: 'ignore' });
      return new Promise<number | null>((r) => child.on('exit', r));
    });
    expect(await Promise.all(procs)).toEqual([0, 0, 0, 0]);
    const names = new Set(credentialList().map((c) => c.name));
    const missing: string[] = [];
    for (const id of ['1', '2', '3', '4']) for (let i = 0; i < 15; i++) if (!names.has(`W${id}_${i}`)) missing.push(`W${id}_${i}`);
    expect(missing).toEqual([]);
    expect(fs.existsSync(lockPath())).toBe(false);
  }, 60_000);
});
