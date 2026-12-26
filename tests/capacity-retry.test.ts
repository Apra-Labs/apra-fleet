import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
// @ts-expect-error -- plain .mjs helper
import { decide, neverStarted, capacityLost, MAX_ATTEMPTS, sweepCandidate, SWEEP_MAX_ATTEMPTS, verdict, sweepTickAhead, SWEEP_TICK_HOURS, SWEEP_TICK_MINUTE } from '../scripts/ci/capacity-retry.mjs';
// @ts-expect-error -- plain .mjs helper
import { retry, attemptJobs } from '../scripts/ci/gh-api.mjs';
// @ts-expect-error -- plain .mjs helper
import { sweep as runSweep } from '../scripts/ci/nightly-sweep.mjs';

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

// The sweep re-runs a nightly hours after the immediate retry met the same shortage.
describe('nightly capacity sweep', () => {
  const ARM = 'build-installer (macos-15, apra-fleet-installer-darwin-arm64)';
  const night = [ok('fresh-install (ubuntu-latest, pass A)'), lost(ARM), lost('undici-pack-install (macos-15)'),
    { name: 'fresh-install (macos-15, pass ${{ matrix.pass }})', conclusion: 'skipped', labels: [], steps: [] }];
  const at = (t: string) => Date.parse(t);
  const run = (over: Record<string, unknown> = {}) => ({ id: 3, event: 'schedule', status: 'completed', conclusion: 'failure',
    run_attempt: 2, created_at: '2026-12-24T11:56:20Z', updated_at: '2026-12-24T12:29:05Z', ...over });
  const now = at('2026-12-24T15:37:00Z');
  const picked = (runs: unknown[], when = now) => sweepCandidate(runs, when).run?.id ?? null;

  it('re-runs the night that the immediate retry left red, up to a bounded attempt', () => {
    expect(picked([run()])).toBe(3);
    for (let attempt = 2; attempt < SWEEP_MAX_ATTEMPTS; attempt += 1) {
      expect(decide(night, attempt, 6).rerun, `attempt ${attempt}`).toBe(true);
    }
    expect(SWEEP_MAX_ATTEMPTS).toBe(6);
    expect(decide(night, 6, 6).rerun).toBe(false);
    // The immediate retry keeps its own, lower bound.
    expect(decide(night, 3).rerun).toBe(false);
  });

  it('does not sweep a mixed run with one real failure', () => {
    const mixed = [...night, { ...ok('fresh-install (windows-2022, pass U)', ['windows-2022']), conclusion: 'failure' }];
    expect(decide(mixed, 2, 6).rerun).toBe(false);
    const macFailed = [...night, { ...ok('undici-pack-install (macos-15)', ['macos-15']), conclusion: 'failure' }];
    expect(decide(macFailed, 2, 6).rerun).toBe(false);
  });

  it('does not sweep a job that failed for real and then got no Mac, but does after it passed', () => {
    const all = (attempt: number, job: object) => ({ ...job, run_attempt: attempt });
    const failedMac = { ...ok('undici-pack-install (macos-15)', ['macos-15']), conclusion: 'failure' };
    const masked = [all(1, failedMac), all(2, lost('undici-pack-install (macos-15)'))];
    expect(decide(masked, 2, 6)).toMatchObject({ rerun: false });
    expect(decide(masked, 2, 6).reason).toMatch(/earlier attempt/);
    const flake = { ...ok('test (windows-latest)', ['windows-latest']), conclusion: 'failure' };
    const passed = [all(1, flake), all(2, ok('test (windows-latest)', ['windows-latest'])), all(1, lost(ARM)), all(2, lost(ARM))];
    expect(decide(passed, 2, 6).rerun).toBe(true);
  });

  it('waits out the immediate retries, so re-runs are hours apart and never doubled', () => {
    expect(picked([run()], at('2026-12-24T12:30:00Z'))).toBeNull();
    expect(picked([run()], at('2026-12-24T14:29:06Z'))).toBe(3);
  });

  it('leaves an old run alone, so a re-run does not run into the next night', () => {
    expect(picked([run()], at('2026-12-25T07:00:00Z'))).toBe(3);
    expect(picked([run()], at('2026-12-25T08:00:00Z'))).toBeNull();
  });

  it('never re-runs while any run of the workflow on main is going: it would cancel it', () => {
    for (const status of ['queued', 'in_progress', 'waiting', 'pending']) {
      expect(picked([run(), run({ id: 4, event: 'workflow_dispatch', status, conclusion: null })]), status).toBeNull();
    }
  });

  it('looks only at the newest scheduled run, and only when it concluded failure', () => {
    const older = run({ id: 2, created_at: '2026-12-23T11:49:22Z' });
    expect(picked([older, run({ conclusion: 'success' })])).toBeNull();
    expect(picked([older, run({ conclusion: 'cancelled' })])).toBeNull();
    expect(picked([older, run(), run({ id: 9, event: 'workflow_dispatch', created_at: '2026-12-24T13:00:00Z' })])).toBe(3);
    expect(picked([])).toBeNull();
  });
});

