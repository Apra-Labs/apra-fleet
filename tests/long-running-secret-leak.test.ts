/**
 * A long_running command runs in the member's own shell, and no substituted
 * {{secret.NAME}} value reaches task.log, monitor_task's logTail, an error
 * result or stored task state.
 *
 * Root cause guarded here: on a Windows member registered with shell gitbash,
 * long_running ran the bash command under PowerShell (Invoke-Expression); the
 * parse error quoted the command line, secret included, into task.log, and
 * monitor_task returned it.
 *
 * Fake values only. The live wrapper runs use temp task folders and a temp
 * HOME; nothing reads a real data dir.
 */
import { gunzipSync } from 'node:zlib';
import { execFileSync, execSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it, expect, vi, beforeEach, afterEach, afterAll } from 'vitest';
import type { SSHExecResult } from '../src/types.js';
import { makeTestAgent, makeTestLocalAgent, backupAndResetRegistry, restoreRegistry, resultText } from './test-helpers.js';
import { addAgent } from '../src/services/registry.js';

const { mockExecCommand } = vi.hoisted(() => ({
  mockExecCommand: vi.fn<(cmd: string, timeout?: number, maxTotalMs?: number, onPid?: (pid: number) => void) => Promise<SSHExecResult>>(),
}));

vi.mock('../src/services/strategy.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/services/strategy.js')>();
  return {
    ...actual,
    getStrategy: () => ({ execCommand: mockExecCommand, testConnection: vi.fn().mockResolvedValue({ ok: true }), transferFiles: vi.fn(), close: vi.fn() }),
  };
});
vi.mock('../src/services/cloud/lifecycle.js', () => ({
  ensureCloudReady: vi.fn((member: unknown) => Promise.resolve(member)),
}));
vi.mock('../src/services/preflight-check.js', () => ({
  preflightCheck: vi.fn().mockResolvedValue({ ok: true }),
}));

import { executeCommand } from '../src/tools/execute-command.js';
import { monitorTask } from '../src/tools/monitor-task.js';
import { credentialSet, credentialDelete, registerTaskCredentials } from '../src/services/credential-store.js';
import { generateTaskWrapper, generateTaskWrapperWindows } from '../src/services/cloud/task-wrapper.js';
import { knownSecretForms } from '../src/utils/redact-known-secrets.js';
import { escapeShellArgInner } from '../src/utils/shell-escape.js';
import { resolveGitBashPath } from '../src/os/windows-gitbash.js';

// A quote, a double quote and a space: the escaped form a shell echoes back
// differs from the raw value.
// MARK is unique per run, so a match can only be this value.
const MARK = crypto.randomBytes(16).toString('hex');
const FAKE = `fake-it's a "test" value-${MARK}`;

function decodeLaunch(cmd: string): string {
  const m = cmd.match(/(?:^| )powershell -EncodedCommand (\S+)$/);
  return m ? Buffer.from(m[1], 'base64').toString('utf16le') : cmd;
}

/** The run.ps1 text a Windows launch writes (base64 inside the launcher). */
function runPs1Of(launch: string): string {
  const m = decodeLaunch(launch).match(/FromBase64String\('([A-Za-z0-9+/=]+)'\)\)/);
  if (!m) throw new Error('no run.ps1 in the launch');
  return gunzipSync(Buffer.from(m[1], 'base64')).toString('utf-8');
}

/** $MainCmd as run.ps1 decodes it. */
function mainCmdOf(runPs1: string): string {
  const m = runPs1.match(/\$MainCmd = \[Text\.Encoding\]::UTF8\.GetString\(\[Convert\]::FromBase64String\('([A-Za-z0-9+/=]*)'\)\)/);
  if (!m) throw new Error('no $MainCmd in run.ps1');
  return Buffer.from(m[1], 'base64').toString('utf-8');
}

