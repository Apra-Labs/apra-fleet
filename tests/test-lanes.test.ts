import { describe, it, expect } from 'vitest';
import { defaultExclude } from 'vitest/config';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { parse } from 'yaml';
import vitestConfig from '../vitest.config.js';
// @ts-expect-error -- plain .mjs helper shared with the test runners
import * as lanes from '../scripts/test-lanes.mjs';

// The lane manifest (scripts/test-lanes.mjs) decides which test files a run
// selects. These checks fail when a test file belongs to no lane (it would
// silently never run), when a manifest entry matches no file (a rename left
// it behind), or when the lane/shard plumbing loses a suite.

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const seRoot = path.join(repoRoot, 'packages', 'apra-fleet-se');

const defaultExcludeGlobs: string[] = defaultExclude;

describe('test lanes: every test file runs somewhere', () => {
  const all: string[] = lanes.allVitestFiles(repoRoot);
  const regression = new Set<string>(lanes.REGRESSION_ONLY_VITEST.map((r: { file: string }) => r.file));

  it('discovers the vitest files', () => {
    expect(all.length).toBeGreaterThan(500);
    expect(all).toContain('tests/test-lanes.test.ts');
  });

  it('on every OS, a test file the core lane does not run is on an explicit moved or exempt list', () => {
    // Discovered independently of the lane manifest's own globs, so a file
    // outside VITEST_INCLUDE, or excluded by a default or an unlisted
    // pattern, fails here instead of silently running nowhere.
    const discovered = new Set<string>();
    for (const pattern of ['tests/**/*.test.*', 'packages/*/tests/**/*.test.*']) {
      for (const f of fs.globSync(pattern, { cwd: repoRoot })) {
        const rel = f.split(path.sep).join('/');
        if (!rel.includes('node_modules/')) discovered.add(rel);
      }
    }
    expect(discovered.size).toBeGreaterThan(500);
    const exempt = (f: string) => (lanes.NOT_RUN_BY_NPM_TEST as string[]).some((g) => path.matchesGlob(f, g));
    const explicitMoved = new Set<string>([...lanes.FULL_ONLY_VITEST, ...regression]);
    const linuxOnly = new Set<string>(lanes.linuxOnlyInCoreFiles());
    for (const platform of ['linux', 'win32', 'darwin']) {
      const coreExcludes = new Set<string>(lanes.vitestLaneExcludes({ lane: 'core', platform, root: repoRoot }));
      const coreRuns = (f: string) => (lanes.VITEST_INCLUDE as string[]).some((g) => path.matchesGlob(f, g))
        && !defaultExcludeGlobs.some((g) => path.matchesGlob(f, g))
        && !coreExcludes.has(f)
        && !regression.has(f);
      const dropped = [...discovered].filter((f) => !coreRuns(f) && !exempt(f)
        && !explicitMoved.has(f) && !(platform !== 'linux' && linuxOnly.has(f)));
      expect(dropped, `${platform}: test files neither the core lane nor any explicit list covers`).toEqual([]);
    }
    // The full lane leaves out only the env-gated files.
    for (const platform of ['linux', 'win32', 'darwin']) {
      expect(lanes.vitestLaneExcludes({ lane: 'full', platform, root: repoRoot })).toEqual([]);
    }
  });

  it('every env-gated file exists and a regression workflow sets its variable', () => {
    const workflows = fs.readdirSync(path.join(repoRoot, '.github', 'workflows'))
      .map((f) => fs.readFileSync(path.join(repoRoot, '.github', 'workflows', f), 'utf8'))
      .join('\n');
    for (const { file, env } of lanes.REGRESSION_ONLY_VITEST as Array<{ file: string; env: string }>) {
      expect(all, `${file} is listed as env-gated but does not exist`).toContain(file);
      expect(workflows, `${file} is gated on ${env}, but no workflow sets ${env}: '1', so it never runs`)
        .toContain(`${env}: '1'`);
    }
  });

  it('every manifest entry matches at least one test file', () => {
    for (const file of lanes.FULL_ONLY_VITEST as string[]) {
      expect(all, `FULL_ONLY_VITEST entry ${file} matches no test file`).toContain(file);
    }
    for (const { file, reason } of lanes.UBUNTU_ONLY_IN_CORE_VITEST as Array<{ file: string; reason: string }>) {
      expect(all, `UBUNTU_ONLY_IN_CORE_VITEST entry ${file} matches no test file`).toContain(file);
      expect(reason.length, `${file} needs a reason`).toBeGreaterThan(10);
    }
  });

  it('core on Linux leaves out only the full-only files; off Linux also the reviewed Ubuntu-only list, nothing else', () => {
    expect(lanes.vitestLaneExcludes({ lane: 'core', platform: 'linux', root: repoRoot })).toEqual(lanes.FULL_ONLY_VITEST);
    const ubuntuOnly = (lanes.UBUNTU_ONLY_IN_CORE_VITEST as Array<{ file: string }>).map((e) => e.file);
    for (const platform of ['win32', 'darwin']) {
      expect(lanes.vitestLaneExcludes({ lane: 'core', platform, root: repoRoot })).toEqual([...lanes.FULL_ONLY_VITEST, ...ubuntuOnly]);
    }
    // Security-category files stay on all 3 OS per PR.
    const win: string[] = lanes.vitestLaneExcludes({ lane: 'core', platform: 'win32', root: repoRoot });
    for (const kept of [
      'tests/agy-project.test.ts',
      'tests/knowledge/kb-setup.test.ts',
      'tests/knowledge/kb-server.test.ts',
      'tests/knowledge/kb-setup-hook-outside-tree.test.ts',
      'tests/knowledge/kb-sqlite-stock-and-http-guard.test.ts',
      'tests/knowledge/kb-serve-http-refusal-pinned.test.ts',
      'tests/knowledge/kb-server-withdraw.test.ts',
      'tests/knowledge/kb-withdraw-http.test.ts',
      'tests/knowledge/kb-providers-config-log.test.ts',
      'tests/knowledge/kb-bible-commit.test.ts',
      'tests/knowledge/kb-invalidate-ids.test.ts',
      'tests/knowledge/kb-embedding-model-integration.test.ts',
      'tests/knowledge/http-provider.test.ts',
      'tests/knowledge/kb-query-cited-filter.test.ts',
      'tests/knowledge/kb-live-secret-e2e.test.ts',
      'tests/memory-contract-roundtrip.test.ts',
      'tests/knowledge/kb-stats.test.ts',
      'tests/knowledge/kb-bible-v2.test.ts',
      'tests/knowledge/kb-hash-anchor-sites.test.ts',
      'tests/knowledge/kb-demote-http.test.ts',
      'tests/knowledge/kb-repo-isolation.test.ts',
    ]) {
      expect(win, `${kept} must not be left out of the core lane off Linux`).not.toContain(kept);
    }
  });

  it('no Ubuntu-only entry tests auth, secrets, permissions, shell, install, path shape or Windows behaviour', () => {
    // A file safe to run on Linux only today can grow such a test later; it
    // then has to leave the list (and run on every OS) instead.
    const titles = (src: string) => [...src.matchAll(/^\s*(?:it|test|describe)(?:\.\w+)?\(\s*(['"`])((?:\\.|(?!\1).)*)\1/gm)].map((m) => m[2]);
    const bad: string[] = [];
    for (const { file } of lanes.UBUNTU_ONLY_IN_CORE_VITEST as Array<{ file: string }>) {
      const src = fs.readFileSync(path.join(repoRoot, file), 'utf8');
      const code = src.match(lanes.UBUNTU_ONLY_CODE_DISQUALIFIER) ?? src.match(lanes.UBUNTU_ONLY_WINDOWS_MENTION);
      const title = titles(src).find((t) => lanes.UBUNTU_ONLY_TITLE_DISQUALIFIER.test(t));
      if (code || title) bad.push(`${file}: ${code ? code[0] : title}`);
    }
    expect(bad, 'remove these from UBUNTU_ONLY_IN_CORE_VITEST').toEqual([]);
  });

  it('the disqualifiers catch a security-looking test (not vacuous)', () => {
    expect(lanes.UBUNTU_ONLY_TITLE_DISQUALIFIER.test('refuses an absolute or .. evidence path')).toBe(true);
    expect(lanes.UBUNTU_ONLY_TITLE_DISQUALIFIER.test('answers 401 with no token')).toBe(true);
    expect(lanes.UBUNTU_ONLY_CODE_DISQUALIFIER.test("headers: { Authorization: `Bearer ${t}` }")).toBe(true);
    expect(lanes.UBUNTU_ONLY_CODE_DISQUALIFIER.test('path.isAbsolute(p)')).toBe(true);
    expect(lanes.UBUNTU_ONLY_CODE_DISQUALIFIER.test("const secret = 'sk-x'")).toBe(true);
    expect(lanes.UBUNTU_ONLY_TITLE_DISQUALIFIER.test('names the path and a fixed reason, never the file content')).toBe(true);
    expect(lanes.UBUNTU_ONLY_TITLE_DISQUALIFIER.test('project slug resolution keeps repo isolation')).toBe(true);
    expect(lanes.UBUNTU_ONLY_TITLE_DISQUALIFIER.test('a MEMBER session read stays in its scope')).toBe(true);
    expect(lanes.UBUNTU_ONLY_TITLE_DISQUALIFIER.test('no cross-tenant leak')).toBe(true);
    expect(lanes.UBUNTU_ONLY_TITLE_DISQUALIFIER.test('KB provider scoping')).toBe(true);
    expect(lanes.UBUNTU_ONLY_TITLE_DISQUALIFIER.test('an entry captured for repo A is not visible from repo B')).toBe(true);
    expect(lanes.UBUNTU_ONLY_WINDOWS_MENTION.test('// Windows cannot unlink an open file')).toBe(true);
  });

  it('the loaded vitest config excludes exactly what the lane manifest says, nothing else', async () => {
    const { defaultExclude } = await import('vitest/config');
    const { hasNodeSqlite } = await import('./helpers/node-sqlite-capability.js');
    const config = (await import('../vitest.config.ts')).default as { test: { exclude: string[]; include: string[] } };
    expect(config.test.include).toEqual(lanes.VITEST_INCLUDE);
    const lane = lanes.resolveLane(process.env);
    const want = [
      ...defaultExclude,
      ...lanes.regressionExcludes(process.env),
      ...lanes.vitestLaneExcludes({ lane, platform: process.platform, root: repoRoot }),
    ];
    // node:sqlite-dependent paths are excluded only on a Node without it.
    const got = hasNodeSqlite() ? config.test.exclude : config.test.exclude.slice(0, want.length);
    expect(got).toEqual(want);
  });

  it('every serial vitest file exists, has a reason, and is not also left to a narrower lane', () => {
    const all = new Set<string>(lanes.allVitestFiles(repoRoot));
    for (const e of lanes.SERIAL_VITEST as { file: string; reason: string }[]) {
      expect(all.has(e.file), `${e.file} matches no test file`).toBe(true);
      expect(e.reason.trim().length, `${e.file} has no reason`).toBeGreaterThan(10);
    }
    expect(new Set(lanes.serialVitestFiles()).size).toBe(lanes.SERIAL_VITEST.length);
  });

  it('the vitest projects split the selection: parallel takes all but the serial files, serial runs one at a time', async () => {
    type P = { test: { name: string; include: string[]; exclude: string[]; fileParallelism?: boolean } };
    const config = (await import('../vitest.config.ts')).default as { test: { exclude: string[]; projects: P[] } };
    const byName = Object.fromEntries(config.test.projects.map((p) => [p.test.name, p.test]));
    expect(Object.keys(byName).sort()).toEqual(['parallel', 'serial']);
    const serial: string[] = lanes.serialVitestFiles();
    expect(byName.parallel.include).toEqual(lanes.VITEST_INCLUDE);
    expect(byName.parallel.exclude).toEqual([...config.test.exclude, ...serial]);
    expect(byName.parallel.fileParallelism).toBeUndefined();
    expect(byName.serial.include).toEqual(serial);
    expect(byName.serial.exclude).toEqual(config.test.exclude);
    expect(byName.serial.fileParallelism).toBe(false);
  });

  it('APRA_TEST_MAX_WORKERS: unset keeps the vitest default, a positive integer sets it, anything else fails loudly', () => {
    expect(lanes.resolveMaxWorkers({})).toBeUndefined();
    expect(lanes.resolveMaxWorkers({ APRA_TEST_MAX_WORKERS: '' })).toBeUndefined();
    expect(lanes.resolveMaxWorkers({ APRA_TEST_MAX_WORKERS: '4' })).toBe(4);
    for (const bad of ['0', '-1', '2.5', 'four', '50%']) {
      expect(() => lanes.resolveMaxWorkers({ APRA_TEST_MAX_WORKERS: bad })).toThrow(/APRA_TEST_MAX_WORKERS/);
    }
  });
});

describe('test lanes: apra-fleet-se', () => {
  const all: string[] = fs.readdirSync(path.join(seRoot, 'test')).filter((f) => f.endsWith('.test.mjs')).map((f) => `test/${f}`).sort();
  const isFullOnly = (f: string) => !(lanes.SE_REAL_KEPT_IN_CORE as string[]).includes(f)
    && (lanes.FULL_ONLY_SE_SUFFIXES as string[]).some((s) => f.endsWith(`${s}.test.mjs`));

  it('every apra-fleet-se test file, in any subdirectory, is in the core lane, full-only by suffix, or exempt', () => {
    const files = fs.globSync('test/**/*.test.*', { cwd: seRoot }).map((f) => f.split(path.sep).join('/'));
    const core = new Set<string>(lanes.seFilesForLane('core', seRoot));
    const exempt = (f: string) => (lanes.NOT_RUN_BY_NPM_TEST as string[]).some((g) => path.matchesGlob(`packages/apra-fleet-se/${f}`, g));
    expect(files.filter((f) => !core.has(f) && !isFullOnly(f) && !exempt(f))).toEqual([]);
  });

  it('the full lane selects every test file', () => {
    expect(lanes.seFilesForLane('full', seRoot)).toEqual(all);
  });

  it('the core lane selects every file except the real bd/git/repo ones', () => {
    const core: string[] = lanes.seFilesForLane('core', seRoot);
    expect(core).toEqual(all.filter((f) => !isFullOnly(f)));
    const fullOnly = all.filter(isFullOnly);
    expect(fullOnly.length).toBeGreaterThan(0);
    expect(fullOnly).toContain('test/beads-flatten-recovery-real-bd.test.mjs');
    expect(fullOnly).toContain('test/dolt-push-verify-links-real-bd.test.mjs');
    // Its shell-neutral command check must run per PR on every OS.
    expect(core).toContain('test/retry-salvage-real-repo.test.mjs');
  });
});

describe('test lanes: lane and shard selection', () => {
  it('defaults to core and rejects an unknown lane', () => {
    expect(lanes.resolveLane({})).toBe('core');
    expect(lanes.resolveLane({ APRA_TEST_LANE: 'full' })).toBe('full');
    expect(() => lanes.resolveLane({ APRA_TEST_LANE: 'Full' })).toThrow(/must be one of core, full/);
  });

  it('parses a shard and rejects a malformed one', () => {
    expect(lanes.resolveShard({})).toBeNull();
    expect(lanes.resolveShard({ APRA_TEST_SHARD: '2/3' })).toEqual({ index: 2, count: 3 });
    for (const bad of ['0/2', '3/2', '1', 'a/b', '1/0']) {
      expect(() => lanes.resolveShard({ APRA_TEST_SHARD: bad }), bad).toThrow(/APRA_TEST_SHARD/);
    }
  });

  it('every suite runs on exactly one shard, and vitest is split across all of them', () => {
    const suites = [
      { name: 'vitest', args: ['run'] },
      { name: 'se', args: [], shardOne: true },
      { name: 'a', args: [] }, { name: 'b', args: [] }, { name: 'c', args: [] },
      { name: 'extra', args: [], shardOne: true },
    ];
    for (const count of [1, 2, 3, 4]) {
      const seen: string[] = [];
      for (let index = 1; index <= count; index++) {
        const picked = lanes.suitesForShard(suites, { index, count }) as Array<{ name: string; args: string[] }>;
        const v = picked.find((s) => s.name === 'vitest');
        expect(v?.args).toEqual(['run', `--shard=${index}/${count}`]);
        seen.push(...picked.filter((s) => s.name !== 'vitest').map((s) => s.name));
      }
      expect(seen.sort(), `count ${count}`).toEqual(['a', 'b', 'c', 'extra', 'se']);
    }
  });
});

describe('test lanes: vitest time limits', () => {
  it('every project allows 30 s per test and per hook (inline projects do not inherit root options)', () => {
    const { projects } = (vitestConfig as any).test;
    expect(projects.map((p: any) => p.test.name)).toEqual(['parallel', 'serial']);
    for (const { test } of projects) expect(test).toMatchObject({ testTimeout: 30_000, hookTimeout: 30_000 });
  });

  it('the running worker got them', () => {
    expect((globalThis as any).__vitest_worker__.config).toMatchObject({ testTimeout: 30_000, hookTimeout: 30_000 });
  });
});

describe('test lanes: CI wiring', () => {
  // The full lane is the only per-commit run of the files the core lane
  // leaves out. If a push to main stopped resolving to it, they would run
  // nowhere while every check stays green.
  const ci = fs.readFileSync(path.join(repoRoot, '.github', 'workflows', 'ci.yml'), 'utf8');

  it('a push to main runs, and resolves the full lane; pull requests and the merge queue the core lane', () => {
    expect(ci).toMatch(/^  push:\n(?:    #.*\n)*    branches: \[main, "stabilize_\*"\]$/m);
    expect(ci).toContain(
      "  APRA_TEST_LANE: ${{ (github.event_name == 'pull_request' || github.event_name == 'merge_group') && 'core' || (inputs.lane || 'full') }}\n",
    );
    // That expression, evaluated per event (inputs.lane is set only by workflow_dispatch).
    const lane = (event: string, input = '') =>
      (event === 'pull_request' || event === 'merge_group') ? 'core' : (input || 'full');
    expect(lane('push')).toBe('full');
    expect(lane('pull_request')).toBe('core');
    expect(lane('merge_group')).toBe('core');
    expect(lane('workflow_dispatch', 'full')).toBe('full');
  });

  it('main runs are never cancelled, and the Linux and Windows test jobs run on every event', () => {
    expect(ci).toContain("  group: ${{ github.workflow }}-${{ github.ref == 'refs/heads/main' && github.sha || github.ref }}\n");
    expect(ci).toContain("  cancel-in-progress: ${{ github.ref != 'refs/heads/main' }}\n");
    for (const job of ['test-ubuntu', 'test-windows']) {
      const start = ci.indexOf(`\n  ${job}:\n`);
      expect(start, `${job} job missing`).toBeGreaterThan(0);
      const rest = ci.slice(start + job.length + 5);
      const next = rest.search(/^  [a-z-]+:$/m);
      const body = next === -1 ? rest : rest.slice(0, next);
      expect(body, job).toContain('uses: ./.github/actions/build-and-test');
      expect(body, `${job} must not be skipped on any event`).not.toMatch(/^    if:/m);
    }
  });

  // Hosted macOS runners are scarce: ci.yml runs the macOS tests (on Intel) after
  // the merge, not on pull requests or in the merge queue, and builds the macOS
  // installers only where they are published. The nightly runs both on Apple silicon.
  const jobBody = (src: string, job: string) => {
    const start = src.indexOf(`\n  ${job}:\n`);
    expect(start, `${job} job missing`).toBeGreaterThan(0);
    const rest = src.slice(start + job.length + 5);
    const next = rest.search(/^  [a-z-]+:$/m);
    return next === -1 ? rest : rest.slice(0, next);
  };

  it('the macOS test job runs on Intel in 2 shards, on every event but pull requests and the merge queue', () => {
    const body = jobBody(ci, 'test-macos');
    expect(parse(ci).jobs['test-macos'].if).toBe("github.event_name != 'pull_request' && github.event_name != 'merge_group'");
    // A literal label, not an expression.
    expect(body).toMatch(/^    runs-on: macos-15-intel$/m);
    expect(body).toMatch(/^    name: test \(macos-15-intel, shard \$\{\{ matrix\.shard \}\}\/2\)$/m);
    expect(body).toContain('      fail-fast: false\n      matrix:\n        shard: [1, 2]\n');
    expect(body).toContain("          APRA_TEST_MAX_WORKERS: '2'\n");
    expect(body).toContain('          runner-label: macos-15-intel\n          shard: ${{ matrix.shard }}/2\n');
    expect(ci).toContain('    name: build-and-test (macos-latest)\n    needs: test-macos\n    if: always()\n');
  });

  // Runs the check's own script. A skipped macOS run may pass only where the job
  // is skipped on purpose; anywhere else it would let an untested commit publish.
  it('build-and-test (macos-latest) accepts skipped shards only on pull requests and in the merge queue', () => {
    const jobs = parse(ci).jobs;
    expect(jobs['build-and-test-macos'].needs).toBe('test-macos');
    expect(jobs['build-and-test-macos'].steps[0].env).toEqual({ RESULT: '${{ needs.test-macos.result }}', EVENT: '${{ github.event_name }}' });
    const exitCode = (os: string, event: string, result: string) =>
      spawnSync('bash', ['-e', '-c', jobs[`build-and-test-${os}`].steps[0].run], { env: { ...process.env, EVENT: event, RESULT: result } }).status;
    for (const event of ['pull_request', 'merge_group', 'push', 'workflow_dispatch']) {
      const onPr = event === 'pull_request' || event === 'merge_group';
      expect(exitCode('macos', event, 'success'), `${event} success`).toBe(0);
      expect(exitCode('macos', event, 'skipped'), `${event} skipped`).toBe(onPr ? 0 : 1);
      for (const bad of ['failure', 'cancelled']) expect(exitCode('macos', event, bad), `${event} ${bad}`).toBe(1);
      for (const os of ['ubuntu', 'windows']) expect(exitCode(os, event, 'skipped'), `${os} ${event} skipped`).toBe(1);
    }
  });

  // GitHub adds success() to an `if` without a status function, and success() is
  // false when any job up the needs chain was skipped, as test-macos is on pull
  // requests. Without !cancelled() these jobs would silently stop running there.
  it('package and build-binary run on pull requests although test-macos is skipped, and only after the 3 checks passed', () => {
    const jobs = parse(ci).jobs;
    const checks = ['build-and-test-ubuntu', 'build-and-test-macos', 'build-and-test-windows'];
    for (const job of ['package', 'build-binary']) {
      expect(jobs[job].needs, job).toEqual(checks);
      expect(jobs[job].if, job).toBe(`\${{ !cancelled() && github.event_name != 'merge_group' ${checks.map((c) => `&& needs.${c}.result == 'success'`).join(' ')} }}`);
    }
    // The macOS installers and every publishing job keep the implied success().
    for (const job of ['build-binary-macos', 'sign-windows', 'release', 'prerelease', 'npm-publish']) {
      expect(jobs[job].if, job).not.toMatch(/always\(\)|cancelled\(\)|failure\(\)/);
    }
    expect(jobs['build-binary-macos'].needs).toEqual(checks);
  });

  it('ci.yml builds the macOS installers only for pushes and v* tags, and the jobs that publish them wait for them', () => {
    const wf = parse(ci);
    const mac = wf.jobs['build-binary-macos'];
    expect(mac['runs-on']).toBe('${{ matrix.os }}');
    expect(mac.strategy).toEqual({ 'fail-fast': false, matrix: { include: [
      { os: 'macos-15', binary: 'apra-fleet-installer-darwin-arm64' },
      { os: 'macos-15-intel', binary: 'apra-fleet-installer-darwin-x64' },
    ] } });
    expect(mac.if).toBe("github.event_name == 'push' || startsWith(github.ref, 'refs/tags/v')");
    const build = mac.steps.find((s: { uses?: string }) => s.uses === './.github/actions/build-installer');
    // Never the node_modules cache: every build of this job can ship.
    expect(build.with).toEqual({ 'runner-label': '${{ matrix.os }}', binary: '${{ matrix.binary }}', cache: 'false' });
    const upload = mac.steps.find((s: { uses?: string }) => s.uses?.startsWith('actions/upload-artifact@'));
    expect(upload.with).toMatchObject({ name: '${{ matrix.binary }}', path: 'dist/${{ matrix.binary }}' });
    for (const job of ['prerelease', 'release']) {
      expect(wf.jobs[job].needs, job).toEqual(expect.arrayContaining(['build-binary', 'build-binary-macos']));
    }
    // No other ci.yml job asks for a macOS runner.
    const onMac = Object.entries(wf.jobs as Record<string, any>).filter(([, j]) =>
      [j['runs-on'], ...(j.strategy?.matrix?.include ?? []).map((i: { os?: string }) => i.os)]
        .some((l) => /^macos-/.test(String(l)))).map(([n]) => n);
    expect(onMac).toEqual(['test-macos', 'build-binary-macos']);
  });

  it('regression.yml macOS legs pin macos-15', () => {
    const reg = fs.readFileSync(path.join(repoRoot, '.github', 'workflows', 'regression.yml'), 'utf8');
    const macLabels = [...reg.matchAll(/\bmacos-[a-z0-9-]+/g)].map((m) => m[0]);
    expect(macLabels.length).toBeGreaterThan(0);
    expect(new Set(macLabels.filter((l) => !l.startsWith('macos-retry')))).toEqual(new Set(['macos-15']));
    for (const src of [ci, reg]) expect(src).not.toMatch(/(?:os|runs-on): macos-latest\b/);
  });

  it('a re-run of an older run never publishes or prunes prereleases once the branch has moved on', () => {
    const pre = jobBody(ci, 'prerelease');
    const guard = pre.indexOf('      - name: This commit is still the branch head\n        id: head\n');
    expect(guard).toBeGreaterThan(0);
    expect(pre).toContain('gh api "repos/$GH_REPO/git/ref/heads/$GITHUB_REF_NAME" --jq .object.sha');
    expect(pre).toContain('if [ "$HEAD_SHA" = "$GITHUB_SHA" ]; then');
    for (const step of ['Publish the prerelease (draft, upload, then publish)', 'Prune older prereleases and stale drafts of this branch']) {
      const at = pre.indexOf(`      - name: ${step}\n        if: steps.head.outputs.current == 'true'\n`);
      expect(at, `${step} must be gated on the head check`).toBeGreaterThan(guard);
    }
  });

  it('the nightly runs the full lane on Apple silicon macos-15, on a schedule and on dispatch, never cancelled', () => {
    const nightly = fs.readFileSync(path.join(repoRoot, '.github', 'workflows', 'macos-arm-nightly.yml'), 'utf8');
    expect(nightly).toMatch(/^on:\n  schedule:\n    - cron: '[^']+'\n  workflow_dispatch:\n/m);
    expect(nightly).toMatch(/^env:\n  APRA_TEST_LANE: full\n/m);
    expect(nightly).toContain('  group: ${{ github.workflow }}-${{ github.run_id }}\n  cancel-in-progress: false\n');
    const body = jobBody(nightly, 'test-macos-arm');
    expect(body).toMatch(/^    runs-on: macos-15$/m);
    expect(body).toContain('uses: ./.github/actions/build-and-test');
    expect(body).toContain('[ "$(uname -m)" = arm64 ]');
    // Not advisory: a test failure fails the run.
    expect(nightly).not.toContain('continue-on-error');
  });

  it('the nightly also builds and smoke-tests the Apple silicon installer as its own job, and publishes nothing', () => {
    const read = (...p: string[]) => fs.readFileSync(path.join(repoRoot, '.github', ...p), 'utf8');
    const nightly = parse(read('workflows', 'macos-arm-nightly.yml'));
    expect(Object.keys(nightly.jobs)).toEqual(['test-macos-arm', 'build-installer-macos-arm']);
    const job = nightly.jobs['build-installer-macos-arm'];
    expect(job['runs-on']).toBe('macos-15');
    // Independent of the test job: one failing never hides the other.
    expect(job.needs).toBeUndefined();
    expect(job.if).toBeUndefined();
    expect(job.steps.at(-1)).toMatchObject({
      uses: './.github/actions/build-installer',
      with: { 'runner-label': 'macos-15', binary: 'apra-fleet-installer-darwin-arm64', cache: 'false' },
    });
    expect(nightly.permissions).toEqual({ contents: 'read' });
    const action = read('actions', 'build-installer', 'action.yml');
    const publishes = /upload-artifact|gh release|npm publish|action-gh-release|continue-on-error|secrets\./;
    expect(read('workflows', 'macos-arm-nightly.yml')).not.toMatch(publishes);
    expect(action).not.toMatch(publishes);
    const steps = (parse(action).runs.steps as Array<{ name: string }>).map((s) => s.name);
    for (const smoke of ['version', 'help', 'workflow hello-world (no system Node)', 'workflow arg/error surface', 'workflow fleet-sprint --help (no system Node)']) {
      expect(steps).toContain(`Smoke test - ${smoke}`);
    }
  });
});
