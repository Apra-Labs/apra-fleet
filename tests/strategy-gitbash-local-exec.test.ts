/**
 * Regression coverage for apra-fleet-7dir.4: a local member whose registered
 * shell is Git-for-Windows bash (`shell: 'gitbash'`) must have both its
 * timeout/abort process-tree kill and its clean-env dispatch actually work
 * through LocalStrategy.execCommand -- not just produce a command string
 * that looks right.
 *
 * Both bugs shared one root cause: LocalStrategy.execCommand's killTree
 * (src/services/strategy.ts) and LinuxCommands.getCleanEnv (src/os/linux.ts,
 * inherited by WindowsGitBashCommands) called execSync with no `shell`
 * option, so on Windows execSync fell back to cmd.exe -- which cannot
 * parse either the gitbash-flavoured kill string (`taskkill //F //T //PID
 * <n> >/dev/null 2>&1; true`) or the `env -i ... bash -l -c 'env -0'` probe.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { getStrategy } from '../src/services/strategy.js';
import { makeTestLocalAgent } from './test-helpers.js';
import { resolveGitBashPath } from '../src/os/windows-gitbash.js';
import { GIT_BASH_MACHINE_CANDIDATES, GIT_BASH_USER_SUFFIX, gitBashUserCandidate } from '../src/os/git-bash-candidates.js';
import { buildGitBashDiscoveryCommand } from '../src/services/shell-probe.js';
import { decodePowerShellEncodedCommand } from './test-helpers.js';
import { wrapPowerShellEncoded } from '../src/os/windows.js';
import { getOsCommands } from '../src/os/index.js';
import { waitUntil } from './helpers/wait-until.js';
// @ts-expect-error -- plain .mjs helper shared with the test runners
import { listProcesses } from '../scripts/msys-leak-guard.mjs';

describe.skipIf(process.platform !== 'win32')('LocalStrategy + gitbash shell (apra-fleet-7dir.4)', () => {
  let tmpDir: string;
  let heartbeatPath: string;

  beforeEach(() => {
    tmpDir = path.join(os.tmpdir(), `fleet-test-7dir4-${Date.now()}-${Math.random().toString(36).slice(2)}`);
    fs.mkdirSync(tmpDir, { recursive: true });
    heartbeatPath = path.join(tmpDir, 'heartbeat.txt');
  });

  afterEach(async () => {
    for (let attempt = 0; attempt < 10; attempt++) {
      try {
        fs.rmSync(tmpDir, { recursive: true, force: true });
        return;
      } catch {
        await new Promise(r => setTimeout(r, 300));
      }
    }
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }, 10000);

  /**
   * Live bash processes whose command line names this test's temp dir, ended
   * here so that a failing test leaves none behind. A leaked bash can be stuck
   * half-forked and write nothing, so a heartbeat file cannot show it.
   */
  function takeSurvivors(): string[] {
    const dir = path.basename(tmpDir);
    const found = () => (listProcesses() as { pid: number; name: string; cmd: string }[])
      .filter((p) => p.name === 'bash.exe' && p.cmd.includes(dir));
    const survivors = found();
    let left = survivors;
    for (let i = 0; i < 5 && left.length; i++) {
      for (const p of left) { try { process.kill(p.pid); } catch { /* gone */ } }
      left = found();
    }
    return survivors.map((p) => `${p.pid} ${p.cmd}`);
  }

  it('actually kills the bash.exe wrapper (via the gitbash killPid string) after an inactivity timeout', async () => {
    const member = makeTestLocalAgent({ workFolder: tmpDir, shell: 'gitbash' });
    const strategy = getStrategy(member);

    const hbPath = heartbeatPath.replace(/\\/g, '/');
    // The wrapper bash.exe process (matches child.pid) itself heartbeats
    // forever, so it is straightforward to tell "still alive" (file keeps
    // growing) from "killed" (file stops growing) without depending on how
    // MSYS forks background jobs into the Windows process tree -- that is a
    // separate concern from this bug, which is specifically that killTree's
    // execSync call used to run under cmd.exe (default, no `shell` option)
    // and could not parse the gitbash-flavoured kill string at all, so
    // taskkill never even ran.
    const cmd = `while true; do date +%s%N >> '${hbPath}'; sleep 0.1; done`;

    const start = Date.now();
    await expect(strategy.execCommand(cmd, 800)).rejects.toThrow(/timed out/);
    // The timeout ended it, not a hang: the kill itself is bounded at 10 s.
    expect(Date.now() - start).toBeLessThan(15_000);

    await new Promise(r => setTimeout(r, 1000));
    const sizeAfterKill = fs.existsSync(heartbeatPath) ? fs.statSync(heartbeatPath).size : 0;
    await new Promise(r => setTimeout(r, 800));
    const sizeLater = fs.existsSync(heartbeatPath) ? fs.statSync(heartbeatPath).size : 0;

    expect(takeSurvivors()).toEqual([]);
    expect(sizeLater).toBe(sizeAfterKill);
  }, 60_000);

  // Killing a shell's current child first lets the shell start its next
  // command before it is killed itself; that process then outlives the kill.
  // The command forks all the time, so nearly every kill lands on a fork.
  it('leaves no process of a command that keeps starting subshells (timeout and abort)', async () => {
    const member = makeTestLocalAgent({ workFolder: tmpDir, shell: 'gitbash' });
    const hbPath = heartbeatPath.replace(/\\/g, '/');
    const cmd = getOsCommands('windows', 'gitbash').wrapPidCapture(
      `while true; do ( : ; while true; do echo x >> '${hbPath}'; sleep 0.2; done ) & sleep 0.05; done`,
    );
    for (const how of ['timeout', 'abort', 'timeout']) {
      const ac = new AbortController();
      const run = getStrategy(member).execCommand(cmd, how === 'timeout' ? 800 : 60_000, undefined, undefined, ac.signal);
      run.catch(() => {}); // asserted below; a timeout can end it during the wait
      if (how === 'abort') {
        // Only a command that is running can leave something behind. The two
        // timeout rounds may end before a slow bash has started; this one waits.
        try {
          await waitUntil(() => fs.existsSync(heartbeatPath), 'the first heartbeat of the command');
          await new Promise(r => setTimeout(r, 800));
        } finally {
          ac.abort();
        }
      }
      await expect(run).rejects.toThrow(how === 'timeout' ? /timed out/ : /aborted/);
    }
    // The command really ran, so there was something to kill.
    expect(fs.existsSync(heartbeatPath)).toBe(true);
    expect(takeSurvivors()).toEqual([]);
  }, 90_000);

  it('strips the fleet server env (e.g. CLAUDE_SOURCE_METADATA) from a gitbash local dispatch instead of inheriting it wholesale', async () => {
    process.env.CLAUDE_SOURCE_METADATA = 'test-leak-marker';
    try {
      const member = makeTestLocalAgent({ workFolder: tmpDir, shell: 'gitbash' });
      const strategy = getStrategy(member);
      const result = await strategy.execCommand('echo "[$CLAUDE_SOURCE_METADATA]"');
      expect(result.code).toBe(0);
      expect(result.stdout).toContain('[]');
      expect(result.stdout).not.toContain('test-leak-marker');
    } finally {
      delete process.env.CLAUDE_SOURCE_METADATA;
    }
  }, 15000);
});