describe('long_running resolves the member shell as plain execute_command does', () => {
  let name: string;
  beforeEach(() => {
    backupAndResetRegistry();
    mockExecCommand.mockReset();
    mockExecCommand.mockResolvedValue({ stdout: 'TASK_PID:1\nFLEET_TASK_READY\n', stderr: '', code: 0 });
    name = `lrleak${Date.now()}${Math.random().toString(36).slice(2, 6)}`;
    credentialSet(name, FAKE, false, 'allow');
  });
  afterEach(() => {
    credentialDelete(name);
    restoreRegistry();
  });

  it.each([
    ['remote', () => makeTestAgent({ os: 'windows', shell: 'gitbash' } as any)],
    ['local', () => makeTestLocalAgent({ os: 'windows', shell: 'gitbash' } as any)],
  ])('windows + gitbash (%s): the task runs the command under bash, POSIX-escaped, never Invoke-Expression', async (_label, make) => {
    const member = make();
    addAgent(member);
    const result = resultText(await executeCommand({ member_id: member.id, command: `echo {{secret.${name}}}`, long_running: true, timeout_s: 5 } as any));
    expect(result).toContain('Task launched');

    const launch = mockExecCommand.mock.calls[0][0] as string;
    // The member's bash names its own Git root and executable for the launcher.
    expect(launch).toMatch(/^FLEET_TASK_GIT_ROOT="\$\(cygpath -w \/ 2>\/dev\/null\)" FLEET_TASK_BASH="\$\(cygpath -w "\$BASH" 2>\/dev\/null\)" powershell -EncodedCommand /);
    expect(decodeLaunch(launch)).toContain('-BashExe ""$bashExe""');

    const runPs1 = runPs1Of(launch);
    expect(runPs1).toContain('& $BashExe --noprofile --norc ($MainFile');
    expect(runPs1).not.toContain('Invoke-Expression $MainCmd');
    // The same payload plain execute_command builds: eval of the POSIX-escaped command.
    const main = mainCmdOf(runPs1);
    expect(main).toContain("eval 'echo '\\''" + escapeShellArgInner(escapeShellArgInner(FAKE)));
    expect(main).not.toMatch(/it''s/); // no PowerShell escaping
  });

  it.each(['pwsh7', 'powershell5', undefined])('windows + %s: the task still runs the command with Invoke-Expression', async (shell) => {
    const member = makeTestAgent({ os: 'windows', shell } as any);
    addAgent(member);
    await executeCommand({ member_id: member.id, command: `echo {{secret.${name}}}`, long_running: true, timeout_s: 5 } as any);
    const launch = mockExecCommand.mock.calls[0][0] as string;
    expect(launch.startsWith('powershell -EncodedCommand ')).toBe(true);
    const runPs1 = runPs1Of(launch);
    expect(runPs1).toContain('Invoke-Expression $MainCmd');
    expect(runPs1).not.toContain('& $BashExe');
    expect(mainCmdOf(runPs1)).toContain("it''s");
  });

  it('a failed launch whose error carries the escaped value returns it redacted', async () => {
    const member = makeTestAgent({ os: 'windows', shell: 'gitbash' } as any);
    addAgent(member);
    mockExecCommand.mockRejectedValueOnce(new Error(`relayed: syntax error near ${escapeShellArgInner(FAKE)}`));
    const result = await executeCommand({ member_id: member.id, command: `echo {{secret.${name}}}`, long_running: true, timeout_s: 5 } as any);
    const text = JSON.stringify(result);
    expect(text).not.toContain(MARK);
    expect(text).toContain('[REDACTED]');
  });

  it('a plain command whose transport error carries the value returns it redacted', async () => {
    const member = makeTestAgent({ os: 'linux' });
    addAgent(member);
    mockExecCommand.mockReset();
    mockExecCommand.mockRejectedValue(new Error(`relayed command failed: bash: line 1: ${escapeShellArgInner(FAKE)}: command not found`));
    const result = await executeCommand({ member_id: member.id, command: `{{secret.${name}}}`, timeout_s: 5 } as any);
    const text = JSON.stringify(result);
    expect(text).not.toContain(MARK);
    expect(text).toContain('[REDACTED]');
  });

  it('no stored state holds the value after a launch: data dir, temp HOME/APPDATA/LOCALAPPDATA', async () => {
    const member = makeTestAgent({ os: 'windows', shell: 'gitbash' } as any);
    addAgent(member);
    // Only files this test wrote or changed are scanned (the data dir is shared by the run).
    const startedAt = Date.now() - 1000;
    await executeCommand({ member_id: member.id, command: `echo {{secret.${name}}}`, long_running: true, timeout_s: 5 } as any);
    // The data dir is the per-run sandbox; the others only when they are temp dirs.
    const tmp = path.resolve(os.tmpdir()).toLowerCase();
    const underTmp = (r: string) => path.resolve(r).toLowerCase().startsWith(tmp);
    const dataDir = process.env.APRA_FLEET_DATA_DIR!;
    expect(dataDir && fs.existsSync(dataDir)).toBeTruthy();
    const roots = [dataDir, ...[process.env.APPDATA, process.env.LOCALAPPDATA, os.homedir()]
      .filter((r): r is string => !!r && fs.existsSync(r) && underTmp(r))];
    const hits: string[] = [];
    const walk = (dir: string, depth: number) => {
      if (depth > 6) return;
      for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
        const p = path.join(dir, e.name);
        if (e.isDirectory()) { if (e.name !== 'node_modules') walk(p, depth + 1); continue; }
        if (!e.isFile()) continue;
        const st = fs.statSync(p);
        if (st.size > 5_000_000 || st.mtimeMs < startedAt) continue;
        const body = fs.readFileSync(p, 'utf-8');
        if (body.includes(MARK)) hits.push(p);
      }
    };
    for (const r of roots) walk(r, 0);
    expect(hits).toEqual([]);
  });
});

