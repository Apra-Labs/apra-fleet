import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
// @ts-expect-error -- plain .mjs helper
import { decide, neverStarted, capacityLost, MAX_ATTEMPTS } from '../scripts/ci/capacity-retry.mjs';

// A run is re-run only when a macOS job in it was lost to runner capacity
// (cancelled before any step started). A real failure must never be re-run.

const steps = (...s: Array<[string, string | null]>) => s.map(([status, conclusion], i) => ({ name: `s${i}`, status, conclusion }));
const ran = steps(['completed', 'success'], ['completed', 'success']);
const ok = (name: string, labels = ['ubuntu-latest']) => ({ name, conclusion: 'success', labels, steps: ran });
const skipped = (name: string) => ({ name, conclusion: 'skipped', labels: ['ubuntu-latest'], steps: [] });
// Shapes of real capacity losses: a macOS job cancelled with no runner and no steps.
const lost = (name: string, label = 'macos-15') => ({ name, conclusion: 'cancelled', labels: [label], runner_name: '', steps: [] });
const aggregatorFailed = (os: string) => ({ name: `build-and-test (${os})`, conclusion: 'failure', labels: ['ubuntu-latest'], steps: ran });

describe('capacity retry decision', () => {
  it('re-runs the nightly when its macOS job was never picked up', () => {
    expect(decide([lost('test (macos-15 arm64, full lane)')], 1).rerun).toBe(true);
    expect(decide([{ ...lost('t'), steps: steps(['queued', null]) }], 2).rerun).toBe(true);
  });

  it('re-runs a main CI run whose macOS test job was lost, despite the failed aggregator it caused', () => {
    const jobs = [
      ok('test (ubuntu-latest, shard 1/2)'), ok('test (ubuntu-latest, shard 2/2)'),
      lost('test (macos-15-intel, shard 1/2)', 'macos-15-intel'), ok('test (macos-15-intel, shard 2/2)', ['macos-15-intel']),
      ok('build-and-test (ubuntu-latest)'), aggregatorFailed('macos-latest'), ok('build-and-test (windows-latest)'),
      skipped('package'), skipped('build-binary'),
    ];
    expect(decide(jobs, 1)).toMatchObject({ rerun: true });
  });

  it('re-runs a main CI run whose Apple silicon installer build was lost', () => {
    const jobs = [ok('build-binary (macos-15-intel, apra-fleet-installer-darwin-x64)', ['macos-15-intel']),
      lost('build-binary (macos-15, apra-fleet-installer-darwin-arm64)'), skipped('release')];
    expect(decide(jobs, 1).rerun).toBe(true);
  });

  it('never re-runs a run where one macOS test shard failed and the other was lost', () => {
    const failed = { ...ok('test (macos-15-intel, shard 2/2)', ['macos-15-intel']), conclusion: 'failure' };
    expect(decide([lost('test (macos-15-intel, shard 1/2)', 'macos-15-intel'), failed, aggregatorFailed('macos-latest')], 1).rerun).toBe(false);
  });

  it('nightly with two jobs: re-runs when either or both were lost, never when the other one failed', () => {
    const [test, build] = ['test (macos-15 arm64, full lane)', 'build-installer (macos-15 arm64)'];
    const mac = ['macos-15'];
    expect(decide([ok(test, mac), lost(build)], 1).rerun).toBe(true);
    expect(decide([lost(test), ok(build, mac)], 1).rerun).toBe(true);
    expect(decide([lost(test), lost(build)], 1).rerun).toBe(true);
    expect(decide([lost(test), { ...ok(build, mac), conclusion: 'failure' }], 1).rerun).toBe(false);
    expect(decide([{ ...ok(test, mac), conclusion: 'failure' }, lost(build)], 1).rerun).toBe(false);
    expect(decide([ok(test, mac), { ...ok(build, mac), conclusion: 'failure' }], 1).rerun).toBe(false);
  });

  it('never re-runs a test failure, even next to a capacity loss', () => {
    const failed = { name: 'test (macos-15 arm64, full lane)', conclusion: 'failure', labels: ['macos-15'], steps: [...ran, ...steps(['completed', 'failure'])] };
    expect(decide([failed], 1).rerun).toBe(false);
    const ubuntuFailed = { ...ok('test (ubuntu-latest, shard 1/2)'), conclusion: 'failure' };
    expect(decide([ubuntuFailed, lost('test (macos-15-intel, shard 1/2)', 'macos-15-intel'), aggregatorFailed('macos-latest')], 1).rerun).toBe(false);
  });

  it('never re-runs a job cancelled after a step started, a timeout, or a non-macOS cancel', () => {
    const midRun = { ...lost('t'), runner_name: 'GitHub Actions 1', steps: [...ran, ...steps(['completed', 'cancelled'])] };
    expect(decide([midRun], 1).rerun).toBe(false);
    expect(decide([{ name: 't', conclusion: 'timed_out', labels: ['macos-15'], steps: ran }], 1).rerun).toBe(false);
    expect(capacityLost({ ...lost('t'), labels: ['windows-2022'] })).toBe(false);
    expect(neverStarted({ steps: steps(['in_progress', null]) })).toBe(false);
  });

  it('a failed aggregator alone (no capacity loss) is not re-run', () => {
    expect(decide([aggregatorFailed('macos-latest')], 1).rerun).toBe(false);
  });

  it('stops at the last attempt, and does nothing when nothing failed', () => {
    expect(MAX_ATTEMPTS).toBe(3);
    expect(decide([lost('t')], MAX_ATTEMPTS).rerun).toBe(false);
    expect(decide([ok('t')], 1).rerun).toBe(false);
    expect(decide([lost('t')], Number.NaN).rerun).toBe(false);
  });
});

describe('capacity retry workflow wiring', () => {
  const dir = path.join(__dirname, '..', '.github', 'workflows');
  const wf = fs.readFileSync(path.join(dir, 'macos-capacity-retry.yml'), 'utf8');
  const nameOf = (f: string) => fs.readFileSync(path.join(dir, f), 'utf8').match(/^name: (.+)$/m)![1];

  it('listens to the nightly and to ci.yml by their exact names; ci.yml only for pushes to main', () => {
    expect(wf).toContain(`    workflows: ['${nameOf('macos-arm-nightly.yml')}', '${nameOf('ci.yml')}']\n`);
    expect(wf).toContain("github.event.workflow_run.run_attempt < 3 &&\n");
    expect(wf).toContain(`(github.event.workflow_run.name != '${nameOf('ci.yml')}' ||\n`);
    expect(wf).toContain("(github.event.workflow_run.event == 'push' && github.event.workflow_run.head_branch == 'main'))\n");
    expect(wf).toContain('node scripts/ci/capacity-retry.mjs --attempt "$ATTEMPT"');
    expect(wf).toContain("if: steps.decide.outputs.rerun == 'true'");
    expect(wf).toContain('gh run rerun "$RUN_ID" --failed');
    // Never the triggering run's code.
    expect(wf).not.toMatch(/head_sha|ref: \$\{\{ github\.event\.workflow_run/);
  });
});
