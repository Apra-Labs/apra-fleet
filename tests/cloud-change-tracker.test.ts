/**
 * Device change detection rules (src/services/cloud-change-tracker.ts), one
 * block per rule of the cloud contract "Device change detection", with fake
 * timers and a stub pull. Nothing here reaches a network.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import {
  CHANGE_PULL_JITTER_MS,
  PERIODIC_PULL_MAX_MS,
  PERIODIC_PULL_MIN_MS,
  PING_INTERVAL_MS,
  RETRY_429_BASE_MS,
  RETRY_429_CAP_MS,
  STALE_RETRY_MAX,
  STALE_RETRY_MAX_MS,
  backoff429Ms,
  changePullDelayMs,
  createChangeTracker,
  readChangeSeq,
  type ChangeTracker,
  type PullReason,
  type PullResult,
} from '../src/services/cloud-change-tracker.js';

interface Harness {
  tracker: ChangeTracker;
  pulls: PullReason[];
  logs: string[];
  /** What the next pulls return (shifted; the last one repeats). */
  results: PullResult[];
  /** When set, a pull waits for release() before it resolves. */
  hold: boolean;
  release: () => void;
}

let rnd = 0;
let h: Harness;

function harness(): Harness {
  const pulls: PullReason[] = [];
  const logs: string[] = [];
  const results: PullResult[] = [{ kind: 'applied', seq: 0 }];
  let waiting: Array<() => void> = [];
  const self: Harness = {
    tracker: null as unknown as ChangeTracker,
    pulls,
    logs,
    results,
    hold: false,
    release: () => { const w = waiting; waiting = []; for (const f of w) f(); },
  };
  self.tracker = createChangeTracker({
    pull: async (reason) => {
      pulls.push(reason);
      if (self.hold) await new Promise<void>((r) => waiting.push(r));
      return results.length > 1 ? results.shift()! : results[0];
    },
    log: (m) => logs.push(m),
    setTimeout: (fn, ms) => setTimeout(fn, ms),
    clearTimeout: (t) => clearTimeout(t as ReturnType<typeof setTimeout>),
    random: () => rnd,
  });
  return self;
}

const tick = (ms = 0) => vi.advanceTimersByTimeAsync(ms);

beforeEach(() => {
  vi.useFakeTimers();
  rnd = 0;
  h = harness();
});

afterEach(() => {
  h.tracker.stop();
  vi.useRealTimers();
});

/** Starts the tracker, lets the start pull (which handles seq 0) finish, and clears the record. */
async function started(seq = 0): Promise<void> {
  h.results.splice(0, h.results.length, { kind: 'applied', seq });
  await h.tracker.start();
  h.pulls.length = 0;
  h.logs.length = 0;
}

describe('constants', () => {
  it('the ping interval is one named constant: 5 minutes, under the 10-minute idle disconnect', () => {
    expect(PING_INTERVAL_MS).toBe(5 * 60 * 1000);
    expect(PING_INTERVAL_MS).toBeLessThan(10 * 60 * 1000);
  });

  it('readChangeSeq accepts non-negative integers (number or digits) only', () => {
    expect(readChangeSeq(0)).toBe(0);
    expect(readChangeSeq(42)).toBe(42);
    expect(readChangeSeq('17')).toBe(17);
    for (const bad of [-1, 1.5, NaN, Infinity, '', 'x', '1e3', null, undefined, {}, Number.MAX_SAFE_INTEGER + 2]) expect(readChangeSeq(bad)).toBeNull();
  });
});

describe('start', () => {
  it('pulls once at start with no wait, and records the manifest changeSeq', async () => {
    h.results[0] = { kind: 'applied', seq: 7 };
    h.tracker.start();
    await tick(0);
    expect(h.pulls).toEqual(['start']);
    expect(h.tracker.state().handled).toBe(7);
  });
});

describe('rule 1: pull on ANY difference', () => {
  it('a higher value pulls', async () => {
    await started(5);
    h.tracker.announce(6, 'heartbeat');
    await tick(0);
    expect(h.pulls).toEqual(['change']);
  });

  it('a lower value pulls too', async () => {
    await started(5);
    h.results[0] = { kind: 'applied', seq: 3 };
    h.tracker.announce(3, 'pong');
    await tick(0);
    expect(h.pulls).toEqual(['change']);
    expect(h.tracker.state().handled).toBe(3);
  });

  it('the same value does not pull', async () => {
    await started(5);
    h.tracker.announce(5, 'heartbeat');
    h.tracker.announce(5, 'pong');
    await tick(CHANGE_PULL_JITTER_MS);
    expect(h.pulls).toEqual([]);
  });
});

