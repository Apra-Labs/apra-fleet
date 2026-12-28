/**
 * Shared test helpers for registry-backed tests.
 * Eliminates duplicated makeAgent/beforeEach/afterEach patterns.
 */
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import type { Agent, SSHExecResult } from '../src/types.js';
import { serverVersion } from '../src/version.js';
import { MEMBER_SECRET_HEADER, getOrCreateMemberAccessSecret } from '../src/services/member-access-secret.js';

/**
 * Decode a `powershell -EncodedCommand <base64>` string back to the underlying
 * script so a test can assert on its content. wrapPowerShellEncoded()
 * (src/os/windows.ts) base64/utf16le-encodes PowerShell scripts to survive
 * re-tokenization by an intermediate shell; returns `cmd` unchanged if it is
 * not an -EncodedCommand-wrapped string (e.g. a POSIX command).
 */
export function decodePowerShellEncodedCommand(cmd: string): string {
  const m = cmd.match(/-EncodedCommand (\S+)/);
  if (!m) {
    // POSIX member commands travel as s=$(echo <b64> | base64 -d) && eval "$s".
    const p = cmd.match(/^s=\$\(echo ([A-Za-z0-9+/=]+) \| base64 -d\) && eval "\$s"$/);
    return p ? Buffer.from(p[1], 'base64').toString('utf8') : cmd;
  }
  return Buffer.from(m[1], 'base64').toString('utf16le');
}

/**
 * A strategy.execCommand implementation that simulates a real member filesystem
 * for the config files compose_permissions delivers.
 *
 * compose_permissions now reads every config file back after writing it and
 * fails loudly if the intended content did not land (apra-fleet-k4sc). Tests
 * that drive the REAL compose_permissions (e.g. via register_member) through a
 * generic `execCommand` stub used to pass only because the write was a silent
 * no-op; with verification in place they must serve a written file back on read.
 *
 * This handler records what a write persists (POSIX heredoc or Windows
 * WriteAllText) and returns it on the matching read (cat / Get-Content). Any
 * other command returns `defaultStdout` (default 'Linux', matching the OS-detect
 * stub these tests already relied on) with exit code 0.
 */
export function makeConfigAwareExec(defaultStdout = 'Linux'): (cmd: string, ...rest: unknown[]) => Promise<SSHExecResult> {
  const files = new Map<string, string>();
  return async (cmd: string): Promise<SSHExecResult> => {
    // POSIX write (heredoc)
    let m = cmd.match(/^cat > (.+?) << 'FLEET_PERMS_EOF'\n([\s\S]*)\nFLEET_PERMS_EOF$/);
    if (m) { files.set(m[1], m[2]); return { stdout: '', stderr: '', code: 0 }; }
    // Windows write (WriteAllText); PowerShell single-quote escaping doubles quotes
    m = cmd.match(/\[System\.IO\.File\]::WriteAllText\("(.+?)", '([\s\S]*)', \(New-Object System\.Text\.UTF8Encoding\(\$false\)\)\)/);
    if (m) { files.set(m[1], m[2].replace(/''/g, "'")); return { stdout: '', stderr: '', code: 0 }; }
    // POSIX read (cat <path> 2>/dev/null ...) -- merge-read and read-back
    m = cmd.match(/^cat (.+?) 2>\/dev\/null/) ?? cmd.match(/^if test -e (".+?"); then cat \1; fi$/);
    if (m) { return { stdout: files.get(m[1]) ?? '', stderr: '', code: 0 }; }
    // Windows read (Get-Content -Raw "<path>" ...)
    m = cmd.match(/Get-Content -Raw (?:-LiteralPath )?"(.+?)"/);
    if (m) { return { stdout: files.get(m[1]) ?? '', stderr: '', code: 0 }; }
    // Member home-directory probe (src/services/member-home.ts) -- compose
    // writes the per-folder member MCP entry under the member's home.
    if (cmd === 'printf \'%s\' "$HOME"') return { stdout: '/home/testuser', stderr: '', code: 0 };
    // git exclude lookup: the simulated work folder is not a git repository.
    if (cmd.startsWith('git -C ')) return { stdout: '', stderr: 'fatal: not a git repository', code: 128 };
    // OS detection, CLI checks, mkdir, ls, workspace-trust, everything else
    return { stdout: defaultStdout, stderr: '', code: 0 };
  };
}

/**
 * Windows: the accounts with rights on a file that are neither this user, nor
 * SYSTEM, nor the Administrators, by SID. Those two are set by Windows itself
 * on a new file in a folder that passes no rights on. S-1-5-5-*: this login session.
 */
