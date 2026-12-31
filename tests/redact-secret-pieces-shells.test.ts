import { execFile, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { generateTaskWrapperWindows } from '../src/services/cloud/task-wrapper.js';
import { credentialDelete, credentialSet } from '../src/services/credential-store.js';
import { addAgent } from '../src/services/registry.js';
import { executeCommand, type ExecuteCommandResult } from '../src/tools/execute-command.js';
import { backupAndResetRegistry, makeTestAgent, restoreRegistry } from './test-helpers.js';
import { knownSecretForms, redactSecretValues, secretPieceSpellings } from '../src/utils/redact-known-secrets.js';
import { escapePowerShellArg, escapeShellArg } from '../src/utils/shell-escape.js';
import { longestPiece, REDACTED as M, MADE_UP_TOKEN as TOKEN } from './helpers/secret-pieces.js';

const clean = (text: string, ...secrets: string[]) => redactSecretValues(text, secrets, M);
const has = (exe: string) => spawnSync(exe, exe === 'bash' ? ['-c', 'exit 0'] : ['-NoProfile', '-Command', 'exit 0'], { stdio: 'ignore' }).status === 0;

// The reported case: a failing NAME='<placeholder>' cmd, whose error repeats the command.
describe('a real shell error that repeats the command', () => {
  const outputs = (exe: string, args: (cmd: string) => string[], quote: (v: string) => string): Promise<string[]> => {
    const q = quote(TOKEN);
    const pad = 'x'.repeat(60);
    return Promise.all([
      `RPORT_TOKEN='${q}' "C:\\none\\${pad}.exe" list`,
      `$a = 1; $b = 2; RPORT_TOKEN='${q}' "C:\\none\\${pad}.exe" list --server ${pad}`,
      `RPORT_TOKEN=${q} no-such-command-${pad}`,
      `no-such-command-${pad} ${q}`,
      `foo ( ${q} "${pad}"`,
      `Get-Item -Path ${q} -NoSuch ${q}`,
      `Get-Item ${q}`,
    ].map((cmd) => new Promise<string>((done) => {
      execFile(exe, args(cmd), { encoding: 'utf-8' }, (_err, stdout, stderr) => done(`${stdout}\n${stderr}`));
    })));
  };

  for (const exe of ['powershell', 'pwsh']) {
    const there = has(exe);
    it.runIf(there)(`${exe}: no useful piece is left`, async () => {
      const encoded = (cmd: string) => ['-NoProfile', '-EncodedCommand', Buffer.from(cmd, 'utf16le').toString('base64')];
      const quietly = (cmd: string) => ['-NoProfile', '-Command', `$ErrorView = 'CategoryView'; if ($PSStyle) { $PSStyle.OutputRendering = 'PlainText' }; ${cmd}`];
      const raw = [
        ...await outputs(exe, cmd => ['-NoProfile', '-Command', cmd], escapePowerShellArg),
        ...await outputs(exe, encoded, escapePowerShellArg),
        ...await outputs(exe, quietly, escapePowerShellArg),
      ];
      expect(raw.some(t => longestPiece(t, TOKEN) >= 8)).toBe(true); // the shell did repeat it
      for (const text of raw) expect(longestPiece(clean(text, TOKEN), TOKEN), clean(text, TOKEN)).toBeLessThan(5);
    }, 120_000);
  }

  it.runIf(has('bash'))('bash: no useful piece is left', async () => {
    for (const text of await outputs('bash', cmd => ['-c', cmd], escapeShellArg)) {
      expect(longestPiece(clean(text, TOKEN), TOKEN), clean(text, TOKEN)).toBeLessThan(5);
    }
  }, 60_000);
});

describe.runIf(process.platform === 'win32')('through the tools on a real Windows member', () => {
  let dir: string;
  beforeEach(() => {
    backupAndResetRegistry();
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fleet-pieces-'));
    credentialSet('PIECES_TOKEN', TOKEN, false, 'allow');
  });
  afterEach(() => {
    credentialDelete('PIECES_TOKEN');
    restoreRegistry();
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  });

  it.each(['powershell5', 'pwsh7', 'gitbash'] as const)("execute_command: a failing NAME='<placeholder>' cmd (%s)", async (shell) => {
    if (shell === 'pwsh7' && !has('pwsh')) return;
    const m = makeTestAgent({ friendlyName: `pieces-${shell}`, agentType: 'local', os: 'windows', shell, workFolder: dir });
    addAgent(m);
    const r = await executeCommand({ member_id: m.id, command: `RPORT_TOKEN='{{secret.PIECES_TOKEN}}' "C:\\none\\rport.exe" list --server main`, timeout_s: 60 }) as ExecuteCommandResult;
    expect(r.structuredContent?.exitCode).not.toBe(0);
    expect(r.structuredContent?.stderr).toMatch(/rport\.exe|is\s+not\s+recognized/);
    expect(longestPiece(JSON.stringify(r), TOKEN), JSON.stringify(r)).toBeLessThan(5);
  }, 90_000);

  it.each(['powershell', 'pwsh'])('the background task log never holds a piece (%s)', async (exe) => {
    if (!has(exe)) return;
    const q = escapePowerShellArg(TOKEN);
    const script = (command: string) => generateTaskWrapperWindows({ taskId: 'task-pieces', command, maxRetries: 0, activityIntervalSec: 300, redactForms: knownSecretForms([TOKEN]), pieceForms: secretPieceSpellings(TOKEN) });
    const logs = await Promise.all([
      `RPORT_TOKEN='${q}' "C:\\none\\rport.exe" list`,
      `$ErrorActionPreference = 'Continue'; Get-Item ${q} 2>&1; Write-Output 'after'`,
      `Write-Output (('x' * 100) + ${q} + ('y' * 100))`,
      `Write-Host (('x' * 100) + ${q} + ('y' * 100)); Write-Warning (('x' * 100) + ${q} + ('y' * 100))`,
      `[pscustomobject]@{ Token = ${q} + ('z' * 200); Other = 'b' * 200 } | Format-Table`,
      `throw 'cannot run X=${TOKEN.slice(0, 20)}'`,
    ].map((command, i) => new Promise<string>((done) => {
      const taskDir = path.join(dir, String(i));
      fs.mkdirSync(taskDir);
      fs.writeFileSync(path.join(taskDir, 'run.ps1'), script(command));
      execFile(exe, ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', path.join(taskDir, 'run.ps1'), '-TaskDir', taskDir], () => {
        const raw = fs.readFileSync(path.join(taskDir, 'task.log'));
        done(raw.toString(raw[0] === 0xff ? 'utf16le' : 'utf-8'));
      });
    })));
    for (const log of logs) expect(longestPiece(log, TOKEN), log).toBeLessThan(4);
    expect(logs[1]).toContain('Cannot find path');
    expect(logs[1]).toContain('after');
    expect(logs[4]).toContain('Token');
    expect(logs[5]).toContain(`X=${M}`);
    expect(logs[2].replace(/\s/g, '')).toContain(`x${M}y`);
  }, 90_000);
});
