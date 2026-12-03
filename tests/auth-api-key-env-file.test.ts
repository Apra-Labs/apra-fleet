import { describe, it, expect, vi, beforeEach, afterEach, afterAll } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { tmpdir } from 'node:os';
import { envSourceLine } from '../src/os/os-commands.js';
import { findRealBash } from './helpers/real-bash.js';

// `apra-fleet auth --api-key` on Linux/macOS: the key goes into an owner-only
// $HOME/.apra-fleet/env/<NAME> file, and the shell profiles only source that
// file -- they never carry the key. Every case runs against a throwaway temp
// HOME (os.homedir is mocked); the real home directory is never written.

// Captured before any test forces process.platform.
const HOST_PLATFORM = process.platform;
const REAL_BASH = findRealBash();

let fakeHome: string | undefined;

vi.mock('node:os', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:os')>();
  const homedir = () => fakeHome ?? actual.homedir();
  return { ...actual, homedir, default: { ...actual, homedir } };
});

// child_process must never run for the POSIX path: every spawner is a spy
// that delegates to the real implementation, and each test asserts none was
// called by runAuth.
vi.mock('node:child_process', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:child_process')>();
  const wrap = <T extends (...a: any[]) => any>(fn: T) => vi.fn((...a: Parameters<T>) => fn(...a));
  const spies = {
    exec: wrap(actual.exec),
    execSync: wrap(actual.execSync),
    execFile: wrap(actual.execFile),
    execFileSync: wrap(actual.execFileSync),
    spawn: wrap(actual.spawn),
    spawnSync: wrap(actual.spawnSync),
    fork: wrap(actual.fork),
  };
  return { ...actual, ...spies, default: { ...actual, ...spies } };
});

const VAR = 'ANTHROPIC_API_KEY';
const KEY = 'sk-ant-SECRET-env-file-1';
const KEY2 = 'sk-ant-SECRET-env-file-2';
const SOURCE_LINE = envSourceLine(VAR);
const REMOVED = ': # removed by apra-fleet auth';

const PROFILES: Record<'linux' | 'darwin', string[]> = {
  linux: ['.bashrc', '.profile'],
  darwin: ['.bashrc', '.zshrc', '.zshenv', '.profile'],
};

// Real-home files this command would touch if the homedir mock leaked.
const REAL_HOME = (await vi.importActual<typeof import('node:os')>('node:os')).homedir();
const REAL_WATCH = [
  ...new Set([...PROFILES.linux, ...PROFILES.darwin]),
  path.join('.apra-fleet', 'env', VAR),
].map(f => path.join(REAL_HOME, f));
function snapshot(files: string[]): Record<string, string> {
  const out: Record<string, string> = {};
  for (const f of files) {
    try { const st = fs.statSync(f); out[f] = `${st.size}:${st.mtimeMs}`; } catch { out[f] = 'absent'; }
  }
  return out;
}
const realBefore = snapshot(REAL_WATCH);

function countOccurrences(haystack: string, needle: string): number {
  return haystack.split(needle).length - 1;
}

async function spawnCallCount(): Promise<number> {
  const cp = await import('node:child_process');
  return (['exec', 'execSync', 'execFile', 'execFileSync', 'spawn', 'spawnSync', 'fork'] as const)
    .reduce((n, k) => n + (cp[k] as unknown as { mock: { calls: unknown[] } }).mock.calls.length, 0);
}

async function clearSpawnSpies(): Promise<void> {
  const cp = await import('node:child_process');
  for (const k of ['exec', 'execSync', 'execFile', 'execFileSync', 'spawn', 'spawnSync', 'fork'] as const) {
    (cp[k] as unknown as { mockClear: () => void }).mockClear();
  }
}