/**
 * apra-fleet-0pvq.3: a local Git Bash member runs a command of any size
 * intact. A single `bash -c` argv element above ~8KB used to be corrupted by
 * the MSYS runtime (PowerShell then rejected its -EncodedCommand value, exit
 * 127) and past ~29KB spawn() threw ENAMETOOLONG; LocalStrategy now delivers
 * long commands through a sourced temp file.
 *
 * Note on the 40KB case: Windows caps one process command line at 32767
 * characters, so no 40KB powershell.exe invocation can exist on any shell.
 * The 40KB command therefore carries a >=16KB PowerShell -EncodedCommand
 * payload PLUS a bash-literal payload in the same command string -- the
 * whole 40KB string still reaches bash as one command.
 */
const hasGitBash = process.platform === 'win32' && (() => {
  try { resolveGitBashPath(); return true; } catch { return false; }
})();
const gitBashSkipReason = hasGitBash ? '' : ' [SKIPPED: needs a Windows host with Git for Windows bash.exe]';

describe.skipIf(!hasGitBash)(`LocalStrategy + gitbash: commands of any size run byte-exact${gitBashSkipReason}`, () => {
  let tmpDir: string;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'fleet-test-0pvq-'));
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  /** A deterministic payload with no quote characters. */
  function payload(len: number, seed: string): string {
    const unit = `${seed}abcXYZ0123456789-_.:`;
    return unit.repeat(Math.ceil(len / unit.length)).slice(0, len);
  }

  it('a PowerShell -EncodedCommand payload of at least 16KB: exact output, exit 0', async () => {
    const text = payload(6200, 'P');
    const command = wrapPowerShellEncoded(`[Console]::Out.Write('${text}')`);
    expect(command.length).toBeGreaterThanOrEqual(16 * 1024);

    const member = makeTestLocalAgent({ workFolder: tmpDir, shell: 'gitbash' });
    const result = await getStrategy(member).execCommand(command, 60_000);

    expect(result.code).toBe(0);
    expect(result.stdout).toBe(text);
  }, 90_000);

  it('a 40KB command (a 16KB PowerShell -EncodedCommand payload plus a bash payload): exact output, exit 0', async () => {
    const psText = payload(6200, 'Q');
    const bashText = payload(24 * 1024, 'B');
    const command = `x='${bashText}'; ${wrapPowerShellEncoded(`[Console]::Out.Write('${psText}')`)}; printf '|%s' "$x"`;
    expect(command.length).toBeGreaterThanOrEqual(40 * 1024);

    const member = makeTestLocalAgent({ workFolder: tmpDir, shell: 'gitbash' });
    const result = await getStrategy(member).execCommand(command, 60_000);

    expect(result.code).toBe(0);
    expect(result.stdout).toBe(`${psText}|${bashText}`);
  }, 90_000);
});

