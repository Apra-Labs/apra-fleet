import { describe, it, expect } from 'vitest';
// @ts-expect-error -- plain .mjs helper
import { decide, pickRunner, hostedLabel, isReal, previousScheduledRun, streakLength, MAX_RERUN_ATTEMPT, FALLBACK_RUNNER, REGRESSION_WORKFLOW } from '../scripts/ci/main-guard-route.mjs';
// @ts-expect-error -- plain .mjs helper
import { decide as capacityDecide } from '../scripts/ci/capacity-retry.mjs';

// main-guard.yml routes a failed main CI run: leave capacity loss to
// macos-capacity-retry.yml, re-run a real failure once, then dispatch the
// autofix agent on the failed job's own GitHub-hosted runner, Linux first.

const steps = (...s: Array<[string, string | null]>) => s.map(([status, conclusion], i) => ({ name: `s${i}`, status, conclusion }));
const ran = steps(['completed', 'success'], ['completed', 'success']);
const failedSteps = steps(['completed', 'success'], ['completed', 'failure']);
const ok = (name: string, labels = ['ubuntu-latest']) => ({ name, conclusion: 'success', labels, steps: ran });
const failed = (name: string, labels: string[]) => ({ name, conclusion: 'failure', labels, steps: failedSteps });
const lost = (name: string, label = 'macos-15-intel') => ({ name, conclusion: 'cancelled', labels: [label], runner_name: '', steps: [] });
const aggregatorFailed = (os: string) => ({ name: `build-and-test (${os})`, conclusion: 'failure', labels: ['ubuntu-latest'], steps: ran });

const linuxTest = failed('test (ubuntu-latest, shard 1/2)', ['ubuntu-latest']);
const windowsTest = failed('test (windows-latest)', ['windows-latest']);
const macTest = failed('test (macos-15-intel, shard 1/2)', ['macos-15-intel']);

describe('main-guard route', () => {
  it('does nothing when no job failed', () => {
    expect(decide({ jobs: [ok('a'), ok('b')], attempt: 1 }).action).toBe('none');
  });

  it('leaves a run lost only to macOS capacity alone, at every attempt', () => {
    const jobs = [ok('test (ubuntu-latest, shard 1/2)'), lost('test (macos-15-intel, shard 1/2)'), aggregatorFailed('macos-latest')];
    for (const attempt of [1, 2, 3]) {
      const d = decide({ jobs, attempt });
      expect(d.action).toBe('none');
      expect(d.reason).toMatch(/capacity/);
    }
  });

  it('never re-runs a run that macos-capacity-retry.yml re-runs', () => {
    // Whenever capacity-retry decides to re-run, main-guard must not also re-run.
    const capacityOnly = [lost('test (macos-15-intel, shard 1/2)'), aggregatorFailed('macos-latest'), ok('x')];
    expect(capacityDecide(capacityOnly, 1).rerun).toBe(true);
    expect(decide({ jobs: capacityOnly, attempt: 1 }).action).toBe('none');
    // A real failure next to a capacity loss: capacity-retry refuses, main-guard owns it.
    const mixed = [linuxTest, lost('test (macos-15-intel, shard 1/2)'), aggregatorFailed('macos-latest')];
    expect(capacityDecide(mixed, 1).rerun).toBe(false);
    expect(decide({ jobs: mixed, attempt: 1 }).action).toBe('rerun');
  });

  it('re-runs a first real failure once', () => {
    const d = decide({ jobs: [linuxTest, aggregatorFailed('ubuntu-latest')], attempt: 1 });
    expect(d.action).toBe('rerun');
    expect(d.failedJobs).toEqual(['test (ubuntu-latest, shard 1/2)']);
  });

  it('dispatches when the same job failed for real again after the re-run', () => {
    const d = decide({ jobs: [linuxTest], prevJobs: [linuxTest], attempt: 2 });
    expect(d).toMatchObject({ action: 'dispatch', runner: 'ubuntu-latest' });
  });

  it('re-runs once more when the earlier attempt was only a capacity loss', () => {
    // attempt 1: macOS lost (capacity-retry re-ran it); attempt 2: the macOS test now really fails.
    const d = decide({ jobs: [macTest], prevJobs: [lost('test (macos-15-intel, shard 1/2)')], attempt: 2 });
    expect(d.action).toBe('rerun');
  });

  it('dispatches instead of re-running past the re-run limit', () => {
    const d = decide({ jobs: [macTest], prevJobs: [lost('test (macos-15-intel, shard 1/2)')], attempt: MAX_RERUN_ATTEMPT + 1 });
    expect(d).toMatchObject({ action: 'dispatch', runner: 'macos-15-intel' });
  });

  it('runs the agent on Linux when Linux is among several failed OSes', () => {
    const all = [macTest, windowsTest, linuxTest];
    expect(decide({ jobs: all, prevJobs: all, attempt: 2 })).toMatchObject({ action: 'dispatch', runner: 'ubuntu-latest' });
    expect(decide({ jobs: all, prevJobs: all, attempt: 2 }).failedJobs).toHaveLength(3);
  });

  it('runs the agent on Windows for a Windows-only or Windows+macOS failure', () => {
    expect(decide({ jobs: [windowsTest], prevJobs: [windowsTest], attempt: 2 }).runner).toBe('windows-latest');
    const both = [macTest, windowsTest];
    expect(decide({ jobs: both, prevJobs: both, attempt: 2 }).runner).toBe('windows-latest');
  });

  it('runs the agent on the failed macOS label for a macOS-only failure', () => {
    expect(decide({ jobs: [macTest], prevJobs: [macTest], attempt: 2 }).runner).toBe('macos-15-intel');
  });

  it('keeps the exact hosted label, e.g. an ARM Linux runner', () => {
    const arm = failed('build-binary (ubuntu-24.04-arm)', ['ubuntu-24.04-arm']);
    expect(pickRunner([arm])).toBe('ubuntu-24.04-arm');
  });

  it('never routes to a self-hosted runner', () => {
    expect(hostedLabel({ labels: ['self-hosted', 'linux', 'apra-fleet-autofix'] })).toBeNull();
    expect(pickRunner([failed('x', ['self-hosted', 'linux'])])).toBe(FALLBACK_RUNNER);
    expect(pickRunner([{ name: 'y', conclusion: 'failure' }])).toBe(FALLBACK_RUNNER);
  });

  it('counts a timeout or a cancel after a step started as a real failure, an aggregator failure not', () => {
    expect(isReal({ name: 't', conclusion: 'timed_out', labels: ['ubuntu-latest'], steps: ran })).toBe(true);
    expect(isReal({ ...lost('t'), steps: steps(['completed', 'cancelled']) })).toBe(true);
    expect(isReal(aggregatorFailed('windows-latest'))).toBe(false);
  });

  it('refuses a bad attempt number', () => {
    expect(decide({ jobs: [linuxTest], attempt: Number.NaN }).action).toBe('none');
  });
  it('ignores events other than push and schedule', () => {
    expect(decide({ jobs: [linuxTest], attempt: 1, event: 'workflow_dispatch' }).action).toBe('none');
    expect(decide({ jobs: [linuxTest], attempt: 1, event: 'pull_request' }).action).toBe('none');
  });
});

