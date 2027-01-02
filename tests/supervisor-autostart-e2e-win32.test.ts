/**
 * Windows half of the supervisor auto-start round trip. Task Scheduler is
 * reached only through child_process, which is mocked here: no real task is
 * created, listed or run. The test is skipped off Windows for one stated
 * reason: the service module writes the wrapper .bat/.js launcher files with
 * win32 path rules under the sandbox BIN_DIR, which only exist as valid paths
 * on a Windows host. The POSIX flow is tests/supervisor-autostart-e2e.test.ts.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const { execFileSync } = vi.hoisted(() => ({ execFileSync: vi.fn() }));
vi.mock('node:child_process', async (importOriginal) => ({ ...(await importOriginal<typeof import('node:child_process')>()), execFileSync }));

import { installSupervisorAutostart, uninstallSupervisorAutostart } from '../src/cli/supervisor-autostart.js';
import { registerSupervisorService, unregisterSupervisorService, querySupervisorService } from '../src/services/service-manager/supervisor-service.js';
import { readSupervisorRegistry } from '../src/services/service-manager/supervisor-registry.js';

const onWindows = process.platform === 'win32';

(onWindows ? describe : describe.skip)('supervisor auto-start round trip on Windows (schtasks mocked)', () => {
  let project: string;
  let tasks: Set<string>;
  beforeEach(() => {
    project = fs.mkdtempSync(path.join(os.tmpdir(), 'sup-win-'));
    fs.mkdirSync(path.join(project, '.beads'));
    tasks = new Set();
    execFileSync.mockReset();
    execFileSync.mockImplementation((file: string, args: string[]) => {
      const a = args ?? [];
      const name = a[a.indexOf('/TN') + 1];
      if (/schtasks/i.test(String(file))) {
        if (a[0] === '/Create') tasks.add(name);
        else if (a[0] === '/Delete') tasks.delete(name);
        else if (a[0] === '/Query' && !tasks.has(name)) throw Object.assign(new Error('ERROR: The system cannot find the file specified.'), { status: 1 });
        return '';
      }
      return '';
    });
  });

  const opts = { whoami: () => 'HOST\\user', probeWsh: () => true, serveScript: process.execPath, toolchain: () => ({ nodePath: process.execPath, bdPath: process.execPath }) };
  let registered = false;
  const live = {
    register: async (d: string, p: object) => { const r = await registerSupervisorService(d, p, opts); registered = true; return r; },
    health: async () => (registered ? { pid: 5, beadsDir: path.join(project, '.beads') } : null), commandLine: () => null, portOpen: async () => false,
  };
  beforeEach(() => { registered = false; });

  it('register creates one per-project task and runs it; status sees it; de-register deletes only it', async () => {
    const r = await installSupervisorAutostart({ enabled: true, beadsDir: project, port: 8790 }, live);
    expect(r.ok).toBe(true);
    const calls = execFileSync.mock.calls.map(c => (c[1] as string[]).join(' '));
    expect(calls.some(c => /^\/Create \/TN ApraFleetSupervisor-[0-9a-f]{12} /.test(c))).toBe(true);
    expect(calls.some(c => /^\/Run \/TN ApraFleetSupervisor-[0-9a-f]{12}$/.test(c))).toBe(true);
    expect(readSupervisorRegistry()).toHaveLength(1);
    expect((await querySupervisorService(project, opts)).installed).toBe(true);

    const out = await uninstallSupervisorAutostart({ enabled: true, beadsDir: project }, {}, {
      findRecord: async () => readSupervisorRegistry()[0], unregister: (d) => unregisterSupervisorService(d, opts),
    });
    expect(out.exitCode).toBe(0);
    expect(tasks.size).toBe(0);
    expect(readSupervisorRegistry()).toHaveLength(0);
  });

  it('loud failure: a schtasks /Create that fails exits non-zero and records nothing', async () => {
    execFileSync.mockImplementation((file: string, args: string[]) => {
      if ((args ?? [])[0] === '/Create') throw Object.assign(new Error('ERROR: Access is denied.'), { stderr: 'ERROR: Access is denied.' });
      return '';
    });
    const r = await installSupervisorAutostart({ enabled: true, beadsDir: project, port: 8791 }, live);
    expect(r.ok).toBe(false);
    expect(r.errors.join('\n')).toMatch(/Access is denied/);
    expect(readSupervisorRegistry()).toHaveLength(0);
  });
});
