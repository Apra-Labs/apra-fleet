import { describe, it, expect, afterEach } from 'vitest';
import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { posixTreeKill } from '../src/os/linux.js';
import { parseKillSurvivors, trackTreeKill, collectTreeKills, clearTreeKills } from '../src/utils/tree-kill-tracker.js';

// The POSIX tree kill escalates TERM -> KILL for a process that ignores TERM,
// and the survivors line it prints is what the tracker parses into the
// execute_prompt result. Pids only: every process here is started by the test.

const isWindows = process.platform === 'win32';

function isAlive(pid: number): boolean {
  const r = spawnSync('ps', ['-o', 'stat=', '-p', String(pid)], { encoding: 'utf8' });
  const stat = (r.stdout ?? '').trim();
  return stat !== '' && !stat.startsWith('Z');
}

describe('parseKillSurvivors', () => {
  it('reads the pids of the last FLEET_KILL_SURVIVORS line', () => {
    expect(parseKillSurvivors('noise\nFLEET_KILL_SURVIVORS:12 34\n')).toEqual([12, 34]);
    expect(parseKillSurvivors('FLEET_KILL_SURVIVORS:1\r\nFLEET_KILL_SURVIVORS:7 7 8\r\n')).toEqual([7, 8]);
  });

  it('[] when the tree is gone, the line is missing, or there is no output', () => {
    expect(parseKillSurvivors('FLEET_KILL_SURVIVORS:\n')).toEqual([]);
    expect(parseKillSurvivors('something else\n')).toEqual([]);
    expect(parseKillSurvivors(undefined)).toEqual([]);
  });
});

describe('tree-kill tracker', () => {
  afterEach(() => clearTreeKills('tracker-a'));

  it('collects the union of every tracked kill, once', async () => {
    trackTreeKill('tracker-a', Promise.resolve([5, 6]));
    trackTreeKill('tracker-a', Promise.resolve([6, 9]));
    expect(await collectTreeKills('tracker-a')).toEqual([5, 6, 9]);
    expect(await collectTreeKills('tracker-a')).toBeUndefined();
  });

  it('a rejected kill counts as no survivors; a kill past the cap is unreported', async () => {
    trackTreeKill('tracker-a', Promise.reject(new Error('boom')));
    expect(await collectTreeKills('tracker-a')).toEqual([]);
    trackTreeKill('tracker-a', new Promise<number[]>(() => {}));
    expect(await collectTreeKills('tracker-a', 50)).toBeUndefined();
  });
});

describe.skipIf(isWindows)('posixTreeKill on this host', () => {
  let leader: ChildProcess | undefined;
  afterEach(() => {
    // Test-owned cleanup: the group this test started, if a run failed.
    if (leader?.pid && isAlive(leader.pid)) { try { process.kill(-leader.pid, 'SIGKILL'); } catch { /* gone */ } }
    leader = undefined;
  });

  it('KILLs a TERM-ignoring descendant after the grace period and reports no survivors', () => {
    // Its own group, like a dispatch: a shell that ignores TERM, with a
    // TERM-ignoring child of its own.
    leader = spawn('sh', ['-c', 'trap "" TERM; sh -c \'trap "" TERM; while :; do sleep 1; done\' & while :; do sleep 1; done'], { detached: true, stdio: 'ignore' });
    const root = leader.pid!;
    let child: number | undefined;
    const end = Date.now() + 3000;
    while (Date.now() < end && !child) {
      const r = spawnSync('pgrep', ['-P', String(root)], { encoding: 'utf8' });
      child = (r.stdout ?? '').trim().split('\n').map((s) => Number.parseInt(s, 10)).find((n) => n > 0);
    }
    expect(child).toBeGreaterThan(0);

    const started = Date.now();
    const r = spawnSync('sh', ['-c', posixTreeKill(root)], { encoding: 'utf8', timeout: 15_000 });
    const elapsed = Date.now() - started;
    expect(r.status).toBe(0);
    expect(parseKillSurvivors(r.stdout)).toEqual([]);
    expect(r.stdout).toContain('FLEET_KILL_SURVIVORS:');
    // TERM was ignored, so the kill waited out the grace before KILL.
    expect(elapsed).toBeGreaterThanOrEqual(1500);
    expect(isAlive(root)).toBe(false);
    expect(isAlive(child!)).toBe(false);
  }, 20_000);
});