/**
 * apra-fleet-7dir.7: resolveGitBashPath's candidate list must be the SAME
 * list the registration probe (buildGitBashDiscoveryCommand) uses, must
 * include the user-scope LOCALAPPDATA install location, and must never
 * silently fall back to the bare string 'bash.exe' when no known candidate
 * exists on disk -- that string is exactly what Windows' own WSL launcher
 * (System32\bash.exe) can shadow on PATH.
 *
 * Deliberately NOT gated by describe.skipIf(win32): resolveGitBashPath takes
 * injectable deps (env/exists/probeUname) precisely so this logic is
 * testable on any host with no real Git-for-Windows install and no real
 * bash.exe on PATH.
 */
describe('resolveGitBashPath candidate list (apra-fleet-7dir.7)', () => {
  it('shares one candidate list with the registration probe -- no second literal list', () => {
    // The probe's discovery script embeds every GIT_BASH_MACHINE_CANDIDATES
    // entry verbatim; if windows-gitbash.ts ever hand-rolled its own literal
    // list again, only THIS assertion (not a grep) would catch a diverging
    // entry, since grep can't tell "same list" from "two lists that happen to
    // overlap". A literal-string check per entry is the strongest test-level
    // proxy for "one shared list, two consumers" without inspecting imports.
    const script = decodePowerShellEncodedCommand(buildGitBashDiscoveryCommand());
    for (const candidate of GIT_BASH_MACHINE_CANDIDATES) {
      expect(script).toContain(candidate);
    }
    expect(script).toContain('LOCALAPPDATA');
    // apra-fleet-7dir.14: the user-scope suffix itself must come from the
    // shared GIT_BASH_USER_SUFFIX export, not a second hand-rolled literal --
    // checking for the literal string 'LOCALAPPDATA' alone can't catch that
    // divergence since the env var name never changes even if the suffix does.
    expect(script).toContain(GIT_BASH_USER_SUFFIX);
  });

  it('the shared list includes the user-scope LOCALAPPDATA Programs\\Git\\bin\\bash.exe path', () => {
    const userCandidate = gitBashUserCandidate('C:\\Users\\bella\\AppData\\Local');
    expect(userCandidate).toBe('C:\\Users\\bella\\AppData\\Local\\Programs\\Git\\bin\\bash.exe');
  });

  it('with only the user-scope LOCALAPPDATA candidate present, resolution returns that absolute path -- never the bare string bash.exe', () => {
    const localAppData = 'C:\\Users\\bella\\AppData\\Local';
    const userCandidate = gitBashUserCandidate(localAppData)!;
    const result = resolveGitBashPath({
      env: { LOCALAPPDATA: localAppData },
      exists: (p) => p === userCandidate,
      probeUname: () => { throw new Error('must not be reached: a candidate was found on disk'); },
    });
    expect(result).toBe(userCandidate);
    expect(result).not.toBe('bash.exe');
  });

  // The PATH fallback searches ONLY absolute PATH entries of the injected env
  // (never the cwd, which for LocalStrategy is the member work folder) and
  // probes uname through that absolute path.
  const MSYS_DIR = 'C:\\Program Files\\Git\\usr\\bin';
  const MSYS_BASH = `${MSYS_DIR}\\bash.exe`;
  const WSL_BASH = 'C:\\Windows\\System32\\bash.exe';

  it('with no candidate present and a real MSYS bash.exe on PATH, resolution verifies the uname through the absolute PATH path and returns that absolute path -- never the bare string bash.exe', () => {
    const probed: string[] = [];
    const result = resolveGitBashPath({
      env: { Path: `relative\\dir;;"${MSYS_DIR}"` },
      exists: () => false,
      isFile: (p) => p.toLowerCase() === MSYS_BASH.toLowerCase(),
      probeUname: (bashPath) => { probed.push(bashPath); return 'MINGW64_NT-10.0-19045\n'; },
    });
    expect(result).toBe(MSYS_BASH);
    expect(result).not.toBe('bash.exe');
    expect(probed).toEqual([MSYS_BASH]);
  });

  it('with no candidate present and PATH bash.exe proving to be the WSL launcher (uname reports Linux), resolution throws naming the candidates tried -- it never silently returns bash.exe', () => {
    const deps = {
      env: { LOCALAPPDATA: 'C:\\Users\\bella\\AppData\\Local', PATH: 'C:\\Windows\\System32' },
      exists: () => false,
      isFile: (p: string) => p.toLowerCase() === WSL_BASH.toLowerCase(),
      probeUname: () => 'Linux\n',
    };
    expect(() => resolveGitBashPath(deps)).toThrow(/No Git-for-Windows bash\.exe found/);

    try {
      resolveGitBashPath(deps);
    } catch (err: any) {
      // Names every candidate it tried, including the machine-wide ones and
      // the user-scope LOCALAPPDATA one, plus the rejected PATH bash.exe.
      for (const candidate of GIT_BASH_MACHINE_CANDIDATES) {
        expect(err.message).toContain(candidate);
      }
      expect(err.message).toContain('Programs\\Git\\bin\\bash.exe');
      expect(err.message).toContain(WSL_BASH);
    }
  });

  it('with no candidate present and no bash.exe in any absolute PATH entry, resolution throws naming the candidates tried and never probes a bare name', () => {
    const probed: string[] = [];
    expect(() =>
      resolveGitBashPath({
        env: { PATH: '.;relative' },
        exists: () => false,
        isFile: () => true,
        probeUname: (bashPath) => { probed.push(bashPath); return 'MINGW64_NT\n'; },
      }),
    ).toThrow(/No Git-for-Windows bash\.exe found/);
    expect(probed).toEqual([]);
  });

  it('reverting the fix (bare OS-PATH fallback with no MSYS verification) would return the ambiguous bare string -- this pins the fix', () => {
    // Simulates the pre-fix behavior this bead replaces: "last resort: let
    // the OS resolve it from PATH" with no uname check at all. If
    // resolveGitBashPath were reverted to that shape, this assertion (which
    // demands a thrown error naming candidates instead of a bare 'bash.exe')
    // would fail.
    let threw = false;
    try {
      resolveGitBashPath({
        env: { PATH: 'C:\\Windows\\System32' },
        exists: () => false,
        isFile: (p) => p.toLowerCase() === WSL_BASH.toLowerCase(),
        probeUname: () => 'Linux\n',
      });
    } catch {
      threw = true;
    }
    expect(threw).toBe(true);
  });
});
