import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
// @ts-expect-error -- plain .mjs helper
import { decide, pickRunner, hostedLabel, isReal, previousScheduledRun, streakLength, MAX_RERUN_ATTEMPT, FALLBACK_RUNNER, REGRESSION_WORKFLOW, redStreak, redAlert, ARM_WORKFLOW, ALERT_HISTORY } from '../scripts/ci/main-guard-route.mjs';
// @ts-expect-error -- plain .mjs helper
import { decide as capacityDecide } from '../scripts/ci/capacity-retry.mjs';
// @ts-expect-error -- plain .mjs helper
import { alert as runAlert } from '../scripts/ci/red-alert.mjs';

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

// The nights of 12-23, 12-24 and 12-25, as the jobs API reported them: every
// unsuccessful job a macOS job cancelled with no steps, or skipped behind one.
describe('a nightly that stays red', () => {
  const ARM = 'build-installer (macos-15, apra-fleet-installer-darwin-arm64)';
  const UNDICI = 'undici-pack-install (macos-15)';
  const WIN = 'member-host-upgrade (windows-2022)';
  const skippedLegs = { name: 'fresh-install (macos-15, pass ${{ matrix.pass }})', conclusion: 'skipped', labels: [], steps: [] };
  const others = [ok('fresh-install (ubuntu-latest, pass U)'), ok(WIN, ['windows-2022'])];
  const noBuild = [...others, lost(ARM, 'macos-15'), lost(UNDICI, 'macos-15'), skippedLegs];
  const noLegs = [...others, ok(ARM, ['macos-15']), lost(UNDICI, 'macos-15'), ok('fresh-install (macos-15, pass A)', ['macos-15']),
    ...['U2', 'U', 'B'].map((p) => lost(`fresh-install (macos-15, pass ${p})`, 'macos-15'))];
  const winFailed = [ok(ARM, ['macos-15']), failed(WIN, ['windows-2022'])];
  const at = (day: number, jobs: unknown[], conclusion = 'failure') => ({ id: day, created_at: `2026-12-${day}T11:50:00Z`, conclusion, url: `https://run/${day}`, jobs });
  const all = (attempt: number, jobs: object[]) => jobs.map((j) => ({ ...j, run_attempt: attempt, html_url: `https://job/${attempt}` }));
  const masked = [...all(1, [failed(UNDICI, ['macos-15'])]), ...all(2, noBuild)];
  const nightly = { event: 'schedule', workflow: REGRESSION_WORKFLOW };
  const opts = { workflow: REGRESSION_WORKFLOW, runUrl: 'https://run', notify: 'owner' };

  it('alerts from the second red run on, without dispatching anything', () => {
    for (const streak of [2, 3]) {
      const d = decide({ ...nightly, jobs: noBuild, attempt: 2, streak });
      expect(d).toMatchObject({ action: 'red-alert', runner: '', failedJobs: [] });
    }
  });

  it('does not require the earlier runs to be capacity losses', () => {
    // Real failure, then capacity: the alert. Capacity, then real: routed as before.
    expect(decide({ ...nightly, jobs: noBuild, prevScheduledJobs: winFailed, attempt: 2, streak: 2 }).action).toBe('red-alert');
    expect(decide({ ...nightly, jobs: winFailed, prevScheduledJobs: noBuild, attempt: 1, streak: 2 }).action).toBe('rerun');
    expect(decide({ ...nightly, jobs: winFailed, prevScheduledJobs: winFailed, attempt: 1, streak: 2 }).action).toBe('dispatch');
  });

  it('does not alert on a streak of 1, or for push CI', () => {
    expect(decide({ ...nightly, jobs: noLegs, attempt: 2, streak: 1 }).action).toBe('none');
    expect(decide({ jobs: noBuild, attempt: 3, streak: 5 }).action).toBe('none');
    expect(redAlert(redStreak([at(23, noLegs)]), opts)).toBe('');
  });

  it('alerts on a red run with no failed job', () => {
    expect(decide({ ...nightly, jobs: [], attempt: 1, streak: 2 }).action).toBe('red-alert');
  });

  it('never re-runs or dispatches a run that did not conclude failure; it can only alert', () => {
    const cut = { ...failed(WIN, ['windows-2022']), conclusion: 'cancelled' };
    for (const conclusion of ['cancelled', 'timed_out']) {
      expect(decide({ ...nightly, jobs: [cut], prevJobs: [cut], prevScheduledJobs: [cut], attempt: 2, streak: 2, conclusion }).action).toBe('red-alert');
      expect(decide({ ...nightly, jobs: [cut], attempt: 1, streak: 1, conclusion }).action).toBe('none');
    }
  });

  it('waits while an immediate re-run of the attempt is pending', () => {
    expect(decide({ ...nightly, jobs: noBuild, attempt: 1, streak: 3 }).action).toBe('none');
    const arm = { event: 'schedule', workflow: ARM_WORKFLOW, streak: 2 };
    const jobs = [lost('test (macos-15 arm64, full lane)', 'macos-15')];
    for (const attempt of [1, 2]) expect(decide({ ...arm, jobs, attempt }).action).toBe('none');
    expect(decide({ ...arm, jobs, attempt: 3 }).action).toBe('red-alert');
  });

  it('says GitHub had no Mac, which jobs have not run and since when, and mentions once', () => {
    const streak = redStreak([at(25, noBuild), at(24, noBuild), at(23, noLegs)]);
    expect(streak).toMatchObject({ length: 3, id: 23, since: '2026-12-23', onlyCapacity: true });
    const text = redAlert(streak, opts);
    expect(text.split('\n')[0]).toBe('<!-- main-guard:red-alert since=23 -->');
    expect(text.match(/@owner/g)).toHaveLength(1);
    expect(text).toContain('GitHub had no Mac free');
    expect(text).toContain('3 consecutive scheduled runs on main, since 2026-12-23');
    // The arm64 installer did build on 12-23; it has not run since 12-24.
    expect(text).toContain(`- \`${ARM}\`: first missed in the run of 2026-12-24`);
    expect(text).toContain(`- \`${UNDICI}\`: first missed in the run of 2026-12-23`);
    // Some macOS legs ran on 12-23 (pass A), so the whole group is out since 12-24.
    expect(text).toContain('- `fresh-install (macos-15)`: first missed in the run of 2026-12-24');
    expect(text).not.toContain('${{');
  });

  it('follows a matrix leg back through a night where the whole group was skipped', () => {
    const streak = redStreak([at(24, noLegs), at(23, noBuild)]);
    expect(streak.notRun).toContainEqual({ name: 'fresh-install (macos-15, pass U)', since: '2026-12-23' });
  });

  it('capacity after a real failure: says it is not only a shortage and names the failure', () => {
    const text = redAlert(redStreak([at(25, noBuild), at(24, winFailed)]), opts);
    expect(text).toContain('This is not only a Mac shortage');
    expect(text).not.toContain('only for that reason');
    expect(text).not.toContain('no job failed in its steps');
    expect(text).toContain(`- 2026-12-24: \`${WIN}\` (https://run/24)`);
    expect(text).toContain(`- \`${UNDICI}\`: first missed in the run of 2026-12-25`);
  });

  it('a failure hidden by its own lost re-run is named with its attempt and link', () => {
    const streak = redStreak([at(25, masked), at(24, noBuild)]);
    expect(streak).toMatchObject({ onlyCapacity: false, masked: [{ name: UNDICI, attempt: 1, url: 'https://job/1' }] });
    const text = redAlert(streak, opts);
    expect(text).toContain('the re-run then got no Mac');
    expect(text).toContain(`- \`${UNDICI}\`: failed in attempt 1 (https://job/1)`);
    expect(text).not.toContain(`- \`${UNDICI}\`: first missed`);
    expect(text).not.toContain('only for that reason');
  });

  it('keeps naming a hidden failure from an earlier night', () => {
    const streak = redStreak([at(25, noBuild), at(24, masked)]);
    expect(streak.onlyCapacity).toBe(false);
    const text = redAlert(streak, opts);
    expect(text).not.toContain('only for that reason');
    expect(text).toContain(`- 2026-12-24: \`${UNDICI}\`: failed in attempt 1 (https://job/1), and the re-run then got no Mac`);
  });

  it('does not list a group as skipped when a later attempt ran its legs', () => {
    const jobs = [...all(1, [skippedLegs, lost(ARM, 'macos-15')]), ...all(2, noLegs)];
    const streak = redStreak([at(23, jobs), at(22, noBuild)]);
    expect(streak.skipped).toEqual([]);
    expect(streak.notRun.map((j: { name: string }) => j.name)).toContain('fresh-install (macos-15, pass U)');
  });

  it('does not wait for a retry that a timed out run never gets', () => {
    for (const workflow of [REGRESSION_WORKFLOW, ARM_WORKFLOW]) {
      const d = decide({ event: 'schedule', workflow, jobs: [lost('test (macos-15 arm64, full lane)', 'macos-15')], attempt: 1, streak: 2, conclusion: 'timed_out' });
      expect(d.action, workflow).toBe('red-alert');
    }
  });

  it('a flake that passed on its re-run does not count against the shortage', () => {
    const flake = [...all(1, [failed(WIN, ['windows-2022'])]), ...all(2, noBuild)];
    expect(redStreak([at(25, flake), at(24, noBuild)])).toMatchObject({ onlyCapacity: true, masked: [] });
  });

  it('lists what did not succeed in a cancelled run', () => {
    const cut = { ...failed(WIN, ['windows-2022']), conclusion: 'cancelled' };
    const text = redAlert(redStreak([at(25, [cut], 'cancelled'), at(24, noBuild)]), opts);
    expect(text).toContain('concluded `cancelled`');
    expect(text).toContain(`- \`${WIN}\` (stopped while running (a time limit or a cancel))`);
  });

  it('counts and names a streak longer than the runs whose jobs were read', () => {
    const history = Array.from({ length: ALERT_HISTORY }, (_, i) => at(28 - i, noBuild));
    const older = [{ id: 7, created_at: '2026-11-20T11:50:00Z' }, { id: 6, created_at: '2026-11-19T11:50:00Z' }];
    const streak = redStreak(history, older);
    expect(streak).toMatchObject({ length: ALERT_HISTORY + 2, id: 6, since: '2026-11-19' });
    expect(redAlert(streak, opts)).toMatch(/first missed in the run of \S+ or earlier/);
  });

  it('says a cancelled run may not be a shortage', () => {
    const text = redAlert(redStreak([at(25, noBuild, 'cancelled'), at(24, noBuild)]), opts);
    expect(text).toContain('concluded `cancelled`, so the cause may not be a Mac shortage');
    expect(text).toContain('Cancelled before any step started');
    expect(text).not.toContain('GitHub had no Mac free');
  });

  it('states the conclusion of a run without a failed job', () => {
    const text = redAlert(redStreak([at(25, [], 'startup_failure'), at(24, [], 'startup_failure')]), opts);
    expect(text).toContain('No job in the latest run reported a failure; the run concluded `startup_failure`');
    expect(text).not.toContain('read the whole list');
    expect(text).not.toContain('will not re-run');
  });

  it('promises a sweep re-run only when the sweep will do one', () => {
    const now = Date.parse('2026-12-25T13:00:00Z');
    const say = (history: unknown[], when = now) => redAlert(redStreak(history), { ...opts, now: when });
    const promise = 'The sweep is due to try the lost jobs again';
    expect(say([at(25, noBuild), at(24, noBuild)])).toContain(promise);
    for (const text of [
      say([at(25, noBuild, 'cancelled'), at(24, noBuild)]),
      say([at(25, masked), at(24, noBuild)]),
      say([at(25, [...noBuild, failed(WIN, ['windows-2022'])]), at(24, noBuild)]),
      say([at(25, all(6, noBuild)), at(24, noBuild)]),
      // Under 20h old, but no tick falls before it is too old.
      say([at(25, noBuild), at(24, noBuild)], Date.parse('2026-12-26T05:26:00Z')),
    ]) {
      expect(text).not.toContain(promise);
      expect(text).toContain('The sweep will not re-run this run.');
    }
  });

  it('lists an earlier night that was cancelled or had no job, so the headline has something behind it', () => {
    const cancelled = redAlert(redStreak([at(25, noBuild), at(24, noBuild, 'cancelled')]), opts);
    expect(cancelled).toContain('- 2026-12-24: concluded `cancelled`, with no job that reported a failure (https://run/24)');
    const empty = redAlert(redStreak([at(25, noBuild), at(24, [], 'startup_failure')]), opts);
    expect(empty).toContain('- 2026-12-24: concluded `startup_failure`, with no job that reported a failure (https://run/24)');
    expect(redAlert(redStreak([at(25, noBuild), at(24, noBuild)]), opts)).not.toContain('Earlier runs of this streak');
  });

  // A job over timeout-minutes concludes `cancelled`, and so may its run.
  const hang = { ...failed(WIN, ['windows-2022']), conclusion: 'cancelled' };

  it('dispatches for a hang followed by a failure, across nights and attempts', () => {
    const night = { ...nightly, jobs: [failed(WIN, ['windows-2022'])], prevScheduledJobs: [hang], attempt: 1, streak: 2 };
    expect(decide(night).action).toBe('dispatch');
    for (const event of ['schedule', 'push']) {
      expect(decide({ ...nightly, event, jobs: [failed(WIN, ['windows-2022'])], prevJobs: [hang], attempt: 2 }).action).toBe('dispatch');
    }
  });

  it('names a hang followed by a lost re-run, and blames neither a person nor the shortage', () => {
    const mac = 'undici-pack-install (macos-15)';
    const hung = { ...failed(mac, ['macos-15']), conclusion: 'cancelled', run_attempt: 1 };
    const jobs = [hung, ...noBuild.map((j) => ({ ...j, run_attempt: 2 }))];
    const text = redAlert(redStreak([at(25, jobs), at(24, jobs, 'cancelled')]), opts);
    expect(text).toContain(`\`${mac}\`: stopped while running (a time limit or a cancel) in attempt 1`);
    expect(text).not.toContain('GitHub had no Mac free:');
    const earlier = redAlert(redStreak([at(25, noBuild), at(24, [hang], 'cancelled')]), opts);
    expect(earlier).toContain(`\`${WIN}\`, stopped while running (a time limit or a cancel)`);
    expect(redAlert(redStreak([at(25, [hang], 'cancelled'), at(24, noBuild)]), opts)).toContain('a job time limit, a person or a concurrency rule');
  });
});

