/**
 * Telling the registered supervisor from any other program on its port, and
 * stopping only it: real processes, real command lines, real HTTP. The
 * "supervisor" is a stub at the installed serve.mjs path of the sandbox HOME.
 */
import { describe, it, expect, beforeAll, afterEach } from 'vitest';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { spawn, type ChildProcess } from 'node:child_process';
import {
  isRegisteredSupervisor, portIsOpen, readSupervisorHealth, stopRegisteredSupervisor, SUPERVISOR_SERVE_SCRIPT, supervisorServeArgs,
} from '../src/services/service-manager/supervisor-identity.js';
import { isPidAlive } from '../src/utils/process-utils.js';

const STUB = `import http from 'node:http';
import { spawn } from 'node:child_process';
const arg = (n) => process.argv[process.argv.indexOf(n) + 1];
const sprint = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 60000)'], { detached: true, stdio: 'ignore' });
http.createServer((req, res) => {
  if (req.url === '/api/shutdown') { if (process.env.STUBBORN) { res.end(); return; } res.end('{}', () => process.exit(0)); return; }
  res.end(JSON.stringify({ status: 'ok', pid: process.pid, sprint: sprint.pid, beads: { dir: arg('--beads-dir') }, beadsWarning: 'big' }));
}).listen(Number(arg('--port')), '127.0.0.1');
`;
const project = path.join(os.tmpdir(), 'identity project');
const kids: ChildProcess[] = [];
const sprints: number[] = [];

async function freePort(): Promise<number> {
  const s = net.createServer();
  await new Promise<void>(r => s.listen(0, '127.0.0.1', r));
  const { port } = s.address() as net.AddressInfo;
  await new Promise(r => s.close(r));
  return port;
}

async function start(script: string, port: number, env: Record<string, string> = {}): Promise<{ pid: number; sprint: number }> {
  kids.push(spawn(process.execPath, [script, ...supervisorServeArgs(project, port)], { stdio: 'ignore', env: { ...process.env, ...env } }));
  for (let i = 0; i < 100; i++) {
    try {
      const b = await (await fetch(`http://127.0.0.1:${port}/api/health`)).json() as { pid: number; sprint: number };
      sprints.push(b.sprint);
      return b;
    } catch { await new Promise(r => setTimeout(r, 100)); }
  }
  throw new Error('stub did not start');
}

beforeAll(() => {
  expect(SUPERVISOR_SERVE_SCRIPT.startsWith(os.homedir())).toBe(true);
  fs.mkdirSync(path.dirname(SUPERVISOR_SERVE_SCRIPT), { recursive: true });
  fs.writeFileSync(SUPERVISOR_SERVE_SCRIPT, STUB);
});
afterEach(() => {
  for (const k of kids.splice(0)) k.kill('SIGKILL');
  for (const p of sprints.splice(0)) { try { process.kill(p, 'SIGKILL'); } catch { /* gone */ } }
});

describe('supervisor identity', () => {
  it('stops the registered supervisor and waits for it; its sprint keeps running', async () => {
    const port = await freePort();
    const { pid, sprint } = await start(SUPERVISOR_SERVE_SCRIPT, port);
    expect(await readSupervisorHealth(port)).toEqual({ pid, beadsDir: project, beadsWarning: 'big' });
    expect(await portIsOpen(port)).toBe(true);
    expect(await stopRegisteredSupervisor({ projectDir: project, port })).toBe('stopped');
    expect(isPidAlive(pid)).toBe(false);
    expect(isPidAlive(sprint)).toBe(true);
    expect(await portIsOpen(port)).toBe(false);
    expect(await stopRegisteredSupervisor({ projectDir: project, port })).toBe('not-running');
  });

  it('one that ignores the request is ended alone', async () => {
    const port = await freePort();
    const { pid, sprint } = await start(SUPERVISOR_SERVE_SCRIPT, port, { STUBBORN: '1' });
    expect(await stopRegisteredSupervisor({ projectDir: project, port }, { waitMs: 300 })).toBe('stopped');
    expect(isPidAlive(pid)).toBe(false);
    expect(isPidAlive(sprint)).toBe(true);
  });

  it('leaves alone a supervisor of another install and one of another project', async () => {
    const port = await freePort();
    const other = path.join(os.homedir(), 'checkout', 'bin', 'serve.mjs');
    fs.mkdirSync(path.dirname(other), { recursive: true });
    fs.writeFileSync(other, STUB);
    const { pid } = await start(other, port);
    expect(await stopRegisteredSupervisor({ projectDir: project, port })).toBe('not-ours');
    const second = await freePort();
    const ours = await start(SUPERVISOR_SERVE_SCRIPT, second);
    expect(await stopRegisteredSupervisor({ projectDir: `${project} 2`, port: second })).toBe('not-ours');
    expect(isPidAlive(pid) && isPidAlive(ours.pid)).toBe(true);
  });

  it('the service manager pid decides when there is one; the beads dir when the command line cannot be read', () => {
    const slot = { projectDir: '/p', port: 1 };
    const beads = path.join('/p', '.beads');
    const o = { serveScript: '/s.mjs', commandLine: () => null };
    expect(isRegisteredSupervisor({ pid: 5, beadsDir: beads }, { ...slot, servicePid: 6 }, o)).toBe(false);
    expect(isRegisteredSupervisor({ pid: 5 }, { ...slot, servicePid: 5 }, o)).toBe(true);
    expect(isRegisteredSupervisor({ pid: 5, beadsDir: beads }, slot, o)).toBe(true);
    expect(isRegisteredSupervisor({ pid: 5, beadsDir: '/q/.beads' }, slot, o)).toBe(false);
    expect(isRegisteredSupervisor({ beadsDir: '/p' }, slot, o)).toBe(false);
    expect(isRegisteredSupervisor({ pid: 5 }, slot, { ...o, commandLine: () => '/n /s.mjs --foreground --beads-dir /p --port 11' })).toBe(false);
  });
});