describe('nightly capacity sweep wiring', () => {
  const dir = path.join(__dirname, '..', '.github', 'workflows');
  const read = (f: string) => fs.readFileSync(path.join(dir, f), 'utf8').replace(/\r\n/g, '\n');
  const wf = read('macos-capacity-retry.yml');
  const sweep = wf.slice(wf.indexOf('\n  sweep:\n'));

  it('runs on a schedule, outside the start window of the regression nightly', () => {
    const cron = wf.match(/- cron: '(\d+) ([\d,]+) \* \* \*'/)!;
    expect(cron).not.toBeNull();
    for (const h of cron[2].split(',').map(Number)) expect(h < 4 || h >= 15, `hour ${h}`).toBe(true);
    expect(sweep).toContain("if: github.event_name == 'schedule'\n");
  });

  it('keeps the tick times the alert reckons with equal to the cron', () => {
    expect(wf).toContain(`- cron: '${SWEEP_TICK_MINUTE} ${[15, 18, 21, 0, 3].join(',')} * * *'`);
    expect([...SWEEP_TICK_HOURS].sort((a, b) => a - b)).toEqual([0, 3, 15, 18, 21]);
  });

  it('knows whether a tick still falls where the run would be re-run', () => {
    const created = '2026-12-25T11:46:55Z';
    // Finished 05:26 the next day: the next tick after the idle time is 15:37, too late.
    expect(sweepTickAhead(created, Date.parse('2026-12-26T05:26:00Z'))).toBe(false);
    expect(sweepTickAhead(created, Date.parse('2026-12-25T12:20:00Z'))).toBe(true);
    // 00:37 is the last tick that leaves the idle time before 03:37.
    expect(sweepTickAhead(created, Date.parse('2026-12-26T01:30:00Z'))).toBe(true);
    expect(sweepTickAhead(created, Date.parse('2026-12-26T01:40:00Z'))).toBe(false);
  });

  it('watches every nightly main-guard watches', () => {
    const names = read('main-guard.yml').match(/\n    workflows:\n((?:      - .+\n)+)/)![1]
      .trim().split('\n').map((l) => l.trim().slice(3, -1)).filter((n) => n !== 'CI - Build & Test');
    const watched = sweep.match(/WATCHED: '([^']+)'/)![1].split(' ');
    expect(watched.map((f) => read(f).match(/^name: (.+)$/m)![1]).sort()).toEqual(names.sort());
  });

  it('runs the sweep script, only default-branch code, with the workflow token', () => {
    expect(sweep).toContain('run: node scripts/ci/nightly-sweep.mjs $WATCHED\n');
    expect(sweep).toContain('GH_TOKEN: ${{ github.token }}');
    expect(sweep).toContain('actions/checkout@fbc6f3992d24b796d5a048ff273f7fcc4a7b6c09');
    expect(sweep).toContain('sparse-checkout: scripts/ci\n');
    expect(sweep).not.toMatch(/\bref:|head_sha|head_branch/);
    expect(wf).toContain('permissions:\n  actions: write\n  contents: read\n');
    expect(sweep).not.toContain('permissions:');
  });

  it('lets no scheduled regression run, or re-run of one, cancel another', () => {
    expect(read('regression.yml')).toContain(
      "concurrency:\n  group: regression-${{ github.ref }}\n  cancel-in-progress: ${{ github.event_name != 'schedule' }}\n",
    );
  });
});

// Only the newest attempt in which a lost job ran to a verdict decides.
describe('a lost job with earlier attempts', () => {
  const NAME = 'undici-pack-install (macos-15)';
  const on = (run_attempt: number, job: object) => ({ ...job, run_attempt });
  const failedJob = { ...ok(NAME, ['macos-15']), conclusion: 'failure' };
  const cutJob = { ...lost(NAME), conclusion: 'cancelled', steps: [...ran, ...steps(['completed', 'cancelled'])] };

  it('fail, pass, lost is re-run; pass, fail, lost is not', () => {
    expect(decide([on(1, failedJob), on(2, ok(NAME, ['macos-15'])), on(3, lost(NAME))], 3, 6).rerun).toBe(true);
    expect(decide([on(1, ok(NAME, ['macos-15'])), on(2, failedJob), on(3, lost(NAME))], 3, 6).rerun).toBe(false);
  });

  // A job over timeout-minutes concludes `cancelled`, and so may its run.
  it('a hang followed by a lost re-run is not re-run', () => {
    expect(verdict(cutJob)).toBe('fail');
    expect(decide([on(1, cutJob), on(2, lost(NAME))], 2, 6).rerun).toBe(false);
    // Cancelled before it started: it did not run, so an earlier verdict stands.
    expect(decide([on(1, failedJob), on(2, lost(NAME)), on(3, lost(NAME))], 3, 6).rerun).toBe(false);
  });
});