describe('main-guard red-streak alert wiring', () => {
  const dir = path.join(__dirname, '..', '.github', 'workflows');
  const read = (f: string) => fs.readFileSync(path.join(dir, f), 'utf8').replace(/\r\n/g, '\n');
  const wf = read('main-guard.yml');
  const job = wf.slice(wf.indexOf('\n  red-alert:\n'), wf.indexOf('\n  claim:\n'));
  const route = wf.slice(wf.indexOf('\n  route:\n'), wf.indexOf('\n  red-alert:\n'));

  it('names the nightlies exactly', () => {
    expect(read('macos-arm-nightly.yml')).toContain(`name: ${ARM_WORKFLOW}\n`);
    expect(read('regression.yml')).toContain(`name: ${REGRESSION_WORKFLOW}\n`);
  });

  it('routes every red scheduled run, and only failed push runs, passing conclusions and streak', () => {
    expect(route).toContain("github.event.workflow_run.conclusion == 'failure' ||\n");
    expect(route).toContain("(github.event.workflow_run.event == 'schedule' &&\n");
    expect(route).toContain('!contains(fromJSON(\'["success", "skipped", "neutral"]\'), github.event.workflow_run.conclusion)');
    expect(route).toContain('--conclusion "$CONCLUSION" --streak "${STREAK:-1}"');
  });

  it('runs only for the alert action, can write issues and nothing else, and holds no secret', () => {
    expect(job).toContain("if: needs.route.outputs.action == 'red-alert'\n");
    expect(job).toContain('permissions:\n      actions: read\n      contents: read\n      issues: write\n');
    expect(job).toContain('run: node scripts/ci/red-alert.mjs\n');
    expect(job).toContain('CONCLUSION: ${{ github.event.workflow_run.conclusion }}');
    expect(job).not.toMatch(/environment:|secrets\.|\bref:|head_sha/);
    expect(job).not.toContain('group: main-autofix');
    expect(wf).toContain('startswith("<!-- main-guard:streak-alert") or startswith("<!-- main-guard:red-alert")');
    expect(wf).toContain("if: needs.route.outputs.action == 'dispatch'\n");
  });
});

