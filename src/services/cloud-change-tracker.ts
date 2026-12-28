/**
 * Cloud device change detection: when the device pulls its secret manifest.
 *
 * The cloud never pushes. Every device has a change marker, changeSeq, that
 * the cloud moves whenever what the device is given changes. The device reads
 * it from its HTTP heartbeat reply and from the websocket pong (the sync
 * announces each value here) and from the manifest itself (the pull reports
 * it back). The device rules this module implements, from the cloud contract
 * "Device change detection":
 *
 *  1. Pull when an announced changeSeq is ANY different from the last handled
 *     value (lower too, not only higher).
 *  2. One pull at a time. A value announced during a pull runs one follow-up
 *     pull after it ends, however many values arrived meanwhile (skipped when
 *     the pull already handled the latest announced value).
 *  3. The handled value is recorded only after the pulled manifest was
 *     applied, and it is the manifest's own changeSeq. A failed pull leaves
 *     the old value, so the next announcement pulls again.
 *  4. A manifest whose changeSeq is lower than the value announced when the
 *     pull started was built before the change: pulled again after
 *     STALE_RETRY_MIN_MS to STALE_RETRY_MAX_MS, at most STALE_RETRY_MAX times.
 *     (A value announced during the pull is rule 2's follow-up.)
 *  5. A pull triggered by a changeSeq difference waits a random 0 to
 *     CHANGE_PULL_JITTER_MS first.
 *  6. An unconditional pull every PERIODIC_PULL_MIN_MS to PERIODIC_PULL_MAX_MS.
 *  7. A 429 backs off exponentially from RETRY_429_BASE_MS, doubling, capped
 *     at RETRY_429_CAP_MS (a random wait between half and the whole step).
 *     While backing off, announcements only update the announced value.
 *
 *  8. A new device credential (pull reason 'credential') always gets its own
 *     pull: at once, or right after the running one however that ended. What
 *     the old credential was waiting for (a 429 backoff, a stale retry) does
 *     not hold it back.
 *
 * Log lines carry changeSeq numbers, delays and reasons; never a value.
 */

/**
 * Default websocket keep-alive ping period. Each ping is answered with a pong
 * that carries changeSeq. The cloud may set another period with
 * pingIntervalSec in the heartbeat reply and the pong (resolvePingIntervalMs); without
 * it, this one is used. It must stay under the gateway's 10-minute idle
 * disconnect.
 */
export const PING_INTERVAL_MS = 5 * 60 * 1000;
/** Bounds for a cloud-advertised ping period, in seconds. The lower one stays above the limit of one pong per 10 s. */
export const PING_INTERVAL_MIN_SEC = 15;
export const PING_INTERVAL_MAX_SEC = 540;

/**
 * The cloud's pingIntervalSec -> the ping period in ms: a finite
 * number is clamped to PING_INTERVAL_MIN_SEC..PING_INTERVAL_MAX_SEC; absent
 * or anything else gives PING_INTERVAL_MS.
 */
export function resolvePingIntervalMs(raw: unknown): number {
  if (typeof raw !== 'number' || !Number.isFinite(raw)) return PING_INTERVAL_MS;
  return Math.round(Math.min(PING_INTERVAL_MAX_SEC, Math.max(PING_INTERVAL_MIN_SEC, raw)) * 1000);
}
/** The cloud answers at most one ping per connection per 10 s; no path pings faster. */
export const MIN_PING_GAP_MS = 10 * 1000;
/** Rule 5: the random wait before a changeSeq-triggered pull is 0 to this. */
export const CHANGE_PULL_JITTER_MS = 30 * 1000;
/** Rule 6: the unconditional pull runs every 25 to 35 minutes. */
export const PERIODIC_PULL_MIN_MS = 25 * 60 * 1000;
export const PERIODIC_PULL_MAX_MS = 35 * 60 * 1000;
/** Rule 7: 429 backoff. */
export const RETRY_429_BASE_MS = 5 * 1000;
export const RETRY_429_CAP_MS = 5 * 60 * 1000;
/** Rule 4: a manifest older than the announced value is pulled again this soon, this many times. */
export const STALE_RETRY_MIN_MS = 1000;
export const STALE_RETRY_MAX_MS = 2000;
export const STALE_RETRY_MAX = 3;

/** Rule 7: the wait before retry number `attempt` (0-based) after a 429. */
export function backoff429Ms(attempt: number, random: () => number = Math.random): number {
  const step = Math.min(RETRY_429_CAP_MS, RETRY_429_BASE_MS * 2 ** Math.min(Math.max(attempt, 0), 16));
  return Math.round(step / 2 + random() * (step / 2));
}