describe('nightly-sweep.mjs against a stubbed gh', () => {
  retry.pauseMs = 0;
  const now = Date.parse('2026-12-24T15:37:00Z');
  const NAME = 'undici-pack-install (macos-15)';
  const run = (over: object = {}) => ({ id: 3, event: 'schedule', status: 'completed', conclusion: 'failure',
    run_attempt: 2, created_at: '2026-12-24T11:56:20Z', updated_at: '2026-12-24T12:29:05Z', ...over });
  const on = (run_attempt: number, job: object) => ({ ...job, run_attempt });
  const cutJob = { ...lost(NAME), steps: [...ran, ...steps(['completed', 'cancelled'])] };
  const stub = ({ jobs = [on(2, lost(NAME))] as object[], lists = [[run()]] as object[][], broken = '' } = {}) => {
    const writes: string[] = [];
    let listed = 0;
    const gh = (args: string[]) => {
      if (args[0] === 'run') return writes.push(args.join(' ')), '';
      const url = args[1];
      if (broken && url.includes(broken)) throw new Error('HTTP 502');
      if (url.includes('/workflows/')) return JSON.stringify({ workflow_runs: lists[Math.min(listed++, lists.length - 1)] });
      if (url.includes('/jobs?filter=all')) return JSON.stringify({ jobs });
      throw new Error(`unexpected ${url}`);
    };
    return { gh, writes };
  };
  const go = (opts: Parameters<typeof stub>[0], workflows = ['regression.yml']) => {
    const { gh, writes } = stub(opts);
    const lines: string[] = [];
    const ok_ = runSweep({ gh, repo: 'o/r', workflows, now: () => now, log: (l: string) => lines.push(l) });
    return { ok: ok_, writes, log: lines.join('\n') };
  };

  it('re-runs the failed jobs of a capacity night once', () => {
    expect(go({})).toMatchObject({ ok: true, writes: ['run rerun 3 --failed'] });
  });

  it('does not re-run a mixed night or a hidden failure', () => {
    const windows = { ...ok('x (windows-2022)', ['windows-2022']), conclusion: 'failure' };
    expect(go({ jobs: [on(2, lost(NAME)), on(2, windows)] }).writes).toEqual([]);
    expect(go({ jobs: [on(1, { ...ok(NAME, ['macos-15']), conclusion: 'failure' }), on(2, lost(NAME))] }).writes).toEqual([]);
  });

  it('does not re-run after a hang, however the attempt concluded', () => {
    expect(go({ jobs: [on(1, cutJob), on(2, lost(NAME))] }).writes).toEqual([]);
  });

  // GitHub answers 502 to 100 jobs of every attempt of a run with several.
  it('asks for jobs 50 at a time and reads every page', () => {
    const many = Array.from({ length: 60 }, (_, i) => on(2, ok(`job ${i}`, ['ubuntu-latest'])));
    const asked: string[] = [];
    const jobs = attemptJobs((args: string[]) => {
      asked.push(args[1]);
      const n = Number(/&page=(\d+)/.exec(args[1])![1]);
      return JSON.stringify({ jobs: many.slice((n - 1) * 50, n * 50) });
    }, 'o/r', 3, 2);
    expect(jobs).toHaveLength(60);
    expect(asked).toEqual([1, 2].map((n) => `repos/o/r/actions/runs/3/jobs?filter=all&per_page=50&page=${n}`));
  });

  it('ignores jobs of attempts after the run it looked at', () => {
    const later = on(3, { ...ok(NAME, ['macos-15']), conclusion: 'failure' });
    expect(go({ jobs: [on(2, lost(NAME)), later] }).writes).toEqual(['run rerun 3 --failed']);
  });

  it('tries a read again on a gateway error, and not on another error', () => {
    const flaky = (message: string, failures: number) => {
      const { gh, writes } = stub({});
      let left = failures;
      const wrapped = (args: string[]) => {
        if (args[0] === 'api' && left-- > 0) throw new Error(message);
        return gh(args);
      };
      return { ok: runSweep({ gh: wrapped, repo: 'o/r', workflows: ['regression.yml'], now: () => now, log: () => {} }), writes };
    };
    expect(flaky('gh: Server Error (HTTP 502)', 2)).toEqual({ ok: true, writes: ['run rerun 3 --failed'] });
    expect(flaky('gh: Server Error (HTTP 502)', 3)).toEqual({ ok: false, writes: [] });
    expect(flaky('gh: Not Found (HTTP 404)', 1)).toEqual({ ok: false, writes: [] });
  });

  it('does not re-run when a run is pending, or appeared before the re-run', () => {
    expect(go({ lists: [[run(), run({ id: 4, status: 'pending', conclusion: null })]] }).writes).toEqual([]);
    const changed = go({ lists: [[run()], [run({ id: 4, status: 'queued', conclusion: null }), run()]] });
    expect(changed.writes).toEqual([]);
    expect(changed.log).toContain('Not re-running 3');
  });

  it('reports an API error and still handles the other workflows', () => {
    const r = go({ broken: 'regression-nightly.yml' }, ['regression-nightly.yml', 'regression.yml']);
    expect(r).toMatchObject({ ok: false, writes: ['run rerun 3 --failed'] });
    expect(r.log).toContain('::error::regression-nightly.yml: HTTP 502');
  });
});