describe('knownSecretForms', () => {
  it('includes the raw value and the POSIX- and PowerShell-escaped forms', () => {
    const forms = knownSecretForms([FAKE]);
    for (const f of WRAPPER_FORMS) expect(forms).toContain(f);
  });
});

describe('monitor_task logTail', () => {
  beforeEach(() => {
    backupAndResetRegistry();
    mockExecCommand.mockReset();
  });
  afterEach(() => restoreRegistry());

  it('redacts the shell-escaped form a parse error echoes, not only the raw value', async () => {
    const member = makeTestAgent({ os: 'windows', shell: 'gitbash' } as any);
    addAgent(member);
    const taskId = 'task-leak' + Date.now().toString(36);
    registerTaskCredentials(taskId, [{ name: 'X', plaintext: FAKE }]);
    const echoed = `At line:1 char:6\n+ echo '${escapeShellArgInner(FAKE)}'\nUnexpected token`;
    mockExecCommand.mockImplementation(async (cmd: string) => {
      const s = decodeLaunch(cmd);
      if (s.includes('task.log')) return { stdout: echoed, stderr: '', code: 0 };
      if (s.includes('status.json')) return { stdout: '{"status":"failed","exitCode":1}', stderr: '', code: 0 };
      return { stdout: 'dead', stderr: '', code: 0 };
    });
    const out = JSON.parse(await monitorTask({ member_id: member.id, task_id: taskId } as any));
    expect(out.logTail).toContain('[REDACTED]');
    expect(out.logTail).not.toContain(MARK);
  });

  it.each([['completed', 0, false], ['failed', 1, true], ['running', null, true]] as const)('pieces of a value in the log of a %s task', async (status, exitCode, masked) => {
    const member = makeTestAgent({ os: 'windows', shell: 'gitbash' } as any);
    addAgent(member);
    const taskId = `task-piece-${status}`;
    // Fixed: a random value can have a plain number or word of 8 at the edge of the piece, which is not masked.
    const value = 'a1b2c3d4e5f60718293a4b5c6d7e8f90';
    registerTaskCredentials(taskId, [{ name: 'X', plaintext: value }]);
    mockExecCommand.mockImplementation(async (cmd: string) => {
      const s = decodeLaunch(cmd);
      if (s.includes('task.log')) return { stdout: `id ${value.slice(2, 16)}`, stderr: '', code: 0 };
      if (s.includes('status.json')) return { stdout: JSON.stringify({ status, exitCode }), stderr: '', code: 0 };
      return { stdout: 'alive', stderr: '', code: 0 };
    });
    const out = JSON.parse(await monitorTask({ member_id: member.id, task_id: taskId } as any));
    expect(out.logTail).toBe(masked ? 'id [REDACTED]' : `id ${value.slice(2, 16)}`);
  });
});

// ---------------------------------------------------------------------------
// Live wrapper runs: the command echoes its own substituted value (a shell
// parse error quoting the line); task.log must hold it redacted.
// ---------------------------------------------------------------------------

const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'lr-leak-'));
afterAll(() => fs.rmSync(tmpRoot, { recursive: true, force: true }));

const hasPowerShell = process.platform === 'win32' && (() => {
  try { execSync('powershell -NoProfile -Command "$true"', { stdio: 'ignore' }); return true; } catch { return false; }
})();
const gitBash = process.platform === 'win32'
  ? (() => { try { return resolveGitBashPath(); } catch { return undefined; } })()
  : undefined;
