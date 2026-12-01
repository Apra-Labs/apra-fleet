import { describe, it, expect, afterEach } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, type ChildProcess } from 'node:child_process';
import { launchDeferredDelete } from '../src/cli/uninstall.js';

// Exercises the REAL deferred-delete launcher (WMI launch + marker handshake),
// not a mock: the shipped bug was that every test mocked the spawn.
describe.skipIf(process.platform !== 'win32')('launchDeferredDelete (real, Windows)', () => {
  let tmp: string | undefined;
  let marker: string | undefined;
  let helper: ChildProcess | undefined;

  afterEach(() => {
    try { helper?.kill(); } catch { /* already gone */ }
    if (tmp) fs.rmSync(tmp, { recursive: true, force: true });
    if (marker) fs.rmSync(marker, { force: true });
    tmp = marker = helper = undefined;
  });

  it('writes the start marker, then removes the directory after the waited-on pid exits', async () => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'apra-deferred-delete-'));
    fs.writeFileSync(path.join(tmp, 'file.txt'), 'x');
    marker = path.join(os.tmpdir(), `apra-deferred-marker-${process.pid}-${Date.now()}.started`);
    helper = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 8000)'], { stdio: 'ignore', windowsHide: true });
    const pid = helper.pid!;
    const exited = new Promise<void>(res => helper!.once('exit', () => res()));

    const res = launchDeferredDelete(pid, tmp, marker);
    expect(res.started).toBe(true);
    // The launcher consumed the marker.
    expect(fs.existsSync(marker)).toBe(false);
    // Still present while the waited-on pid is alive.
    expect(fs.existsSync(tmp)).toBe(true);

    await exited;
    const deadline = Date.now() + 30000;
    while (fs.existsSync(tmp) && Date.now() < deadline) await new Promise(r => setTimeout(r, 250));
    expect(fs.existsSync(tmp)).toBe(false);
  }, 60000);
});