describe('rule 2: single flight, one follow-up', () => {
  it('values announced during a pull run exactly one follow-up after it', async () => {
    await started(0);
    h.hold = true;
    h.results.splice(0, h.results.length, { kind: 'applied', seq: 1 }, { kind: 'applied', seq: 4 });
    h.tracker.announce(1, 'pong');
    await tick(0);
    expect(h.pulls).toEqual(['change']);
    h.tracker.announce(2, 'heartbeat');
    h.tracker.announce(3, 'pong');
    h.tracker.announce(4, 'heartbeat');
    void h.tracker.pullNow('periodic');
    await tick(0);
    expect(h.pulls).toEqual(['change']);
    h.hold = false;
    h.release();
    await tick(0);
    await tick(0);
    expect(h.pulls).toEqual(['change', 'follow-up']);
    expect(h.tracker.state().handled).toBe(4);
    await tick(CHANGE_PULL_JITTER_MS);
    expect(h.pulls).toEqual(['change', 'follow-up']);
  });

  it('no follow-up when the pull already handled the latest announced value', async () => {
    await started(0);
    h.hold = true;
    h.results.splice(0, h.results.length, { kind: 'applied', seq: 2 });
    h.tracker.announce(1, 'pong');
    await tick(0);
    h.tracker.announce(2, 'heartbeat');
    h.hold = false;
    h.release();
    await tick(0);
    expect(h.pulls).toEqual(['change']);
  });
});

describe('rule 3: record only after a successful apply, the manifest value', () => {
  it('records the manifest changeSeq, not the announced one', async () => {
    await started(0);
    h.results[0] = { kind: 'applied', seq: 9 };
    h.tracker.announce(8, 'pong');
    await tick(0);
    expect(h.tracker.state()).toEqual({ handled: 9, announced: 8 });
  });

  it('a failed pull keeps the old value, so the next announcement of the same value pulls again', async () => {
    await started(0);
    h.results[0] = { kind: 'failed' };
    h.tracker.announce(1, 'pong');
    await tick(0);
    expect(h.tracker.state().handled).toBe(0);
    h.results[0] = { kind: 'applied', seq: 1 };
    h.tracker.announce(1, 'heartbeat');
    await tick(0);
    expect(h.pulls).toEqual(['change', 'change']);
    expect(h.tracker.state().handled).toBe(1);
  });

  it('a manifest without changeSeq records nothing', async () => {
    await started(4);
    h.results[0] = { kind: 'applied', seq: null };
    h.tracker.announce(5, 'pong');
    await tick(0);
    expect(h.tracker.state().handled).toBe(4);
  });
});

describe('rule 4: a manifest older than announced is pulled again after a short backoff', () => {
  it('retries after 1 to 2 s, at most STALE_RETRY_MAX times, and stops once it catches up', async () => {
    await started(0);
    h.results.splice(0, h.results.length, { kind: 'applied', seq: 4 }, { kind: 'applied', seq: 4 }, { kind: 'applied', seq: 5 });
    h.tracker.announce(5, 'pong');
    await tick(0);
    expect(h.pulls).toEqual(['change']);
    expect(h.tracker.state().handled).toBe(4);
    await tick(999);
    expect(h.pulls).toEqual(['change']);
    await tick(1);
    expect(h.pulls).toEqual(['change', 'stale']);
    await tick(1000);
    expect(h.pulls).toEqual(['change', 'stale', 'stale']);
    expect(h.tracker.state().handled).toBe(5);
    await tick(STALE_RETRY_MAX_MS * 5);
    expect(h.pulls).toHaveLength(3);
    expect(h.logs.filter((l) => l.includes('older than the announced changeSeq 5'))).toHaveLength(2);
  });

  it('gives up after STALE_RETRY_MAX tries; the next announcement pulls again', async () => {
    await started(0);
    h.results.splice(0, h.results.length, { kind: 'applied', seq: 4 });
    h.tracker.announce(5, 'pong');
    await tick(0);
    await tick(STALE_RETRY_MAX_MS * (STALE_RETRY_MAX + 3));
    expect(h.pulls).toHaveLength(1 + STALE_RETRY_MAX);
    h.tracker.announce(5, 'heartbeat');
    await tick(0);
    expect(h.pulls).toHaveLength(2 + STALE_RETRY_MAX);
  });
});

describe('rule 4: budget per announced value', () => {
  it('a later change gets its own stale retries after an earlier one gave up', async () => {
    await started(0);
    h.results.splice(0, h.results.length, { kind: 'applied', seq: 4 });
    h.tracker.announce(5, 'pong');
    await tick(0);
    await tick(STALE_RETRY_MAX_MS * (STALE_RETRY_MAX + 3));
    expect(h.pulls).toHaveLength(1 + STALE_RETRY_MAX);
    h.pulls.length = 0;
    h.results.splice(0, h.results.length, { kind: 'applied', seq: 6 });
    h.tracker.announce(7, 'heartbeat');
    await tick(0);
    await tick(STALE_RETRY_MAX_MS * (STALE_RETRY_MAX + 3));
    expect(h.pulls).toHaveLength(1 + STALE_RETRY_MAX);
  });
});

