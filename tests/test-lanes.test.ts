import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
// @ts-expect-error -- plain .mjs helper shared with the test runners
import * as lanes from '../scripts/test-lanes.mjs';

// The lane manifest (scripts/test-lanes.mjs) decides which test files a run
// selects. These checks fail when a test file belongs to no lane (it would
// silently never run), when a manifest entry matches no file (a rename left
// it behind), or when the lane/shard plumbing loses a suite.

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const seRoot = path.join(repoRoot, 'packages', 'apra-fleet-se');

describe('test lanes: every test file runs somewhere', () => {
  const all: string[] = lanes.allVitestFiles(repoRoot);
  const regression = new Set<string>(lanes.REGRESSION_ONLY_VITEST.map((r: { file: string }) => r.file));

  it('discovers the vitest files', () => {
    expect(all.length).toBeGreaterThan(500);
    expect(all).toContain('tests/test-lanes.test.ts');
  });

  it('on every OS, every vitest file is in the full lane or the env-gated regression set', () => {
    for (const platform of ['linux', 'win32', 'darwin']) {
      const fullExcludes = new Set<string>(lanes.vitestLaneExcludes({ lane: 'full', platform, root: repoRoot }));
      const coreExcludes: string[] = lanes.vitestLaneExcludes({ lane: 'core', platform, root: repoRoot });
      const inNoLane = all.filter((f) => fullExcludes.has(f) && !regression.has(f));
      expect(inNoLane, `${platform}: files no lane runs`).toEqual([]);
      const coreOnlyGap = coreExcludes.filter((f) => fullExcludes.has(f) || regression.has(f));
      expect(coreOnlyGap, `${platform}: files the core lane leaves out that the full lane does not pick up`).toEqual([]);
    }
  });

  it('every env-gated file exists and a regression workflow sets its variable', () => {
    const workflows = fs.readdirSync(path.join(repoRoot, '.github', 'workflows'))
      .map((f) => fs.readFileSync(path.join(repoRoot, '.github', 'workflows', f), 'utf8'))
      .join('\n');
    for (const { file, env } of lanes.REGRESSION_ONLY_VITEST as Array<{ file: string; env: string }>) {
      expect(all, `${file} is listed as env-gated but does not exist`).toContain(file);
      expect(workflows, `${file} is gated on ${env}, but no workflow sets ${env}: '1', so it never runs`)
        .toMatch(new RegExp(`${env}:\\s*'1'`));
    }
  });

  it('every manifest entry matches at least one test file', () => {
    for (const file of lanes.FULL_ONLY_VITEST as string[]) {
      expect(all, `FULL_ONLY_VITEST entry ${file} matches no test file`).toContain(file);
    }
    for (const pattern of lanes.LINUX_ONLY_IN_CORE_VITEST as string[]) {
      const hits = fs.globSync(pattern, { cwd: repoRoot });
      expect(hits.length, `LINUX_ONLY_IN_CORE_VITEST pattern ${pattern} matches no file`).toBeGreaterThan(0);
    }
  });

  it('core on Linux leaves out only the full-only files; off Linux also the KB set, but not its keep-on-every-OS files', () => {
    expect(lanes.vitestLaneExcludes({ lane: 'core', platform: 'linux', root: repoRoot })).toEqual(lanes.FULL_ONLY_VITEST);
    const win: string[] = lanes.vitestLaneExcludes({ lane: 'core', platform: 'win32', root: repoRoot });
    expect(win).toEqual(expect.arrayContaining(lanes.FULL_ONLY_VITEST));
    expect(win).toContain('tests/knowledge/kb-tombstone-import.test.ts');
    expect(win).toContain('tests/memory-contract-roundtrip.test.ts');
    for (const kept of [
      'tests/knowledge/kb-live-secret-e2e.test.ts',
      'tests/knowledge/kb-http-live-secret.test.ts',
      'tests/knowledge/live-secret-windows-launch.test.ts',
      'tests/knowledge/kb-remote-member-bible-view-win.test.ts',
      'tests/code-index-corrupt-real-gitnexus.test.ts',
      'tests/knowledge/kb-keyword-index-upgrade.test.ts',
      'tests/knowledge/kb-member-own-scope.test.ts',
      'tests/memory-contract-fixture-sanitation.test.ts',
    ]) {
      expect(win, `${kept} must not be left out of the core lane off Linux`).not.toContain(kept);
    }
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
});

describe('test lanes: apra-fleet-se', () => {
  const all: string[] = fs.readdirSync(path.join(seRoot, 'test')).filter((f) => f.endsWith('.test.mjs')).map((f) => `test/${f}`).sort();
  const isFullOnly = (f: string) => (lanes.FULL_ONLY_SE_SUFFIXES as string[]).some((s) => f.endsWith(`${s}.test.mjs`));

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