describe('main-guard route for scheduled (nightly) runs', () => {
  const undici = failed('undici-pack-install (windows-2022)', ['windows-2022']);
  const nightly = { event: 'schedule', workflow: REGRESSION_WORKFLOW };

  it('dispatches at once when the same job failed for real in the previous scheduled run', () => {
    const d = decide({ ...nightly, jobs: [undici], prevScheduledJobs: [undici], attempt: 1 });
    expect(d).toMatchObject({ action: 'dispatch', runner: 'windows-2022', failedJobs: ['undici-pack-install (windows-2022)'] });
    expect(d.reason).toMatch(/previous scheduled run/);
  });

  it('re-runs once when the previous scheduled run was green or failed elsewhere', () => {
    expect(decide({ ...nightly, jobs: [undici], prevScheduledJobs: [ok('undici-pack-install (windows-2022)')], attempt: 1 }).action).toBe('rerun');
    expect(decide({ ...nightly, jobs: [undici], prevScheduledJobs: [linuxTest], attempt: 1 }).action).toBe('rerun');
    expect(decide({ ...nightly, jobs: [undici], attempt: 1 }).action).toBe('rerun');
  });

  it('does not count a capacity loss in the previous scheduled run as a repeat', () => {
    const d = decide({ event: 'schedule', workflow: 'macOS Apple silicon - full lane nightly', jobs: [macTest], prevScheduledJobs: [lost('test (macos-15-intel, shard 1/2)')], attempt: 1 });
    expect(d.action).toBe('rerun');
  });

  it('dispatches a nightly that failed again after its re-run', () => {
    expect(decide({ ...nightly, jobs: [undici], prevJobs: [undici], attempt: 2 })).toMatchObject({ action: 'dispatch', runner: 'windows-2022' });
  });

  it('judges the two jobs of the Apple silicon nightly separately, by job name', () => {
    const arm = { event: 'schedule', workflow: 'macOS Apple silicon - full lane nightly', attempt: 1 };
    const test = failed('test (macos-15 arm64, full lane)', ['macos-15']);
    const build = failed('build-installer (macos-15 arm64)', ['macos-15']);
    // A build failure alone is a real failure, re-run once and then dispatched.
    expect(decide({ ...arm, jobs: [ok(test.name), build] })).toMatchObject({ action: 'rerun', failedJobs: [build.name] });
    expect(decide({ ...arm, jobs: [ok(test.name), build], prevJobs: [build], attempt: 2 })).toMatchObject({ action: 'dispatch', runner: 'macos-15' });
    // Last night's test failure is no repeat of tonight's build failure.
    expect(decide({ ...arm, jobs: [ok(test.name), build], prevScheduledJobs: [test] }).action).toBe('rerun');
    expect(decide({ ...arm, jobs: [ok(test.name), build], prevScheduledJobs: [build] }).action).toBe('dispatch');
    // A build failure next to a lost test job is handled here (capacity-retry leaves it).
    expect(decide({ ...arm, jobs: [lost(test.name, 'macos-15'), build] })).toMatchObject({ action: 'rerun', failedJobs: [build.name] });
    // Capacity loss of either job alone belongs to macos-capacity-retry.yml.
    expect(decide({ ...arm, jobs: [ok(test.name), lost(build.name, 'macos-15')] }).action).toBe('none');
  });

  it('leaves a macOS-only first attempt of the regression workflow to regression-macos-retry.yml', () => {
    const macRegression = failed('fresh-install (macos-15, A)', ['macos-15']);
    const d = decide({ ...nightly, jobs: [macRegression], attempt: 1 });
    expect(d.action).toBe('none');
    expect(d.reason).toMatch(/regression-macos-retry/);
    // Its re-run (attempt 2) failing again is dispatched as usual.
    expect(decide({ ...nightly, jobs: [macRegression], prevJobs: [macRegression], attempt: 2 }).action).toBe('dispatch');
    // A repeat of last night's failure still dispatches at once.
    expect(decide({ ...nightly, jobs: [macRegression], prevScheduledJobs: [macRegression], attempt: 1 }).action).toBe('dispatch');
    // Another workflow, or a non-macOS failure next to it, is re-run here.
    expect(decide({ event: 'schedule', workflow: 'macOS Apple silicon - full lane nightly', jobs: [macRegression], attempt: 1 }).action).toBe('rerun');
    expect(decide({ ...nightly, jobs: [macRegression, undici], attempt: 1 }).action).toBe('rerun');
  });

  it('regression run whose macOS build did not finish: its skipped legs never trigger a re-run or the agent here', () => {
    const build = 'build-installer (macos-15, apra-fleet-installer-darwin-arm64)';
    const skippedLegs = { name: 'fresh-install (macos-15, pass ${{ matrix.pass }})', conclusion: 'skipped', labels: [], steps: [] };
    const others = [ok('fresh-install (windows-2022, pass U)'), ok('fresh-install (ubuntu-latest, pass U)')];
    expect(decide({ ...nightly, jobs: [lost(build, 'macos-15'), skippedLegs, ...others], attempt: 1 }).action).toBe('none');
    const d = decide({ ...nightly, jobs: [failed(build, ['macos-15']), skippedLegs, ...others], attempt: 1 });
    expect(d.action).toBe('none');
    expect(d.reason).toMatch(/regression-macos-retry/);
  });

  it('ignores the previous scheduled run for push runs', () => {
    expect(decide({ jobs: [linuxTest], prevScheduledJobs: [linuxTest], attempt: 1 }).action).toBe('rerun');
  });
});