export function otherAccountsOn(file: string): string[] {
  const out = execFileSync('powershell', ['-NoProfile', '-NonInteractive', '-Command',
    `$s=[Security.Principal.SecurityIdentifier]; [Security.Principal.WindowsIdentity]::GetCurrent().User.Value; [IO.File]::GetAccessControl('${file.replace(/'/g, "''")}').GetAccessRules($true,$true,$s) | % { $_.IdentityReference.Value }`], { encoding: 'utf-8' });
  const [me, ...sids] = out.trim().split(/\r?\n/);
  if (!sids.includes(me)) throw new Error('this user has no rights on the file');
  return sids.filter((s) => s !== me && s !== 'S-1-5-18' && s !== 'S-1-5-32-544' && !s.startsWith('S-1-5-5-'));
}

export const FLEET_DIR = process.env.APRA_FLEET_DATA_DIR ?? path.join(os.tmpdir(), 'apra-fleet-test-data');
export const REGISTRY_PATH = path.join(FLEET_DIR, 'registry.json');

let backupContent: string | null = null;

/**
 * executeCommand() can return either a plain string or { text, structuredContent }
 * (see ExecuteCommandResult in src/tools/execute-command.ts). Tests that only care
 * about the human-readable display text should normalize through this helper
 * rather than asserting on the raw return value directly.
 */
export function resultText(result: string | { text: string; structuredContent?: unknown }): string {
  return typeof result === 'string' ? result : result.text;
}

/**
 * Create a test agent with sensible defaults and optional overrides.
 * Works for both remote and local agent tests.
 */
export function makeTestAgent(overrides: Partial<Agent> = {}): Agent {
  return {
    id: `test-${Date.now()}-${Math.random().toString(36).slice(2)}`,
    friendlyName: 'test-agent',
    agentType: 'remote',
    host: '192.168.1.100',
    port: 22,
    username: 'testuser',
    authType: 'password',
    encryptedPassword: 'fake-encrypted',
    workFolder: '/home/testuser/project',
    createdAt: new Date().toISOString(),
    // A seeded sessionId counts as recorded by THIS build, so resume=true
    // resumes it (a different/missing stamp starts fresh; see execute-prompt).
    ...(overrides.sessionId !== undefined && !('sessionServerVersion' in overrides) ? { sessionServerVersion: serverVersion } : {}),
    ...overrides,
  };
}

/**
 * Create a local test agent with sensible defaults.
 */
export function makeTestLocalAgent(overrides: Partial<Agent> = {}): Agent {
  return makeTestAgent({
    agentType: 'local',
    host: undefined,
    port: undefined,
    username: undefined,
    authType: undefined,
    encryptedPassword: undefined,
    // Random suffix: test files run in parallel and share the run's temp dir.
    workFolder: path.join(os.tmpdir(), `fleet-test-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`),
    os: process.platform === 'win32' ? 'windows' : process.platform === 'darwin' ? 'macos' : 'linux',
    ...overrides,
  });
}

/**
 * Back up the existing registry and reset to empty.
 * Call in beforeEach.
 */
export function backupAndResetRegistry(): void {
  if (fs.existsSync(REGISTRY_PATH)) {
    backupContent = fs.readFileSync(REGISTRY_PATH, 'utf-8');
  }
  if (!fs.existsSync(FLEET_DIR)) {
    fs.mkdirSync(FLEET_DIR, { recursive: true });
  }
  fs.writeFileSync(REGISTRY_PATH, JSON.stringify({ version: '1.0', agents: [] }, null, 2));
  clearPermissionLedgers();
}

/** compose_permissions keeps a default per-member ledger in the data dir,
 *  keyed by member name: clear it so no test inherits another's grants. */
function clearPermissionLedgers(): void {
  fs.rmSync(path.join(FLEET_DIR, 'permission-ledgers'), { recursive: true, force: true });
}

/**
 * Restore the registry from backup.
 * Call in afterEach.
 */
export function restoreRegistry(): void {
  if (backupContent !== null) {
    fs.writeFileSync(REGISTRY_PATH, backupContent);
    backupContent = null;
  } else if (fs.existsSync(REGISTRY_PATH)) {
    fs.writeFileSync(REGISTRY_PATH, JSON.stringify({ version: '1.0', agents: [] }, null, 2));
  }
  clearPermissionLedgers();
}

/**
 * Headers a test client sends so this install's server accepts its `?member=`
 * session: the member access secret of the test data dir (the same file the
 * in-process server checks; created when missing).
 */
export function memberSecretHeaders(): Record<string, string> {
  return { [MEMBER_SECRET_HEADER]: getOrCreateMemberAccessSecret() };
}

/** `requestInit` for an SDK StreamableHTTPClientTransport carrying memberSecretHeaders. */
export function memberSecretRequestInit(): { headers: Record<string, string> } {
  return { headers: memberSecretHeaders() };
}

/**
 * For a stand-in member: the token in the command that writes a git sign-in
 * file on a POSIX member (gitCredentialHelperWrite), undefined for any other
 * command. Only for tokens without a single quote.
 */
export function tokenInSignInWrite(cmd: string): string | undefined {
  return /'password=([^']*)'/.exec(cmd)?.[1];
}
