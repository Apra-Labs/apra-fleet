import { describe, it, expect } from 'vitest';
// @ts-expect-error -- plain .mjs helper
import { decide, pickRunner, hostedLabel, isReal, MAX_RERUN_ATTEMPT, FALLBACK_RUNNER } from '../scripts/ci/main-guard-route.mjs';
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
const macTest = failed('test (macos-15-intel)', ['macos-15-intel']);

describe('main-guard route', () => {
  it('does nothing when no job failed', () => {
    expect(decide({ jobs: [ok('a'), ok('b')], attempt: 1 }).action).toBe('none');
  });

  it('leaves a run lost only to macOS capacity alone, at every attempt', () => {
    const jobs = [ok('test (ubuntu-latest, shard 1/2)'), lost('test (macos-15-intel)'), aggregatorFailed('macos-latest')];
    for (const attempt of [1, 2, 3]) {
      const d = decide({ jobs, attempt });
      expect(d.action).toBe('none');
      expect(d.reason).toMatch(/capacity/);
    }
  });

  it('never re-runs a run that macos-capacity-retry.yml re-runs', () => {
    // Whenever capacity-retry decides to re-run, main-guard must not also re-run.
    const capacityOnly = [lost('test (macos-15-intel)'), aggregatorFailed('macos-latest'), ok('x')];
    expect(capacityDecide(capacityOnly, 1).rerun).toBe(true);
    expect(decide({ jobs: capacityOnly, attempt: 1 }).action).toBe('none');
    // A real failure next to a capacity loss: capacity-retry refuses, main-guard owns it.
    const mixed = [linuxTest, lost('test (macos-15-intel)'), aggregatorFailed('macos-latest')];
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
    const d = decide({ jobs: [macTest], prevJobs: [lost('test (macos-15-intel)')], attempt: 2 });
    expect(d.action).toBe('rerun');
  });

  it('dispatches instead of re-running past the re-run limit', () => {
    const d = decide({ jobs: [macTest], prevJobs: [lost('test (macos-15-intel)')], attempt: MAX_RERUN_ATTEMPT + 1 });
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
});
