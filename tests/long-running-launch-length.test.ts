/**
 * The launch of a Windows long_running task is one command line that carries
 * the whole task wrapper. Windows allows 32,767 characters, and Git Bash fails
 * somewhat earlier, so a wrapper that grows can stop tasks from starting.
 */
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { gunzipSync } from 'node:zlib';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { credentialDelete, credentialSet } from '../src/services/credential-store.js';
import { addAgent } from '../src/services/registry.js';
import { executeCommand } from '../src/tools/execute-command.js';
import { backupAndResetRegistry, makeTestAgent, restoreRegistry, resultText } from './test-helpers.js';
import { longestPiece } from './helpers/secret-pieces.js';

let sent = '';
vi.mock('../src/services/strategy.js', () => ({
  getStrategy: () => ({
    execCommand: async (cmd: string) => { sent = cmd; return { stdout: 'TASK_PID:1\nFLEET_TASK_READY\n', stderr: '', code: 0 }; },
  }),
}));

/** A made-up secret that does not compress. */
function madeUpSecret(length: number): string {
  const chars = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_';
  let x = 12345;
  return Array.from({ length }, () => chars[(x = (x * 1103515245 + 12345) % 2147483648) >> 20 & 63]).join('');
}

const launcherOf = (cmd: string) => Buffer.from(/-EncodedCommand (\S+)/.exec(cmd)![1], 'base64').toString('utf16le');

describe('the launch command of a Windows long_running task', () => {
  beforeEach(() => backupAndResetRegistry());
  afterEach(() => { credentialDelete('LAUNCH_TOKEN'); credentialDelete('LAUNCH_TOKEN_2'); restoreRegistry(); });

  const launch = async (shell: 'powershell5' | 'gitbash', secret: string, command: string) => {
    if (secret) credentialSet('LAUNCH_TOKEN', secret, false, 'allow');
    const m = makeTestAgent({ friendlyName: `launch-${shell}-${secret.length}`, os: 'windows', shell, workFolder: 'C:\\work' });
    addAgent(m);
    expect(resultText(await executeCommand({ member_id: m.id, command, long_running: true, max_retries: 0, timeout_s: 5 }))).toContain('Task launched');
    return sent;
  };

  // Before the wrapper was compressed, no secret took 18,595 (PowerShell) and
  // 23,737 (Git Bash), and 300 characters took 27,395 and 31,985.
  it.each([
    ['powershell5', 0, 18_595], ['powershell5', 40, 20_407], ['powershell5', 300, 27_395],
    ['gitbash', 0, 23_737], ['gitbash', 40, 24_997], ['gitbash', 300, 28_000],
  ] as const)('%s, a secret of %i characters: under %i', async (shell, length, max) => {
    const cmd = await launch(shell, madeUpSecret(length), length ? 'X={{secret.LAUNCH_TOKEN}}; ./build' : './build');
    expect(cmd.length).toBeLessThan(max);
  });

  it('a Linux launch with two long keys stays under the limit of one argument, and unpacks', async () => {
    const key = (length: number) => `-----BEGIN KEY-----\n${madeUpSecret(length).replace(/.{64}/g, '$&\n')}\n-----END KEY-----\n`;
    credentialSet('LAUNCH_TOKEN', key(3200), false, 'allow');
    credentialSet('LAUNCH_TOKEN_2', key(3100).split('\n').reverse().join('\n'), false, 'allow');
    const m = makeTestAgent({ friendlyName: 'launch-linux', os: 'linux', workFolder: '/work' });
    addAgent(m);
    const go = async (command: string) => {
      expect(resultText(await executeCommand({ member_id: m.id, command, long_running: true, max_retries: 0, timeout_s: 5 }))).toContain('Task launched');
      return /printf '%s' '([A-Za-z0-9+/=]+)' \| base64 -d (\| gzip -dc )?> /.exec(sent)!;
    };
    const long = await go('X={{secret.LAUNCH_TOKEN}} Y={{secret.LAUNCH_TOKEN_2}} ./build');
    expect(sent.length).toBeLessThan(100_000);
    expect(long[2]).toBeTruthy();
    expect(gunzipSync(Buffer.from(long[1], 'base64')).toString()).toMatch(/^#!\/usr\/bin\/env bash\n/);
    expect((await go('./build'))[2]).toBeUndefined();
  });

  it.runIf(process.platform === 'win32')('Windows PowerShell unpacks the wrapper it carries, and the wrapper runs', async () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'fleet-launch-'));
    try {
      const secret = madeUpSecret(40);
      const cmd = await launch('powershell5', secret, `Write-Host ('caf\u00e9 ' + {{secret.LAUNCH_TOKEN}})`);
      // Everything before the detached start, then the wrapper itself, in place.
      const launcher = launcherOf(cmd);
      const script = launcher.slice(launcher.indexOf('New-Item -Path'), launcher.indexOf('$result = Invoke-CimMethod'));
      const taskDir = /New-Item -Path "\$env:USERPROFILE\\([^"]+)"/.exec(script)![1];
      const run = (args: string[]) => spawnSync('powershell', ['-NoProfile', '-ExecutionPolicy', 'Bypass', ...args], { env: { ...process.env, USERPROFILE: home }, encoding: 'utf-8' });
      const unpacked = run(['-EncodedCommand', Buffer.from(script, 'utf16le').toString('base64')]);
      expect(unpacked.status, unpacked.stderr).toBe(0);
      const dir = path.join(home, taskDir);
      expect(run(['-File', path.join(dir, 'run.ps1'), '-TaskDir', dir]).status).toBe(0);
      expect(JSON.parse(fs.readFileSync(path.join(dir, 'status.json'), 'utf-8').replace(/^\uFEFF/, ''))).toMatchObject({ status: 'completed', exitCode: 0 });
      const log = fs.readFileSync(path.join(dir, 'task.log'), 'utf16le');
      expect(log).toContain('caf\u00e9 [REDACTED]');
      expect(longestPiece(log, secret)).toBeLessThan(4);
    } finally {
      fs.rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
    }
  }, 90_000);
});