/** Rule 5: the random wait before a changeSeq-triggered pull. */
export function changePullDelayMs(random: () => number = Math.random): number {
  return Math.floor(random() * CHANGE_PULL_JITTER_MS);
}

/** A changeSeq as the cloud sends it: a non-negative safe integer; anything else is ignored. */
export function readChangeSeq(v: unknown): number | null {
  if (typeof v === 'number') return Number.isSafeInteger(v) && v >= 0 ? v : null;
  if (typeof v === 'string' && /^[0-9]{1,15}$/.test(v.trim())) return Number(v.trim());
  return null;
}

/** Why a pull runs (log lines and the sync's members refresh). */
export type PullReason = 'start' | 'change' | 'follow-up' | 'periodic' | 'retry-429' | 'stale' | 'manual' | 'credential' | 'recheck' | 'local';

/**
 * How a pull ended:
 *  - applied: the manifest (and the values it needed) was applied; seq is the
 *    manifest's own changeSeq, or null when the cloud sent none. throttled:
 *    a later step (the upload) got a 429, so the next pull backs off.
 *  - throttled: a 429; nothing recorded.
 *  - failed: anything else; nothing recorded.
 */
export type PullResult =
  | { kind: 'applied'; seq: number | null; throttled?: boolean }
  | { kind: 'throttled' }
  | { kind: 'failed' };

export interface ChangeTrackerDeps {
  pull(reason: PullReason): Promise<PullResult>;
  log(msg: string): void;
  setTimeout(fn: () => void, ms: number): unknown;
  clearTimeout(handle: unknown): void;
  /** 0..1 (default Math.random). */
  random?(): number;
}

export interface ChangeTracker {
  /** Starts the periodic pull and pulls once now (no jitter: nothing changed, the device just started); resolves when that pull is done. */
  start(): Promise<void>;
  /** An announced changeSeq, from any change channel (source: a label for the log). */
  announce(seq: number, source: string): void;
  /** Pulls now, single-flight; resolves when the pull (and any follow-up) is done. */
  pullNow(reason: PullReason): Promise<void>;
  /** No pull runs and none is waited for. */
  idle(): boolean;
  /** Forgets the handled and announced values and pending pulls (a refused credential); the periodic pull stays. */
  reset(): void;
  stop(): void;
  /** For tests and logs. */
  state(): { handled: number | null; announced: number | null };
}

