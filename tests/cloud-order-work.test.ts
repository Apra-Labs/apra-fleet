import { execFile, execFileSync, spawn, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { CLOUD_ORDER_WORK_FILE, createOrderWork, endCommand, lookCommand, type OrderWork, type OrderWorkDeps } from '../src/services/cloud-order-work.js';
import { noteDispatchPid, setDispatchPidListener } from '../src/utils/dispatch-pid-hook.js';
import type { Agent } from '../src/types.js';

const SPRINT = 'cloud-01KDXR8N0000000000000000A1';
const WIN = process.platform === 'win32';
const AGENT = { id: 'm1', friendlyName: 'doer1', agentType: 'local', os: WIN ? 'windows' : process.platform === 'darwin' ? 'macos' : 'linux', workFolder: '/w' } as unknown as Agent;

let dir: string;
let lines: string[];
let children: ChildProcess[];
beforeEach(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), 'order-work-')); lines = []; children = []; });
afterEach(() => {
  setDispatchPidListener(null);
  for (const c of children) { try { c.kill('SIGKILL'); } catch { /* gone */ } }
  fs.rmSync(dir, { recursive: true, force: true });
});

const file = () => path.join(dir, CLOUD_ORDER_WORK_FILE);
/** The command in the shell a member of this system has. */
const run = (command: string) => new Promise<{ stdout: string }>((resolve, reject) => {
  const [exe, args] = WIN ? ['powershell.exe', ['-NoProfile', '-Command', command]] as const : ['/bin/sh', ['-c', command]] as const;
  execFile(exe, [...args], { windowsHide: true, maxBuffer: 1 << 24 }, (err, stdout) => (err && !stdout ? reject(err) : resolve({ stdout })));
});
const alive = (pid: number) => { try { process.kill(pid, 0); return true; } catch { return false; } };
const until = async (what: () => boolean) => { const end = Date.now() + 10_000; while (!what() && Date.now() < end) await new Promise((r) => setTimeout(r, 25)); expect(what()).toBe(true); };

const make = (over: Partial<OrderWorkDeps> = {}): OrderWork => createOrderWork({
  file: file(), now: () => 1, log: (m) => lines.push(m), getMember: (id) => (id === 'm1' ? AGENT : undefined),
  exec: (_a, command) => run(command), stopPrompt: async () => 'not_running', currentPid: () => undefined, ...over,
});