describe('quiet waits and logs', () => {
  it('a triggered pull is skipped when another pull handled the value during the wait', async () => {
    await started(0);
    rnd = 0.5;
    h.results[0] = { kind: 'applied', seq: 1 };
    h.tracker.announce(1, 'pong');
    await h.tracker.pullNow('periodic');
    await tick(CHANGE_PULL_JITTER_MS);
    expect(h.pulls).toEqual(['periodic']);
  });

  it('the same changeSeq is logged once even when its pull keeps failing', async () => {
    await started(0);
    h.results[0] = { kind: 'failed' };
    for (let i = 0; i < 5; i++) { h.tracker.announce(1, 'heartbeat'); await tick(0); }
    expect(h.pulls).toHaveLength(5);
    expect(h.logs.filter((l) => l.includes('changeSeq 1 (from the heartbeat)'))).toHaveLength(1);
  });
});

describe('rule 5: a random 0 to 30 s wait before a triggered pull', () => {
  it('waits random * 30 s; announcements while waiting do not add pulls', async () => {
    await started(0);
    h.results[0] = { kind: 'applied', seq: 2 };
    rnd = 0.5;
    h.tracker.announce(1, 'pong');
    await tick(14_999);
    h.tracker.announce(2, 'heartbeat');
    expect(h.pulls).toEqual([]);
    await tick(1);
    expect(h.pulls).toEqual(['change']);
    await tick(CHANGE_PULL_JITTER_MS);
    expect(h.pulls).toEqual(['change']);
    expect(h.logs[0]).toBe('cloud secret sync: changeSeq 1 (from the pong) differs from the last handled 0; pulling in 15s');
  });

  it('changePullDelayMs is within [0, 30 s)', () => {
    expect(changePullDelayMs(() => 0)).toBe(0);
    expect(changePullDelayMs(() => 0.999999)).toBeLessThan(CHANGE_PULL_JITTER_MS);
  });
});

describe('rule 6: an unconditional pull every 25 to 35 minutes', () => {
  it('pulls at the jittered period whatever changeSeq says, and keeps doing so', async () => {
    rnd = 0.5;
    await started(3);
    const period = PERIODIC_PULL_MIN_MS + (PERIODIC_PULL_MAX_MS - PERIODIC_PULL_MIN_MS) / 2;
    await tick(period - 1);
    expect(h.pulls).toEqual([]);
    await tick(1);
    expect(h.pulls).toEqual(['periodic']);
    await tick(period);
    expect(h.pulls).toEqual(['periodic', 'periodic']);
    expect(h.logs.filter((l) => l.startsWith('cloud secret sync: periodic pull'))).toHaveLength(2);
  });

  it('the period stays within 25 to 35 minutes', async () => {
    rnd = 0;
    await started(0);
    await tick(PERIODIC_PULL_MIN_MS);
    expect(h.pulls).toEqual(['periodic']);
    h.tracker.stop();
    rnd = 0.999999;
    h = harness();
    await started(0);
    await tick(PERIODIC_PULL_MAX_MS - 1000);
    expect(h.pulls).toEqual([]);
    await tick(1000);
    expect(h.pulls).toEqual(['periodic']);
  });
});