describe('previous scheduled run and red streak', () => {
  const run = (id: number, day: number, conclusion: string) => ({ id, created_at: `2026-12-${String(day).padStart(2, '0')}T04:47:00Z`, conclusion });
  const current = { id: 18, createdAt: '2026-12-18T04:47:00Z' };
  const runs = [run(18, 18, 'failure'), run(17, 17, 'failure'), run(16, 16, 'failure'), run(15, 15, 'success'), run(14, 14, 'failure')];

  it('picks the newest earlier run, never the current one', () => {
    expect(previousScheduledRun(runs, current)?.id).toBe(17);
    expect(previousScheduledRun([run(18, 18, 'failure')], current)).toBeNull();
    // Unsorted input and a newer run (a later night) are handled.
    expect(previousScheduledRun([run(15, 15, 'success'), run(19, 19, 'failure'), run(16, 16, 'failure')], current)?.id).toBe(16);
  });

  it('counts consecutive red scheduled runs including the current one', () => {
    expect(streakLength(runs, current)).toBe(3);
    expect(streakLength([run(17, 17, 'success')], current)).toBe(1);
    expect(streakLength([], current)).toBe(1);
    expect(streakLength([run(17, 17, 'timed_out'), run(16, 16, 'cancelled'), run(15, 15, 'success')], current)).toBe(3);
  });
});