describe('red-alert.mjs against a stubbed gh', () => {
  const BOT = 'github-actions[bot]';
  const marker = '<!-- main-guard:workflow=Regression - install/upgrade proof -->';
  const env = { GH_REPO: 'o/r', WORKFLOW_ID: '1', WORKFLOW_NAME: REGRESSION_WORKFLOW, RUN_ID: '100', RUN_ATTEMPT: '2',
    RUN_CREATED_AT: '2026-12-25T11:00:00Z', RUN_URL: 'https://run', CONCLUSION: 'failure', ISSUE_MARKER: marker, MARKER_AUTHOR: BOT, NOTIFY: 'owner' };
  const lostJob = { name: 'undici-pack-install (macos-15)', conclusion: 'cancelled', labels: ['macos-15'], steps: [], run_attempt: 2 };
  const day = (n: number) => new Date(Date.parse('2026-12-25T11:00:00Z') - n * 86_400_000).toISOString().replace('.000Z', 'Z');
  // `reds` red scheduled runs before the current one, then a green one.
  const stub = ({ reds = 1, issues = [] as object[], comments = [] as object[], repoComments = [] as object[], newer = false } = {}) => {
    const writes: Array<{ to: string; body: string }> = [];
    const runs = [
      { id: 100, created_at: day(0), conclusion: 'failure', run_attempt: 2 },
      ...Array.from({ length: reds }, (_, i) => ({ id: 99 - i, created_at: day(i + 1), conclusion: 'failure', run_attempt: 2 })),
      { id: 1, created_at: day(reds + 1), conclusion: 'success', run_attempt: 1 },
    ];
    const page = <T,>(url: string, items: T[]) => {
      const n = Number(/[?&]page=(\d+)/.exec(url)![1]);
      const size = Number(/per_page=(\d+)/.exec(url)![1]);
      return items.slice((n - 1) * size, n * size);
    };
    const gh = (args: string[]) => {
      if (args[0] === 'label') return '';
      const method = args.includes('-X') ? args[args.indexOf('-X') + 1] : args.includes('-f') ? 'POST' : 'GET';
      const url = args[method === 'PATCH' ? 3 : 1];
      if (method !== 'GET') {
        writes.push({ to: `${method} ${url}`, body: args.find((a) => a.startsWith('body='))!.slice(5) });
        return JSON.stringify({ number: 77 });
      }
      if (url.includes('status=success')) return JSON.stringify({ workflow_runs: newer ? [{ created_at: '2026-12-26T11:00:00Z', html_url: 'u' }] : [] });
      if (url.includes('/workflows/')) return JSON.stringify({ workflow_runs: page(url, runs) });
      if (url.includes('/jobs?')) return JSON.stringify({ jobs: page(url, [lostJob]) });
      if (url.includes('/issues/comments?')) return JSON.stringify(page(url, repoComments));
      if (/\/issues\/\d+\/comments/.test(url)) return JSON.stringify(page(url, comments));
      if (url.includes('/issues?')) return JSON.stringify(page(url, issues));
      throw new Error(`unexpected ${url}`);
    };
    return { gh, writes };
  };
  const go = (opts: Parameters<typeof stub>[0]) => {
    const { gh, writes } = stub(opts);
    runAlert({ gh, env, now: () => Date.parse('2026-12-25T13:00:00Z'), log: () => {} });
    return writes;
  };
  const open = [{ number: 50, user: { login: BOT }, body: marker }];

  it('takes no issue by someone else and no pull request for its own', () => {
    for (const other of [{ ...open[0], user: { login: 'someone' } }, { ...open[0], pull_request: {} }]) {
      expect(go({ issues: [other] })[0].to).toBe('POST repos/o/r/issues');
    }
  });
  const comment = (body: string, login = BOT) => ({ id: 900, user: { login }, body });

  it('opens the issue and posts one comment with one mention', () => {
    const writes = go({});
    expect(writes.map((w) => w.to)).toEqual(['POST repos/o/r/issues', 'POST repos/o/r/issues/77/comments']);
    expect(writes[0].body).toContain(marker);
    expect(writes[1].body.split('\n')[0]).toBe('<!-- main-guard:red-alert since=99 -->');
    expect(writes[1].body.match(/@owner/g)).toHaveLength(1);
  });

  it('edits its own comment, ignores a marker by someone else, and keeps quiet after claim mentioned', () => {
    expect(go({ issues: open, comments: [comment('<!-- main-guard:red-alert since=99 -->')] }).map((w) => w.to)).toEqual(['PATCH repos/o/r/issues/comments/900']);
    expect(go({ issues: open, comments: [comment('<!-- main-guard:red-alert since=99 -->', 'someone')] }).map((w) => w.to)).toEqual(['POST repos/o/r/issues/50/comments']);
    const after = go({ issues: open, comments: [comment('<!-- main-guard:streak-alert -->')] });
    expect(after[0].body).not.toContain('@owner');
  });

  it('does nothing when a newer run is green or the previous one was', () => {
    expect(go({ newer: true })).toEqual([]);
    expect(go({ reds: 0 })).toEqual([]);
  });

  it('keeps one marker however long the streak grows, so a closed issue stays closed', () => {
    // Longer than one page of runs: the first red run is 150 nights back.
    for (const reds of [150, 151]) {
      const first = 99 - (reds - 1);
      expect(go({ reds })[1].body).toContain(`since=${first} -->`);
      expect(go({ reds, repoComments: [comment(`<!-- main-guard:red-alert since=${first} -->\ntext`)] })).toEqual([]);
    }
  });
});
