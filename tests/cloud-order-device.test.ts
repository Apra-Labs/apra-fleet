/**
 * What the repository of a member is said to be, with real git in the member's
 * own shell and work folder: the exit codes and texts it rests on are git's.
 */
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { runOnMember } from '../src/services/cloud-order-device.js';
import { createOrderRunner, type OrderRound } from '../src/services/cloud-order-run.js';
import type { DeviceCredentials } from '../src/services/cloud-joined.js';
import type { Agent } from '../src/types.js';

let dir: string;
beforeEach(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), 'order-dev-')); });
afterEach(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }));

const SHELLS: (string | undefined)[] = process.platform === 'win32' ? ['powershell5', 'gitbash'] : [undefined];

it.each(SHELLS)('no clone, no origin, a folder as origin, a folder that is gone, and a good one (shell %s)', async (shell) => {
  const git = (name: string, ...args: string[]) => execFileSync('git', ['-C', path.join(dir, name), ...args], { stdio: 'ignore' });
  for (const name of ['plain', 'bare-of-origin', 'local-origin', 'good']) fs.mkdirSync(path.join(dir, name));
  for (const name of ['bare-of-origin', 'local-origin', 'good']) git(name, 'init');
  git('bare-of-origin', 'remote', 'add', 'upstream', 'https://git.example/a/b.git');
  git('local-origin', 'remote', 'add', 'origin', path.join(dir, 'good'));
  git('good', 'remote', 'add', 'origin', 'https://git.example/a/b.git');
  const agents = ['plain', 'bare-of-origin', 'local-origin', 'gone', 'good'].map((name) => ({
    id: name, friendlyName: name, agentType: 'local', os: ({ win32: 'windows', darwin: 'macos' } as Record<string, string>)[process.platform] ?? 'linux',
    ...(shell ? { shell } : {}), workFolder: path.join(dir, name), cloudMember: { id: `mem-${name}`, deviceId: 'd' },
  })) as unknown as Agent[];
  // A remote shell says it itself; it has no folder that can be looked at first.
  if (process.platform !== 'win32') expect(execFileSync('sh', ['-c', `cd "${dir}/gone" 2>&1 || true`], { encoding: 'utf8' })).toMatch(/\bcd:/);
  const creds = { deviceId: 'd' } as DeviceCredentials;
  let asked = 0;
  const runner = createOrderRunner({
    supervisor: {} as never, work: { records: () => [] } as never, listMembers: () => agents, online: () => true, runningPrompt: () => undefined, log: () => {}, now: Date.now, monotonic: () => performance.now(),
    runOnMember: async (a, c, ms) => { try { return await runOnMember(a, c, ms); } finally { asked++; } },
  });
  const ids = agents.map((a) => a.cloudMember!.id);
  await runner.tend({ creds, members: () => ids, changed: () => {}, log: { all: () => [] } } as unknown as OrderRound);
  await expect.poll(() => asked, { timeout: 60_000 }).toBeGreaterThanOrEqual(6);
  await new Promise((r) => setTimeout(r, 20));
  expect(Object.fromEntries(runner.problems(creds, [], ids).map((p) => [p.code, p.members]))).toEqual({
    origin_unreadable: ['mem-plain'], origin_missing: ['mem-bare-of-origin'], origin_not_on_server: ['mem-local-origin'], member_offline: ['mem-gone'],
  });
}, 90_000);