const posixBash = process.platform === 'win32' ? gitBash : '/bin/bash';
// The forms execute_command hands the wrapper (knownSecretForms): spelled out
// here so these runs exercise the wrapper alone.
const WRAPPER_FORMS = [escapeShellArgInner(FAKE), FAKE.replace(/'/g, "''"), FAKE].sort((a, b) => b.length - a.length);

function runWindowsWrapper(taskId: string, command: string, commandShell: 'bash' | 'powershell', bashExe?: string) {
  const script = generateTaskWrapperWindows({ taskId, command, maxRetries: 0, activityIntervalSec: 1, redactForms: WRAPPER_FORMS, commandShell });
  const scriptPath = path.join(tmpRoot, `${taskId}.ps1`);
  fs.writeFileSync(scriptPath, script);
  const taskDir = path.join(tmpRoot, taskId);
  fs.mkdirSync(taskDir, { recursive: true });
  try {
    execFileSync('powershell', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', scriptPath, '-TaskDir', taskDir, ...(bashExe ? ['-BashExe', bashExe] : [])], { stdio: 'ignore', timeout: 60_000 });
  } catch { /* nonzero exit expected */ }
  const raw = fs.readFileSync(path.join(taskDir, 'task.log'));
  const log = raw[0] === 0xff && raw[1] === 0xfe ? raw.toString('utf16le') : raw.toString('utf-8');
  const status = fs.readFileSync(path.join(taskDir, 'status.json'), 'utf-8');
  return { log, status, files: fs.readdirSync(taskDir) };
}

describe.runIf(hasPowerShell && !!gitBash)('live: Windows wrapper, gitbash member', () => {
  it('runs the command under bash and redacts the echoed value in task.log', () => {
    // A bash syntax error quotes the offending line, value included.
    const cmd = `echo '${escapeShellArgInner(FAKE)}' )`;
    const r = runWindowsWrapper('task-lrgb' + Date.now().toString(36), cmd, 'bash', gitBash);
    expect(r.log).toMatch(/syntax error/);
    expect(r.log).toContain('[REDACTED]');
    expect(r.log).not.toContain(MARK);
    expect(JSON.parse(r.status).status).toBe('failed');
    expect(r.status).not.toContain(MARK);
    expect(r.files).not.toContain('main.cmd');
    expect(r.files).not.toContain('run.ps1');
  }, 60_000);

  it('a bash command exits with its own code and its output is logged', () => {
    const r = runWindowsWrapper('task-lrgo' + Date.now().toString(36), 'echo "posix $((6*7))"; exit 4', 'bash', gitBash);
    expect(r.log).toContain('posix 42');
    expect(JSON.parse(r.status).exitCode).toBe(4);
  }, 60_000);
});

describe.runIf(hasPowerShell)('live: Windows wrapper, PowerShell member', () => {
  it('a parse error does not quote the command line into task.log', () => {
    const cmd = `echo '${FAKE.replace(/'/g, "''")}' (`;
    const r = runWindowsWrapper('task-lrps' + Date.now().toString(36), cmd, 'powershell');
    expect(r.log).toMatch(/parse error at line 1/);
    expect(r.log).not.toContain(MARK);
    expect(JSON.parse(r.status).status).toBe('failed');
  }, 60_000);

  it('output that prints the value is redacted', () => {
    const cmd = `Write-Output 'value=${FAKE.replace(/'/g, "''")}'`;
    const r = runWindowsWrapper('task-lrpo' + Date.now().toString(36), cmd, 'powershell');
    expect(r.log).toContain('value=[REDACTED]');
    expect(r.log).not.toContain(MARK);
    expect(JSON.parse(r.status).status).toBe('completed');
  }, 60_000);
});

describe.runIf(!!posixBash)('live: POSIX wrapper', () => {
  it('redacts the echoed value in task.log; status.json and the task folder keep no copy', () => {
    const home = fs.mkdtempSync(path.join(tmpRoot, 'home-'));
    const taskId = 'task-lrpx' + Date.now().toString(36);
    const script = generateTaskWrapper({
      taskId,
      command: `echo 'v=${escapeShellArgInner(FAKE)}'; echo '${escapeShellArgInner(FAKE)}' )`,
      maxRetries: 0,
      activityIntervalSec: 1,
      redactForms: WRAPPER_FORMS,
    });
    const scriptPath = path.join(tmpRoot, `${taskId}.sh`);
    fs.writeFileSync(scriptPath, script);
    try {
      execFileSync(posixBash!, [scriptPath.replace(/\\/g, '/')], { stdio: 'ignore', timeout: 60_000, env: { ...process.env, HOME: home.replace(/\\/g, '/') } });
    } catch { /* nonzero exit expected */ }
    const taskDir = path.join(home, '.fleet-tasks', taskId);
    const log = fs.readFileSync(path.join(taskDir, 'task.log'), 'utf-8');
    expect(log).toContain('v=[REDACTED]');
    expect(log).toMatch(/syntax error/);
    expect(log).not.toContain(MARK);
    const status = fs.readFileSync(path.join(taskDir, 'status.json'), 'utf-8');
    expect(JSON.parse(status).status).toBe('failed');
    for (const f of fs.readdirSync(taskDir)) {
      expect(fs.readFileSync(path.join(taskDir, f), 'utf-8')).not.toContain(MARK);
    }
  }, 60_000);
});