export function createChangeTracker(deps: ChangeTrackerDeps): ChangeTracker {
  const random = deps.random ?? Math.random;
  let handled: number | null = null;
  let announced: number | null = null;
  let running: Promise<void> | null = null;
  let followUp = false;
  /** A manual pull (tests) asked for during a pull always gets its own pass after it. */
  let manualAgain = false;
  /** Rule 8: a credential change during a pull. */
  let credentialAgain = false;
  let stopped = false;
  let changeTimer: unknown = null;
  let staleTimer: unknown = null;
  let backoffTimer: unknown = null;
  let periodicTimer: unknown = null;
  let attempt429 = 0;
  let staleTries = 0;
  /** The announced value the stale retries were spent on; a new one gets a fresh budget. */
  let staleFor: number | null = null;
  /** The last changeSeq logged as triggering a pull; the same value is not logged again. */
  let lastLogged: number | null = null;

  const clear = (t: unknown) => { if (t !== null) deps.clearTimeout(t); };
  const secs = (ms: number) => `${Math.round(ms / 1000)}s`;

  function armPeriodic(): void {
    if (stopped) return;
    clear(periodicTimer);
    const ms = PERIODIC_PULL_MIN_MS + Math.floor(random() * (PERIODIC_PULL_MAX_MS - PERIODIC_PULL_MIN_MS));
    periodicTimer = deps.setTimeout(() => {
      periodicTimer = null;
      armPeriodic();
      // A 429 backoff already owns the next pull.
      if (backoffTimer !== null) return;
      deps.log('cloud secret sync: periodic pull (every 25 to 35 minutes, whatever changeSeq says)');
      void pullNow('periodic');
    }, ms);
  }

  /** `target`: the announced value when the pull started. */
  function handle(res: PullResult, target: number | null): void {
    if (res.kind === 'failed') return;
    if (res.kind === 'applied') {
      if (res.seq !== null) handled = res.seq;
      if (res.seq !== null && target !== null && res.seq < target) {
        if (staleFor !== target) { staleFor = target; staleTries = 0; }
        if (staleTries < STALE_RETRY_MAX && staleTimer === null && !res.throttled) {
          staleTries++;
          const ms = STALE_RETRY_MIN_MS + Math.floor(random() * (STALE_RETRY_MAX_MS - STALE_RETRY_MIN_MS));
          deps.log(`cloud secret sync: the manifest (changeSeq ${res.seq}) is older than the announced changeSeq ${target}; pulling again in ${secs(ms)} (try ${staleTries} of ${STALE_RETRY_MAX})`);
          staleTimer = deps.setTimeout(() => { staleTimer = null; void pullNow('stale'); }, ms);
        }
      } else {
        staleTries = 0;
        staleFor = null;
      }
      if (!res.throttled) { attempt429 = 0; return; }
    }
    // A 429: back off; the backoff timer owns the next pull.
    const ms = backoff429Ms(attempt429, random);
    attempt429++;
    clear(changeTimer); changeTimer = null;
    clear(staleTimer); staleTimer = null;
    clear(backoffTimer);
    deps.log(`cloud secret sync: the cloud answered 429 (too many requests); next pull in ${secs(ms)}`);
    backoffTimer = deps.setTimeout(() => { backoffTimer = null; void pullNow('retry-429'); }, ms);
  }

  /** Ends every wait the old credential's pulls left behind. */
  function dropWaits(): void {
    clear(changeTimer); changeTimer = null;
    clear(staleTimer); staleTimer = null;
    clear(backoffTimer); backoffTimer = null;
    attempt429 = 0;
  }

  function pullNow(reason: PullReason): Promise<void> {
    if (stopped) return Promise.resolve();
    if (running) {
      if (reason === 'credential') credentialAgain = true;
      else { followUp = true; if (reason === 'manual') manualAgain = true; }
      return running;
    }
    if (reason === 'credential') dropWaits();
    running = (async () => {
      let why = reason;
      try {
        for (;;) {
          followUp = false;
          manualAgain = false;
          const target = announced;
          let res: PullResult;
          try { res = await deps.pull(why); } catch { res = { kind: 'failed' }; }
          if (stopped) return;
          if (credentialAgain) {
            // Rule 8: the ended pull was the old credential's; its outcome decides nothing.
            credentialAgain = false;
            dropWaits();
            why = 'credential';
            continue;
          }
          handle(res, target);
          // Rule 2: one follow-up for whatever was announced during the pull;
          // not when a backoff or stale retry owns the next pull, nor when the
          // pull already handled the latest announced value.
          if (manualAgain && backoffTimer === null) { why = 'manual'; continue; }
          if (!followUp || backoffTimer !== null || staleTimer !== null) return;
          if (res.kind !== 'applied' || announced === handled) return;
          why = 'follow-up';
        }
      } finally {
        running = null;
      }
    })();
    return running;
  }

  function announce(seq: number, source: string): void {
    if (stopped) return;
    announced = seq;
    if (seq === handled) return;
    if (running) { followUp = true; return; }
    if (changeTimer !== null || backoffTimer !== null || staleTimer !== null) return;
    const ms = changePullDelayMs(random);
    // Logged once per value: a pull that keeps failing does not log at every heartbeat.
    if (lastLogged !== seq) deps.log(`cloud secret sync: changeSeq ${seq} (from the ${source}) differs from the last handled ${handled ?? 'none'}; pulling in ${secs(ms)}`);
    lastLogged = seq;
    changeTimer = deps.setTimeout(() => {
      changeTimer = null;
      // Another pull (periodic, manual) may have handled it during the wait.
      if (announced === handled) return;
      void pullNow('change');
    }, ms);
  }

  function reset(): void {
    handled = null;
    announced = null;
    staleTries = 0;
    staleFor = null;
    lastLogged = null;
    clear(changeTimer); changeTimer = null;
    clear(staleTimer); staleTimer = null;
  }

  function stop(): void {
    stopped = true;
    for (const t of [changeTimer, staleTimer, backoffTimer, periodicTimer]) clear(t);
    changeTimer = staleTimer = backoffTimer = periodicTimer = null;
  }

  return {
    start: () => { armPeriodic(); return pullNow('start'); },
    announce,
    pullNow,
    idle: () => !stopped && running === null && changeTimer === null && staleTimer === null && backoffTimer === null,
    reset,
    stop,
    state: () => ({ handled, announced }),
  };
}