describe('real processes of this system', () => {
  /** A process with a child of its own, and the pids of both. */
  async function tree(): Promise<[number, number]> {
    const note = path.join(dir, `child-${children.length}`);
    const code = "const c=require('child_process').spawn(process.execPath,['-e','setInterval(()=>{},1000)'],{stdio:'ignore',windowsHide:true});require('fs').writeFileSync(process.argv[1],String(c.pid));setInterval(()=>{},1000)";
    const c = spawn(process.execPath, ['-e', code, note], { stdio: 'ignore', windowsHide: true });
    children.push(c);
    await until(() => fs.existsSync(note) && fs.readFileSync(note, 'utf8') !== '');
    return [c.pid!, Number(fs.readFileSync(note, 'utf8'))];
  }

  it('another server ends the recorded process and what it started; again: ended', async () => {
    const [pid, child] = await tree();
    const first = make({ currentPid: () => pid });
    first.note({ memberId: 'm1', sprintId: SPRINT, pid });
    await first.idle();
    expect(first.records()).toEqual([expect.objectContaining({ pid, mark: expect.stringMatching(/^[lmw]-/) })]);
    const second = make();
    expect(await second.end(SPRINT, 'm1')).toBe('ended');
    await until(() => !alive(pid) && !alive(child));
    expect(make().records()).toEqual([]);
    expect(await make().end(SPRINT, 'm1')).toBe('ended');
  }, 60_000);

  it('a pid that is used again: the other process is left alone, and the work counts as ended', async () => {
    const [pid] = await tree();
    const mark = (await run(lookCommand([pid], { os: AGENT.os as any, shell: undefined }))).stdout.match(/fleet-work \d+ (\S+);/)![1];
    const old = mark.replace(/\d(?=\D*$)/, (d) => String((Number(d) + 1) % 10));
    expect(old).not.toBe(mark);
    fs.writeFileSync(file(), JSON.stringify({ version: 1, records: [{ sprintId: SPRINT, memberId: 'm1', pid, mark: old, server: 's', at: 1 }] }));
    const w = make();
    expect(await w.end(SPRINT, 'm1')).toBe('ended');
    expect(w.records()).toEqual([]);
    expect(alive(pid)).toBe(true);
  }, 60_000);

  it('without a mark a process is never ended; once it is gone the record goes too', async () => {
    const [pid, child] = await tree();
    fs.writeFileSync(file(), JSON.stringify({ version: 1, records: [{ sprintId: SPRINT, memberId: 'm1', pid, mark: null, server: 's', at: 1 }] }));
    const w = make();
    expect(await w.end(SPRINT, 'm1')).toBe('unknown');
    expect([alive(pid), w.records().length]).toEqual([true, 1]);
    process.kill(child, 'SIGKILL');
    children[0].kill('SIGKILL');
    await until(() => !alive(pid));
    expect(await w.end(SPRINT, 'm1')).toBe('ended');
  }, 60_000);

  it('an interactive session: looked at by its process, never ended, over once that is gone', async () => {
    const [pid, child] = await tree();
    const w = make();
    w.note({ memberId: 'm1', sprintId: SPRINT, pid, message: 'msg-1' });
    await w.idle();
    const second = make();
    expect(second.records()).toEqual([expect.objectContaining({ pid, message: 'msg-1', mark: expect.stringMatching(/^[lmw]-/) })]);
    expect(await second.end(SPRINT, 'm1')).toBe('session');
    expect([alive(pid), second.records().length]).toEqual([true, 1]);
    process.kill(child, 'SIGKILL');
    children[0].kill('SIGKILL');
    await until(() => !alive(pid));
    expect(await second.end(SPRINT, 'm1')).toBe('ended');
    expect(second.records()).toEqual([]);
  }, 60_000);

  it('a new prompt of the member drops the records of the ones before that are gone', async () => {
    const [a] = await tree();
    let current = a;
    const w = make({ currentPid: () => current });
    w.note({ memberId: 'm1', sprintId: SPRINT, pid: a });
    await w.idle();
    execFileSync(process.execPath, ['-e', "process.kill(Number(process.argv[1]), 'SIGKILL')", String(a)]);
    await until(() => !alive(a));
    [current] = await tree();
    w.note({ memberId: 'm1', sprintId: SPRINT, pid: current });
    await w.idle();
    expect(w.records().map((r) => r.pid)).toEqual([current]);
  }, 60_000);
});