for (const platform of ['linux', 'darwin'] as const) {
  describe(`auth --api-key on ${platform}: owner-only env file, path-only profile lines`, () => {
    let lines: string[];
    const envFile = () => path.join(fakeHome!, '.apra-fleet', 'env', VAR);
    const profilePaths = () => PROFILES[platform].map(f => path.join(fakeHome!, f));

    async function run(token: string): Promise<void> {
      const { runAuth } = await import('../src/cli/auth.js');
      await runAuth(['--api-key', '--llm', 'claude', token]);
    }

    beforeEach(async () => {
      fakeHome = fs.mkdtempSync(path.join(tmpdir(), 'fleet-auth-envfile-'));
      Object.defineProperty(process, 'platform', { value: platform });
      lines = [];
      const capture = (...a: unknown[]) => { lines.push(a.map(String).join(' ')); };
      vi.spyOn(console, 'log').mockImplementation(capture);
      vi.spyOn(console, 'error').mockImplementation(capture);
      vi.spyOn(console, 'warn').mockImplementation(capture);
      vi.spyOn(process, 'exit').mockImplementation(((code?: number) => { throw new Error(`exit:${code}`); }) as never);
      await clearSpawnSpies();
    });

    afterEach(async () => {
      Object.defineProperty(process, 'platform', { value: HOST_PLATFORM });
      vi.restoreAllMocks();
      const home = fakeHome!;
      fakeHome = undefined;
      fs.rmSync(home, { recursive: true, force: true });
    });

    it('fresh home: key only in the env file; every profile in the set is created with one source line (cases 1, 8)', async () => {
      await run(KEY);

      expect(fs.readFileSync(envFile(), 'utf-8')).toBe(`export ${VAR}="${KEY}" # apra-fleet-managed\n`);
      for (const p of profilePaths()) {
        const content = fs.readFileSync(p, 'utf-8');
        expect(content).toBe(`${SOURCE_LINE}\n`);
        expect(content).not.toContain(KEY);
      }
      // No file outside the platform's profile set (and the env dir) is created.
      const created = fs.readdirSync(fakeHome!).sort();
      expect(created).toEqual(['.apra-fleet', ...PROFILES[platform]].sort());
      expect(fs.readdirSync(path.join(fakeHome!, '.apra-fleet', 'env'))).toEqual([VAR]);

      const out = lines.join('\n');
      expect(out).not.toContain(KEY);
      expect(out).toContain(envFile());
      expect(await spawnCallCount()).toBe(0);
    });

    it('migration: every export line for the var and any old source line are removed; other lines untouched (case 2)', async () => {
      const other = 'export OTHER=1';
      const suffixed = 'export ANTHROPIC_API_KEY_X=y';
      const seeded = [
        '# my profile',
        `export ${VAR}="old"`,
        other,
        `    export ${VAR}="hand-indented"`,
        `export ${VAR}="old-marked" # apra-fleet-managed`,
        suffixed,
        SOURCE_LINE,
        'if true; then',
        `  export ${VAR}="in-block"`,
        'fi',
        'case "$HOSTNAME" in',
        `  work) export ${VAR}=in-case-arm ;;`,
        'esac',
        'alias ll="ls -l"',
        '',
      ].join('\n');
      for (const p of profilePaths()) fs.writeFileSync(p, seeded);

      await run(KEY);

      for (const p of profilePaths()) {
        const content = fs.readFileSync(p, 'utf-8');
        // A line starting with the export becomes a no-op at the same indent, so a
        // block never empties; a one-line case arm is deleted (a no-op would drop its pattern).
        expect(content).toBe([
          '# my profile',
          REMOVED,
          other,
          `    ${REMOVED}`,
          REMOVED,
          suffixed,
          'if true; then',
          `  ${REMOVED}`,
          'fi',
          'case "$HOSTNAME" in',
          'esac',
          'alias ll="ls -l"',
          SOURCE_LINE,
          '',
        ].join('\n'));
        expect(content).not.toMatch(new RegExp(`export ${VAR}=`));
        expect(countOccurrences(content, SOURCE_LINE)).toBe(1);
        expect(content).not.toContain(KEY);
      }
      expect(await spawnCallCount()).toBe(0);

      if (!REAL_BASH.path) {
        console.warn(`skipping the bash syntax sub-check: ${REAL_BASH.reason}`);
        return;
      }
      const cp = await vi.importActual<typeof import('node:child_process')>('node:child_process');
      const r = cp.spawnSync(REAL_BASH.path, ['-n', profilePaths()[0].replace(/\\/g, '/')], { encoding: 'utf8', timeout: 20000 });
      expect(r.status, r.stderr).toBe(0);
    });

    it('idempotent: a second run keeps exactly one source line and the env file holds the second key (case 3)', async () => {
      await run(KEY);
      await run(KEY2);

      expect(fs.readFileSync(envFile(), 'utf-8')).toBe(`export ${VAR}="${KEY2}" # apra-fleet-managed\n`);
      for (const p of profilePaths()) {
        const content = fs.readFileSync(p, 'utf-8');
        expect(content).toBe(`${SOURCE_LINE}\n`);
        expect(content).not.toContain(KEY);
        expect(content).not.toContain(KEY2);
      }
      // No temp file is left behind next to the key file.
      expect(fs.readdirSync(path.join(fakeHome!, '.apra-fleet', 'env'))).toEqual([VAR]);
      expect(lines.join('\n')).not.toContain(KEY2);
    });

    it('a profile without a trailing newline keeps its last line; the source line goes on its own line (case 4)', async () => {
      for (const p of profilePaths()) fs.writeFileSync(p, 'export PATH="$HOME/bin:$PATH"');

      await run(KEY);

      for (const p of profilePaths()) {
        expect(fs.readFileSync(p, 'utf-8')).toBe(`export PATH="$HOME/bin:$PATH"\n${SOURCE_LINE}\n`);
      }
    });

    it('key file write fails: exits non-zero, profiles byte-identical, absent profiles stay absent, no key printed (case 5)', async () => {
      // ~/.apra-fleet/env as a regular file: the env dir cannot be created.
      fs.mkdirSync(path.join(fakeHome!, '.apra-fleet'));
      fs.writeFileSync(path.join(fakeHome!, '.apra-fleet', 'env'), 'not a dir');
      const seeded = `export ${VAR}="old"\nexport OTHER=1\n`;
      const [first, ...rest] = profilePaths();
      fs.writeFileSync(first, seeded);

      await expect(run(KEY)).rejects.toThrow('exit:1');

      expect(fs.readFileSync(first, 'utf-8')).toBe(seeded);
      for (const p of rest) expect(fs.existsSync(p)).toBe(false);
      expect(fs.readFileSync(path.join(fakeHome!, '.apra-fleet', 'env'), 'utf-8')).toBe('not a dir');
      expect(fs.readdirSync(fakeHome!).sort()).toEqual(['.apra-fleet', path.basename(first)].sort());

      const out = lines.join('\n');
      expect(out).toContain('Failed to set API key');
      expect(out).not.toContain(KEY);
      expect(await spawnCallCount()).toBe(0);
    });

    async function expectProfileFailureReported(bad: string): Promise<void> {
      const good = profilePaths().filter(p => p !== bad);
      for (const p of good) fs.writeFileSync(p, `export ${VAR}="old"\n`);

      await expect(run(KEY)).rejects.toThrow('exit:1');

      // The key file is written and every other profile is still migrated.
      expect(fs.readFileSync(envFile(), 'utf-8')).toContain(KEY);
      for (const p of good) expect(fs.readFileSync(p, 'utf-8')).toBe(`${REMOVED}\n${SOURCE_LINE}\n`);
      const failLine = lines.find(l => l.includes('[FAIL]')) ?? '';
      expect(failLine).toContain(bad);
      expect(failLine).toContain('may still hold an old plaintext key');
      // The failed profile is never listed as clean.
      const cleanLine = lines.find(l => l.includes('no key in them')) ?? '';
      expect(cleanLine).not.toContain(bad);
      for (const p of good) expect(cleanLine).toContain(p);
      const out = lines.join('\n');
      expect(out).not.toContain('[OK]');
      // Reported once, not re-caught as a generic failure.
      expect(out).not.toContain('Failed to set API key');
      expect(out).not.toContain(KEY);
      expect(await spawnCallCount()).toBe(0);
    }

    it('a profile that cannot be rewritten (a directory) is reported by path, exits non-zero, others still migrated (case 9)', async () => {
      const bad = profilePaths()[1];
      fs.mkdirSync(bad);
      await expectProfileFailureReported(bad);
    });

    it.skipIf(HOST_PLATFORM === 'win32' || process.getuid?.() === 0)('a read-only (0444) profile is reported by path, keeps its content, others still migrated (case 10)', async () => {
      const bad = profilePaths()[0];
      const seeded = `export ${VAR}="old"\n`;
      fs.writeFileSync(bad, seeded);
      fs.chmodSync(bad, 0o444);
      try {
        await expectProfileFailureReported(bad);
        expect(fs.readFileSync(bad, 'utf-8')).toBe(seeded);
      } finally {
        fs.chmodSync(bad, 0o644);
      }
    });

    it.skipIf(HOST_PLATFORM === 'win32')('env dir is 0700 and the key file 0600 (case 6)', async () => {
      // A pre-existing, too-open env dir is tightened as well.
      fs.mkdirSync(path.join(fakeHome!, '.apra-fleet', 'env'), { recursive: true, mode: 0o755 });
      fs.chmodSync(path.join(fakeHome!, '.apra-fleet', 'env'), 0o755);

      await run(KEY);

      expect(fs.statSync(path.join(fakeHome!, '.apra-fleet', 'env')).mode & 0o777).toBe(0o700);
      expect(fs.statSync(envFile()).mode & 0o777).toBe(0o600);
    });

    it('a key with a double quote, dollar sign, backtick, backslash and bang round-trips through the env file (case 7)', async () => {
      const tricky = 'sk-a"b$HOME`id`c\\d\\"e!f';
      await run(tricky);

      const content = fs.readFileSync(envFile(), 'utf-8');
      expect(content).toBe(`export ${VAR}="sk-a\\"b\\$HOME\\\`id\\\`c\\\\d\\\\\\"e!f" # apra-fleet-managed\n`);
      for (const p of profilePaths()) expect(fs.readFileSync(p, 'utf-8')).not.toContain(tricky);
      expect(lines.join('\n')).not.toContain(tricky);
      expect(await spawnCallCount()).toBe(0);

      if (!REAL_BASH.path) {
        console.warn(`skipping the bash round-trip sub-check: ${REAL_BASH.reason}`);
        return;
      }
      const cp = await vi.importActual<typeof import('node:child_process')>('node:child_process');
      const r = cp.spawnSync(REAL_BASH.path, ['-c', `. "$1" && printf '%s' "$${VAR}"`, '_', envFile().replace(/\\/g, '/')], {
        encoding: 'utf8',
        timeout: 20000,
        env: { ...process.env, [VAR]: '' },
      });
      expect(r.status, r.stderr).toBe(0);
      expect(r.stdout).toBe(tricky);
    });
  });
}

afterAll(() => {
  // Side-effect check: the real home's profiles and env file are untouched.
  expect(snapshot(REAL_WATCH)).toEqual(realBefore);
});
