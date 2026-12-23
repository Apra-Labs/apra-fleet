/**
 * For test servers that cut a download midway: drop the connection only once
 * the client has written some of the sent bytes to its partial file. Dropping
 * on a timer races the client on a slow runner -- a still-empty partial means
 * no Range on the next request, and a resume test then checks something else.
 *
 * One dropper per test: create it in beforeEach, dispose() it in afterEach so
 * a poll can never outlive its test and report into a later one.
 */
import fs from 'node:fs';
import { expect } from 'vitest';

/** How long a drop waits for the partial file to hold bytes before giving up. */
export const DROP_WAIT_CAP_MS = 10_000;

export interface PartialDropper {
  /**
   * Call drop() once partialFile holds at least minBytes (default 1); at the
   * cap, drop anyway and record a failure.
   */
  dropOncePartial(partialFile: string, drop: () => void, minBytes?: number): void;
  /** Fail the calling test if a drop hit the cap (the partial file stayed too small). */
  expectNoTimeout(): void;
  /** Stop pending polls. */
  dispose(): void;
}

export function partialDropper(capMs = DROP_WAIT_CAP_MS): PartialDropper {
  let failure: string | undefined;
  let disposed = false;
  const timers = new Set<NodeJS.Timeout>();
  return {
    dropOncePartial(partialFile, drop, minBytes = 1) {
      const started = Date.now();
      const poll = () => {
        if (disposed) return;
        let size = 0;
        try { size = fs.statSync(partialFile).size; } catch { /* not created yet */ }
        if (size >= minBytes) { drop(); return; }
        if (Date.now() - started >= capMs) {
          failure ??= `drop after partial: ${partialFile} holds ${size} bytes, under ${minBytes}, ${capMs} ms after the bytes were sent`;
          drop();
          return;
        }
        const t = setTimeout(() => { timers.delete(t); poll(); }, 5);
        timers.add(t);
      };
      poll();
    },
    expectNoTimeout() {
      expect(failure).toBeUndefined();
    },
    dispose() {
      disposed = true;
      for (const t of timers) clearTimeout(t);
      timers.clear();
    },
  };
}