describe('what a member answers', () => {
  const rec = (over = {}) => ({ sprintId: SPRINT, memberId: 'm1', pid: 77, mark: 'l-boot-5', server: 's', at: 1, ...over });
  const seed = (...records: unknown[]) => fs.writeFileSync(file(), JSON.stringify({ version: 1, records }));

  it.each<[string, () => Promise<{ stdout: string }>, string, number]>([
    ['no answer', async () => { throw new Error('unreachable'); }, 'silent', 1],
    ['an answer that was cut', async () => ({ stdout: 'fleet-work 77 l-boot-5;' }), 'silent', 1],
    ['cannot be read', async () => ({ stdout: 'fleet-work 77 unknown;\nfleet-work-end' }), 'unknown', 1],
    ['still there', async () => ({ stdout: 'fleet-work 77 l-boot-5;\nfleet-work-end' }), 'running', 1],
    ['a child is left', async () => ({ stdout: 'fleet-work 78 l-boot-6;\nfleet-work-end' }), 'running', 1],
    ['gone', async () => ({ stdout: 'noise\nfleet-work-end\n' }), 'ended', 0],
    ['still there, after other text in the line', async () => ({ stdout: 'Welcome fleet-work 77 l-boot-5;\nfleet-work-end' }), 'running', 1],
    ['gone, after other text in the line', async () => ({ stdout: 'Welcome fleet-work-end\n' }), 'ended', 0],
  ])('%s', async (_n, exec, result, left) => {
    seed(rec());
    const w = make({ exec });
    expect(await w.end(SPRINT, 'm1')).toBe(result);
    expect(make().records()).toHaveLength(left);
  });

  it('a child that is left takes the place of its parent, and is ended the next time', async () => {
    seed(rec());
    const exec = vi.fn().mockResolvedValueOnce({ stdout: 'fleet-work 78 l-boot-6;\nfleet-work-end' }).mockResolvedValueOnce({ stdout: 'fleet-work-end' });
    const w = make({ exec });
    expect(await w.end(SPRINT, 'm1')).toBe('running');
    expect(w.records()).toEqual([rec({ pid: 78, mark: 'l-boot-6' })]);
    expect(await w.end(SPRINT, 'm1')).toBe('ended');
  });

  it('a new prompt drops a record whose pid is another process now, and keeps one that runs or cannot be read', async () => {
    seed(rec(), rec({ pid: 78 }), rec({ pid: 79 }));
    const w = make({ exec: async () => ({ stdout: 'fleet-work 77 l-boot-9;\nfleet-work 78 l-boot-5;\nfleet-work 79 unknown;\nfleet-work 80 l-boot-8;' }), currentPid: () => 80 });
    w.note({ memberId: 'm1', sprintId: SPRINT, pid: 80 });
    await w.idle();
    expect(w.records().map((r) => [r.pid, r.mark])).toEqual([[78, 'l-boot-5'], [79, 'l-boot-5'], [80, 'l-boot-8']]);
  });

  it('a member that is not registered any more: cannot be told', async () => {
    seed(rec({ memberId: 'other' }));
    expect(await make().end(SPRINT, 'other')).toBe('unknown');
  });

  it('a prompt without a pid: only the server that saw it can say that it is over', async () => {
    let said: 'not_confirmed' | 'not_running' = 'not_confirmed';
    const first = make({ stopPrompt: async () => said });
    expect(await first.end(SPRINT, 'm1')).toBe('silent');
    said = 'not_running';
    expect(await make({ stopPrompt: async () => said }).end(SPRINT, 'm1')).toBe('unknown');
    expect(await first.end(SPRINT, 'm1')).toBe('ended');
  });

  it('a damaged file: not replaced, nothing recorded, nothing said to have ended', async () => {
    fs.writeFileSync(file(), '{"version":1,"records":[{}]}');
    const w = make();
    w.note({ memberId: 'm1', sprintId: SPRINT, pid: 5 });
    await expect(w.end(SPRINT, 'm1')).rejects.toThrow('damaged');
    expect(fs.readFileSync(file(), 'utf8')).toBe('{"version":1,"records":[{}]}');
    expect(lines).toHaveLength(1);
  });

  it('a mark or pid that is none never gets into a command', () => {
    for (const [pid, mark] of [[1.5, 'l-b-1'], [-1, 'l-b-1'], [5, '"; rm -rf /'], [5, "x'"]] as const) expect(() => endCommand(pid, mark, { os: 'linux', shell: undefined })).toThrow();
  });
});

describe('the listener', () => {
  it('a local sprint, a prompt without a sprint, no listener: nothing is recorded, no file', async () => {
    noteDispatchPid('m1', SPRINT, 5);
    const w = make({ exec: async () => { throw new Error('nothing may be asked'); } });
    setDispatchPidListener(w.note);
    noteDispatchPid('m1', 'feat-x-abc123', 5);
    noteDispatchPid('m1', null, 5);
    await w.idle();
    expect(fs.existsSync(file())).toBe(false);
    noteDispatchPid('m1', SPRINT, 5);
    expect(w.records()).toHaveLength(1);
    setDispatchPidListener(() => { throw new Error('x'); });
    expect(() => noteDispatchPid('m1', SPRINT, 5)).not.toThrow();
  });
});
