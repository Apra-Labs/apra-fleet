import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
// @ts-expect-error -- plain .mjs helper
import { decide, neverStarted, MAX_ATTEMPTS } from '../scripts/ci/capacity-retry.mjs';

// The macOS Apple silicon nightly is re-run only when it was lost to runner
// capacity. A test failure must never be re-run.

const steps = (...s: Array<[string, string | null]>) => s.map(([status, conclusion], i) => ({ name: `s${i}`, status, conclusion }));
const noRunner = { name: 'test (macos-15 arm64, full lane)', conclusion: 'cancelled', runner_name: null, steps: [] };
const ran = steps(['completed', 'success'], ['completed', 'success']);

describe('capacity retry decision', () => {
  it('re-runs a job cancelled before any step started', () => {
    expect(decide([noRunner], 1).rerun).toBe(true);
    expect(decide([{ ...noRunner, steps: steps(['queued', null]) }], 2).rerun).toBe(true);
  });

  it('never re-runs a test failure', () => {
    const failed = { name: 't', conclusion: 'failure', steps: [...ran, ...steps(['completed', 'failure'])] };
    expect(decide([failed], 1)).toMatchObject({ rerun: false });
    expect(decide([failed, noRunner], 1).rerun).toBe(false);
  });

  it('never re-runs a job cancelled after a step started (timeout or manual cancel mid-run)', () => {
    const midRun = { name: 't', conclusion: 'cancelled', steps: [...ran, ...steps(['completed', 'cancelled'])] };
    expect(decide([midRun], 1).rerun).toBe(false);
    expect(decide([{ name: 't', conclusion: 'timed_out', steps: ran }], 1).rerun).toBe(false);
    expect(neverStarted({ steps: steps(['in_progress', null]) })).toBe(false);
  });

  it('stops at the last attempt, and does nothing when nothing failed', () => {
    expect(MAX_ATTEMPTS).toBe(3);
    expect(decide([noRunner], MAX_ATTEMPTS).rerun).toBe(false);
    expect(decide([{ name: 't', conclusion: 'success', steps: ran }], 1).rerun).toBe(false);
    expect(decide([noRunner], Number.NaN).rerun).toBe(false);
  });
});

describe('capacity retry workflow wiring', () => {
  const wf = fs.readFileSync(path.join(__dirname, '..', '.github', 'workflows', 'macos-arm-nightly-retry.yml'), 'utf8');

  it('listens to the nightly by its exact name, only for cancelled runs, and runs the decision script', () => {
    const nightly = fs.readFileSync(path.join(__dirname, '..', '.github', 'workflows', 'macos-arm-nightly.yml'), 'utf8');
    const name = nightly.match(/^name: (.+)$/m)![1];
    expect(wf).toContain(`    workflows: ['${name}']\n`);
    expect(wf).toContain("if: github.event.workflow_run.conclusion == 'cancelled' && github.event.workflow_run.run_attempt < 3\n");
    expect(wf).toContain('node scripts/ci/capacity-retry.mjs --attempt "$ATTEMPT"');
    expect(wf).toContain("if: steps.decide.outputs.rerun == 'true'");
    // Never the triggering run's code.
    expect(wf).not.toMatch(/head_sha|head_branch/);
  });
});