describe('rule 7: exponential 429 backoff from 5 s, capped at 5 minutes', () => {
  it('backoff429Ms: half to the whole step, doubling, capped', () => {
    expect(backoff429Ms(0, () => 0)).toBe(RETRY_429_BASE_MS / 2);
    expect(backoff429Ms(0, () => 1)).toBe(RETRY_429_BASE_MS);
    expect(backoff429Ms(1, () => 1)).toBe(2 * RETRY_429_BASE_MS);
    expect(backoff429Ms(3, () => 1)).toBe(8 * RETRY_429_BASE_MS);
    expect(backoff429Ms(20, () => 1)).toBe(RETRY_429_CAP_MS);
    expect(backoff429Ms(20, () => 0)).toBe(RETRY_429_CAP_MS / 2);
  });

  it('retries after 5 s, 10 s, 20 s; announcements meanwhile pull nothing; a success resets the step', async () => {
    rnd = 1;
    await started(0);
    h.results.splice(0, h.results.length, { kind: 'throttled' }, { kind: 'throttled' }, { kind: 'throttled' }, { kind: 'applied', seq: 1 });
    void h.tracker.pullNow('manual');
    await tick(0);
    expect(h.pulls).toEqual(['manual']);
    h.tracker.announce(1, 'pong');
    await tick(4_999);
    h.tracker.announce(1, 'heartbeat');
    expect(h.pulls).toEqual(['manual']);
    await tick(1);
    expect(h.pulls).toEqual(['manual', 'retry-429']);
    await tick(9_999);
    expect(h.pulls).toHaveLength(2);
    await tick(1);
    expect(h.pulls).toHaveLength(3);
    await tick(19_999);
    expect(h.pulls).toHaveLength(3);
    await tick(1);
    expect(h.pulls).toEqual(['manual', 'retry-429', 'retry-429', 'retry-429']);
    expect(h.tracker.state().handled).toBe(1);
    expect(h.logs.filter((l) => l.includes('answered 429'))).toEqual([
      'cloud secret sync: the cloud answered 429 (too many requests); next pull in 5s',
      'cloud secret sync: the cloud answered 429 (too many requests); next pull in 10s',
      'cloud secret sync: the cloud answered 429 (too many requests); next pull in 20s',
    ]);
    // Reset: the next 429 waits 5 s again.
    h.results.splice(0, h.results.length, { kind: 'throttled' }, { kind: 'applied', seq: 1 });
    void h.tracker.pullNow('manual');
    await tick(0);
    expect(h.logs.at(-1)).toBe('cloud secret sync: the cloud answered 429 (too many requests); next pull in 5s');
  });

  it('the step is capped at 5 minutes', async () => {
    rnd = 1;
    await started(0);
    h.results.splice(0, h.results.length, { kind: 'throttled' });
    void h.tracker.pullNow('manual');
    await tick(0);
    for (let i = 0; i < 12; i++) await tick(RETRY_429_CAP_MS);
    expect(h.logs.at(-1)).toBe('cloud secret sync: the cloud answered 429 (too many requests); next pull in 300s');
  });

  it('the periodic pull defers to a running backoff', async () => {
    rnd = 0;
    await started(0);
    h.results.splice(0, h.results.length, { kind: 'throttled' });
    await tick(PERIODIC_PULL_MIN_MS - 1000);
    h.pulls.length = 0;
    void h.tracker.pullNow('manual');
    await tick(0);
    // Backoff armed (2.5 s); the periodic timer fires at +1 s and must not pull.
    await tick(1000);
    expect(h.pulls).toEqual(['manual']);
  });

  it('an applied pull whose upload got a 429 records the value and still backs off', async () => {
    rnd = 0;
    await started(0);
    h.results.splice(0, h.results.length, { kind: 'applied', seq: 1, throttled: true }, { kind: 'applied', seq: 1 });
    h.tracker.announce(1, 'pong');
    await tick(0);
    expect(h.tracker.state().handled).toBe(1);
    await tick(2500);
    expect(h.pulls).toEqual(['change', 'retry-429']);
  });
});

describe('reset and stop', () => {
  it('reset forgets the handled value: the next announcement pulls', async () => {
    await started(3);
    h.tracker.reset();
    h.tracker.announce(3, 'heartbeat');
    await tick(0);
    expect(h.pulls).toEqual(['change']);
  });

  it('stop leaves no timer and ignores announcements', async () => {
    await started(0);
    h.tracker.announce(1, 'pong');
    h.tracker.stop();
    h.tracker.announce(2, 'pong');
    expect(vi.getTimerCount()).toBe(0);
    await tick(PERIODIC_PULL_MAX_MS * 2);
    expect(h.pulls).toEqual([]);
  });
});

describe('rule 8: a new credential always gets its own pull', () => {
  it.each<[string, PullResult]>([
    ['failed', { kind: 'failed' }],
    ['was throttled', { kind: 'throttled' }],
    ['applied, nothing newer announced', { kind: 'applied', seq: 0 }],
  ])('changed during a pull that %s: pulled again right after it', async (_what, result) => {
    await started(0);
    h.hold = true;
    h.results.splice(0, h.results.length, result, { kind: 'applied', seq: 0 });
    void h.tracker.pullNow('periodic');
    void h.tracker.pullNow('credential');
    expect(h.pulls).toEqual(['periodic']);
    h.hold = false;
    h.release();
    await tick(0);
    expect(h.pulls).toEqual(['periodic', 'credential']);
    // The old credential's 429 wait is gone too.
    await tick(RETRY_429_CAP_MS);
    expect(h.pulls).toEqual(['periodic', 'credential']);
  });

  it('changed during a 429 wait: pulled at once, and the wait ends', async () => {
    await started(0);
    h.results.splice(0, h.results.length, { kind: 'throttled' }, { kind: 'applied', seq: 0 });
    await h.tracker.pullNow('periodic');
    await h.tracker.pullNow('credential');
    await tick(RETRY_429_CAP_MS);
    expect(h.pulls).toEqual(['periodic', 'credential']);
  });
});
