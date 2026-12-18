/**
 * Pure helpers of the member-host harness (tests/integration/member-host):
 * the disposable opt-in refusal, the quote-led command cases and the sandbox
 * path / spawn-env resolution. Runs on any OS; no VM, no network, no ssh.
 */
import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DISPOSABLE_FLAG, DISPOSABLE_PS_SWITCH, disposableRefusal } from './integration/member-host/lib/opt-in.mjs';
import { QUOTE_LED_CASES, LONG_COMMAND_CASES, longCommand, verifyEcho, gitBashPath, memberWorkFolder } from './integration/member-host/lib/commands.mjs';
import { PASSES } from './integration/member-host/lib/scenarios.mjs';
import { GITBASH_INLINE_COMMAND_MAX_BYTES } from '../src/services/gitbash-command-delivery.js';
import { spawnSync } from 'node:child_process';
import { assertInside, isInside, resolveSandbox, sandboxEnv, ORCHESTRATOR_PORT } from './integration/member-host/lib/sandbox.mjs';
import { toolResult, execOutcome } from './integration/member-host/lib/mcp-result.mjs';
import { wrapPosixEncoded } from '../src/services/member-fleet-install.js';

const HARNESS = path.join(__dirname, 'integration', 'member-host');

describe('member-host opt-in refusal', () => {
  const ok = { env: { CI: 'true' }, optInFlag: true, platform: 'win32', needWindows: true };

  it('allows only CI=true AND the explicit flag', () => {
    expect(disposableRefusal(ok)).toBeNull();
  });

  it('refuses loudly without the flag, without CI=true, or without both', () => {
    expect(disposableRefusal({ ...ok, optInFlag: false })).toMatch(/^REFUSED:.*--i-am-disposable was not passed/);
    expect(disposableRefusal({ ...ok, env: {} })).toMatch(/^REFUSED:.*env CI is not "true"/);
    const both = disposableRefusal({ env: {}, optInFlag: false })!;
    expect(both).toMatch(/env CI is not "true"; --i-am-disposable was not passed/);
    expect(disposableRefusal({ ...ok, env: { CI: '1' } })).toMatch(/^REFUSED:/);
  });

  it('the OpenSSH + Git Bash setup is Windows-only', () => {
    expect(disposableRefusal({ ...ok, platform: 'linux' })).toMatch(/Windows setup/);
    expect(disposableRefusal({ env: { CI: 'true' }, optInFlag: true, platform: 'linux', needWindows: false })).toBeNull();
  });

  it('the setup script mirrors the refusal: exits 2 unless -IAmDisposable AND CI=true', () => {
    const ps = fs.readFileSync(path.join(HARNESS, 'setup-openssh-gitbash.ps1'), 'utf8');
    expect(DISPOSABLE_PS_SWITCH).toBe('-IAmDisposable');
    expect(ps).toMatch(/\[switch\]\$IAmDisposable/);
    expect(ps).toMatch(/if \(-not \$IAmDisposable -or \$env:CI -ne 'true'\)/);
    // the refusal branch exits non-zero before any system change
    const refuseAt = ps.indexOf("exit 2");
    expect(refuseAt).toBeGreaterThan(0);
    for (const change of ['Add-WindowsCapability', 'New-LocalUser', 'ssh-keygen', 'Start-Service']) {
      expect(ps.indexOf(change)).toBeGreaterThan(refuseAt);
    }
  });

  it('the setup script never touches real credentials: key is generated per run in the temp dir', () => {
    const ps = fs.readFileSync(path.join(HARNESS, 'setup-openssh-gitbash.ps1'), 'utf8');
    expect(ps).toMatch(/RUNNER_TEMP/);
    expect(ps).toMatch(/ssh-keygen -q -t ed25519/);
    expect(ps).toMatch(/from=`"127\.0\.0\.1,::1`"/); // authorized for localhost only
    expect(ps).not.toMatch(/\.ssh[\\/]id_|GITHUB_TOKEN|\$env:.*(TOKEN|SECRET)/);
    expect(/[^\x00-\x7f]/.test(ps)).toBe(false);
  });

  it('the setup script never assigns the read-only HOME automatic variable (names are case-insensitive)', () => {
    const ps = fs.readFileSync(path.join(HARNESS, 'setup-openssh-gitbash.ps1'), 'utf8');
    const code = ps.split(/\r?\n/).filter((l) => !/^\s*#/.test(l)).join('\n');
    expect(code).not.toMatch(/\$home\s*=/i);
    expect(code).not.toMatch(/\$home\b(?!\w)/i);
    expect(code).toMatch(/\$memberHome = \(Get-ItemProperty -Path "HKLM:\\SOFTWARE\\Microsoft\\Windows NT\\CurrentVersion\\ProfileList\\\$sid"\)\.ProfileImagePath/);
  });

  it('the setup script creates the profile through the profile service before writing authorized_keys', () => {
    const ps = fs.readFileSync(path.join(HARNESS, 'setup-openssh-gitbash.ps1'), 'utf8');
    const create = ps.indexOf('::CreateProfile(');
    const sshDir = ps.indexOf("New-Item -ItemType Directory -Force -Path (Join-Path $memberHome '.ssh')");
    expect(create).toBeGreaterThan(0);
    expect(sshDir).toBeGreaterThan(create);
    expect(ps).not.toMatch(/Join-Path 'C:\\Users' \$MemberUser/);
    expect(ps).toMatch(/home = \$memberHome/);
  });

  it('the setup script passes a real empty passphrase and proves the key opens without one', () => {
    const ps = fs.readFileSync(path.join(HARNESS, 'setup-openssh-gitbash.ps1'), 'utf8');
    expect(ps).not.toMatch(/-N '""'/);
    expect(ps).toMatch(/\$emptyArg = if \(\$PSVersionTable\.PSVersion -ge \[version\]'7\.3'\) \{ '' \} else \{ '""' \}/);
    expect(ps).toMatch(/ssh-keygen -q -t ed25519 -N \$emptyArg -f \$key/);
    const verify = ps.indexOf('ssh-keygen -y -P $emptyArg -f $key');
    expect(verify).toBeGreaterThan(ps.indexOf('ssh-keygen -q -t ed25519'));
    expect(verify).toBeLessThan(ps.indexOf('$authLine ='));
  });

  const pwsh = (() => { const r = spawnSync('pwsh', ['-NoProfile', '-Command', 'exit 0']); return !r.error && r.status === 0; })();

  // Explicit timeout: two cold pwsh starts, 1.7-1.8 s in parallel on the 4-core macOS Intel CI runner, over 5 s once there under parallel load. Nothing here is timed: the 5 s default only bounded pwsh start-up.
  it.skipIf(!pwsh)('pwsh: the setup script parses and, without the opt-in, exits 2 before any change', { timeout: 20_000 }, () => {
    const script = path.join(HARNESS, 'setup-openssh-gitbash.ps1');
    const parse = spawnSync('pwsh', ['-NoProfile', '-Command',
      `$e = $null; [System.Management.Automation.Language.Parser]::ParseFile('${script.replace(/'/g, "''")}', [ref]$null, [ref]$e) | Out-Null; exit $e.Count`]);
    expect(parse.status).toBe(0);
    const env = { ...process.env };
    delete env.CI;
    const r = spawnSync('pwsh', ['-NoProfile', '-File', script], { env, encoding: 'utf8' });
    expect(r.status).toBe(2);
    expect(r.stderr).toMatch(/^REFUSED:/m);
  });

  it('keeps the flag spelling shared with the fresh-install harness', () => {
    expect(DISPOSABLE_FLAG).toBe('--i-am-disposable');
  });
});

describe('member-host work folder', () => {
  it('names the registry profile folder in Git Bash form', () => {
    expect(gitBashPath('C:\\Users\\fleetmember')).toBe('/c/Users/fleetmember');
    expect(gitBashPath('D:\\profiles\\fleetmember.HOST\\')).toBe('/d/profiles/fleetmember.HOST');
    expect(memberWorkFolder({ user: 'fleetmember', home: 'C:\\Users\\fleetmember.WIN-1' })).toBe('/c/Users/fleetmember.WIN-1/work');
    expect(memberWorkFolder({ user: 'fleetmember' })).toBe('/c/Users/fleetmember/work');
  });

  it('run.mjs registers the member with that work folder, not a hard-coded C:\\Users path', () => {
    const run = fs.readFileSync(path.join(HARNESS, 'run.mjs'), 'utf8');
    expect(run).toMatch(/work_folder: memberWorkFolder\(info\)/);
    expect(run).not.toMatch(/'\/c\/Users\/' \+ info\.user/);
  });
});

describe('member-host quote-led command cases', () => {
  it('has a case starting with a single-quoted path and one with embedded double quotes', () => {
    const [single, dbl] = QUOTE_LED_CASES;
    expect(single.command.startsWith("'")).toBe(true);
    expect(dbl.command.startsWith('"')).toBe(true);
    expect(dbl.command).toContain('\\"');
  });

  it('every case begins with a quote (the shape sshd + Git Bash mangled)', () => {
    for (const c of QUOTE_LED_CASES) expect(/^['"]/.test(c.command), c.id).toBe(true);
  });

  it('verifyEcho compares the exact argv echo and ignores only trailing newlines / CR', () => {
    const c = QUOTE_LED_CASES[0];
    expect(verifyEcho(c, `${c.expected}\r\n`).ok).toBe(true);
    expect(verifyEcho(c, c.expected).ok).toBe(true);
    expect(verifyEcho(c, 'alpha|beta|gamma').ok).toBe(false); // lost the space inside 'be ta'
    expect(verifyEcho(c, '').ok).toBe(false);                // the bare binary ran: no argv
    expect(verifyEcho(QUOTE_LED_CASES[1], 'a quoted b|c').ok).toBe(false); // embedded quotes stripped
    expect(verifyEcho(QUOTE_LED_CASES[1], QUOTE_LED_CASES[1].expected).ok).toBe(true);
  });

  it('the commands travel base64 + eval: the wrapped form starts with no quote and carries none of the payload quotes', () => {
    for (const c of QUOTE_LED_CASES) {
      const wrapped = wrapPosixEncoded(c.command);
      expect(wrapped.startsWith('s=$(echo ')).toBe(true);
      expect(wrapped).not.toContain("'");
      const b64 = /echo ([A-Za-z0-9+/=]+) \|/.exec(wrapped)![1];
      expect(Buffer.from(b64, 'base64').toString('utf8')).toBe(c.command);
    }
  });
});

describe('member-host long command cases', () => {
  const byId = (id: string) => LONG_COMMAND_CASES.find((c: { id: string }) => c.id === id)!;

  it('has a ~6KB and a ~12KB case, ASCII only', () => {
    expect(byId('long-6kb').command.length).toBe(6 * 1024);
    expect(byId('long-12kb').command.length).toBe(12 * 1024);
    for (const c of LONG_COMMAND_CASES) expect(/^[ -~]*$/.test(c.command), c.id).toBe(true);
  });

  it('the 12KB case holds one double-quoted string that opens before and closes after byte 8192', () => {
    const { command, quoteOpen, quoteClose } = longCommand(12 * 1024);
    expect(command[quoteOpen]).toBe('"');
    expect(command[quoteClose]).toBe('"');
    expect(quoteOpen).toBeLessThan(8192);
    expect(quoteClose).toBeGreaterThan(8192);
    // Nothing inside the quotes that bash would expand or end the string on.
    expect(/["$`\\]/.test(command.slice(quoteOpen + 1, quoteClose))).toBe(false);
  });

  it('both cases, once base64 + eval wrapped, exceed the inline limit, so they take the stdin route', () => {
    for (const c of LONG_COMMAND_CASES) {
      expect(Buffer.byteLength(wrapPosixEncoded(c.command), 'utf8'), c.id).toBeGreaterThan(GITBASH_INLINE_COMMAND_MAX_BYTES);
    }
  });

  it('expected is "<length> <sha256>"; verifyEcho rejects a truncated payload', () => {
    for (const c of LONG_COMMAND_CASES) {
      expect(c.expected).toMatch(/^\d+ [0-9a-f]{64}$/);
      expect(verifyEcho(c, `${c.expected}\r\n`).ok).toBe(true);
      // A payload cut short reports another length and hash.
      expect(verifyEcho(c, `${Number(c.expected.split(' ')[0]) - 1} ${c.expected.split(' ')[1]}`).ok).toBe(false);
      expect(verifyEcho(c, '').ok).toBe(false);
      expect(c.label).not.toContain(c.command.slice(0, 40));
    }
  });

  it('are required steps of the Q pass', () => {
    const q = PASSES.find((p: { id: string }) => p.id === 'Q')!;
    const ids = q.steps.map((s: { id: string }) => s.id);
    expect(ids).toEqual(expect.arrayContaining(['q-long-6kb', 'q-long-12kb']));
  });

  const bash = (() => { const r = spawnSync('bash', ['-c', 'command -v sha256sum'], { encoding: 'utf8' }); return !r.error && r.status === 0; })();
  it.skipIf(!bash)('real bash prints exactly the expected line for each case', () => {
    for (const c of LONG_COMMAND_CASES) {
      const r = spawnSync('bash', ['-s'], { input: c.command, encoding: 'utf8' });
      expect(verifyEcho(c, r.stdout).ok, `${c.id}: ${r.stdout} ${r.stderr}`).toBe(true);
    }
  });
});

describe('member-host MCP result reading', () => {
  const display = { type: 'text', text: '<apra-fleet-display>\n Apra Fleet \n</apra-fleet-display>', annotations: { audience: ['user'], priority: 1 } };

  it('drops the user-only display block and reads the exit code and stdout from structuredContent', () => {
    const r = toolResult({ content: [display, { type: 'text', text: 'Exit code: 0\nalpha|be ta|gamma' }], structuredContent: { exitCode: 0, stdout: 'alpha|be ta|gamma', stderr: '' } });
    expect(r.text).toBe('Exit code: 0\nalpha|be ta|gamma');
    const e = execOutcome(r);
    expect(e).toEqual({ exitCode: 0, stdout: 'alpha|be ta|gamma', stderr: '', failure: null });
    expect(verifyEcho(QUOTE_LED_CASES[0], e.stdout).ok).toBe(true);
  });

  it('a nonzero exit is the command\'s exit code even though the MCP result is not isError', () => {
    const e = execOutcome(toolResult({ content: [{ type: 'text', text: 'Exit code: 1\n[stderr]\nE-PORT' }], structuredContent: { exitCode: 1, stdout: '', stderr: 'E-PORT' } }));
    expect(e.exitCode).toBe(1);
  });

  it('a command that never produced an exit code, or a result without structuredContent, is -1, never 0', () => {
    expect(execOutcome(toolResult({ content: [{ type: 'text', text: 'timed out' }], structuredContent: { exitCode: -1, stdout: '', stderr: 'x', isError: true, reason: 'timeout' } })))
      .toMatchObject({ exitCode: -1, failure: 'timeout' });
    expect(execOutcome(toolResult({ content: [{ type: 'text', text: 'Exit code: 0\nok' }] }))).toMatchObject({ exitCode: -1, failure: 'no-structured' });
  });
});

describe('member-host sandbox path resolution', () => {
  const root = path.join(os.tmpdir(), 'mh-test-root');
  const sb = resolveSandbox(root);

  it('every resolved path is inside the sandbox root', () => {
    for (const p of Object.values(sb)) expect(isInside(sb.root, p), p).toBe(true);
  });

  it('HOME, USERPROFILE and GIT_CONFIG_GLOBAL point inside the sandbox for the spawn env', () => {
    const env = sandboxEnv({ HOME: '/real/home', USERPROFILE: 'C:\\Users\\real', GIT_CONFIG_GLOBAL: '/real/.gitconfig', PATH: '/bin' }, sb);
    for (const k of ['HOME', 'USERPROFILE', 'GIT_CONFIG_GLOBAL', 'TMP', 'TEMP', 'TMPDIR', 'APRA_FLEET_DATA_DIR']) {
      expect(isInside(sb.root, env[k]), `${k}=${env[k]}`).toBe(true);
    }
    expect(env.PATH).toBe('/bin');
  });

  it('the orchestrator binds its own port, not the default 7523 the member user installs bind', () => {
    const env = sandboxEnv({}, sb);
    expect(env.APRA_FLEET_PORT).toBe(String(ORCHESTRATOR_PORT));
    expect(ORCHESTRATOR_PORT).not.toBe(7523);
  });

  it('assertInside refuses a path outside the sandbox, including .. escapes', () => {
    expect(() => assertInside(sb, sb.home, sb.out)).not.toThrow();
    expect(() => assertInside(sb, path.join(root, '..', 'elsewhere'))).toThrow(/outside the sandbox/);
    expect(() => assertInside(sb, path.join(sb.home, '..', '..', 'x'))).toThrow(/outside the sandbox/);
    expect(() => assertInside(sb, os.homedir())).toThrow(/outside the sandbox/);
  });

  it('the generated SSH key lives in the sandbox key dir, not under a real home', () => {
    expect(isInside(sb.keyDir, sb.keyPath)).toBe(true);
    expect(isInside(os.homedir(), sb.keyPath) && !isInside(sb.root, sb.keyPath)).toBe(false);
  });
});
