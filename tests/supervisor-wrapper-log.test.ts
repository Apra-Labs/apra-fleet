/**
 * Windows, real processes: the wrapper of an auto-started supervisor holds its
 * log, so a second one cannot start. No Task Scheduler: the wrapper is run by cmd.
 */
import { describe, it, expect, vi } from 'vitest';
import { spawn, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { installSupervisorAutostart } from '../src/cli/supervisor-autostart.js';
import { blockedLogPath, buildSupervisorWrapperBat, supervisorInstanceId } from '../src/services/service-manager/supervisor-service.js';
import { SUPERVISOR_SERVE_SCRIPT } from '../src/services/service-manager/supervisor-identity.js';
import { FLEET_DIR } from '../src/paths.js';

const freePort = () => new Promise<number>((res) => {
  const s = net.createServer().listen(0, '127.0.0.1', () => { const { port } = s.address() as net.AddressInfo; s.close(() => res(port)); });
});
const SERVE = `import http from 'node:http';
const port = Number(process.argv[process.argv.indexOf('--port') + 1]);
console.log('up on ' + port);
http.createServer((q, r) => { r.end(JSON.stringify({ status: 'ok', pid: process.pid })); if (q.url === '/api/shutdown') process.exit(0); }).listen(port, '127.0.0.1');
`;

describe.runIf(process.platform === 'win32')('the service log of a Windows supervisor', () => {
  it('held by a de-registered supervisor: a new registration is refused, and a wrapper says why; free again once that one stopped', async () => {
    const project = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'sup & (log) ')));
    fs.mkdirSync(path.dirname(SUPERVISOR_SERVE_SCRIPT), { recursive: true });
    fs.writeFileSync(SUPERVISOR_SERVE_SCRIPT, SERVE);
    const logPath = path.join(FLEET_DIR, 'logs', `supervisor-service-${supervisorInstanceId(project, 'win32')}.log`);
    const [port1, port2] = [await freePort(), await freePort()];
    const wrapper = (port: number): ChildProcess => {
      const bat = path.join(FLEET_DIR, `w${port}.bat`);
      fs.writeFileSync(bat, buildSupervisorWrapperBat({ tools: { nodePath: process.execPath, bdPath: process.execPath }, serveScript: SUPERVISOR_SERVE_SCRIPT, projectDir: project, port, logPath }));
      return spawn('cmd.exe', ['/d', '/c', bat], { stdio: 'ignore', windowsHide: true });
    };
    const ended = (c: ChildProcess) => new Promise<number | null>(r => { if (c.exitCode !== null) r(c.exitCode); else c.on('exit', r); });
    const answers = (port: number) => fetch(`http://127.0.0.1:${port}/api/health`).then(r => r.ok, () => false);
    const stop = (port: number) => fetch(`http://127.0.0.1:${port}/api/shutdown`, { method: 'POST' }).catch(() => {});
    const register = vi.fn(async () => { throw new Error('registered'); });
    const ask = () => installSupervisorAutostart({ enabled: true, beadsDir: project, port: port2 }, {
      register, findRecord: async () => undefined, records: () => [], definedPort: async () => undefined, servicePid: async () => undefined,
    });
    const first = wrapper(port1);
    try {
      await vi.waitFor(async () => expect(await answers(port1)).toBe(true), { timeout: 20_000, interval: 200 });
      const refused = await ask();
      expect(refused.errors.join('\n')).toMatch(new RegExp(`still runs \\(pid \\d+, port ${port1}\\)[\\s\\S]*:${port1}/api/shutdown`));
      expect(register).not.toHaveBeenCalled();

      expect(await ended(wrapper(port2))).toBe(79);
      expect(fs.readFileSync(blockedLogPath(logPath), 'utf8')).toContain(`"${logPath}" is held by another process`);
      expect(await answers(port1)).toBe(true);

      // Stopped and started at once: the new wrapper waits for the log.
      await stop(port1);
      const second = wrapper(port2);
      await vi.waitFor(async () => expect(await answers(port2)).toBe(true), { timeout: 20_000, interval: 200 });
      expect(fs.existsSync(blockedLogPath(logPath))).toBe(false);
      expect(fs.readFileSync(logPath, 'utf8')).toContain(`up on ${port2}`);
      await stop(port2);
      await ended(second);
      await ask();
      expect(register).toHaveBeenCalledTimes(1);
    } finally {
      await stop(port1); await stop(port2);
      await ended(first);
    }
  }, 120_000);
});
