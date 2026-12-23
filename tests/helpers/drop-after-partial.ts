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
import type http from 'node:http';
import { expect } from 'vitest';

/** How long a drop waits for the partial file to hold bytes before giving up. */
export const DROP_WAIT_CAP_MS = 10_000;

export interface PartialDropper {
  /**
   * Destroy res once partialFile holds at least minBytes (default 1). At the
   * cap it destroys anyway and records a failure; a client that closes the
   * connection first (e.g. on its own stall timeout) is recorded too.
   */
  dropOncePartial(res: http.ServerResponse, partialFile: string, minBytes?: number): void;
  /** Fail the calling test unless every drop happened once its partial file was big enough. */
  expectDropped(): void;
  /** Stop pending polls. */
  dispose(): void;
}

export function partialDropper(capMs = DROP_WAIT_CAP_MS): PartialDropper {
  const failures: string[] = [];
  /** Drops still waiting, by partial file, with the size last seen. */
  const waiting = new Map<string, string>();
  let disposed = false;
  const timers = new Set<NodeJS.Timeout>();
  return {
    dropOncePartial(res, partialFile, minBytes = 1) {
      const started = Date.now();
      let size = 0;
      let done = false;
      const state = () => `drop after partial: ${partialFile} holds ${size} bytes, under ${minBytes}, ${Date.now() - started} ms after the bytes were sent`;
      const finish = (failure?: string) => {
        done = true;
        waiting.delete(partialFile);
        if (failure) failures.push(failure);
        res.destroy();
      };
      res.once('close', () => { if (!done) finish(`${state()}; the client closed the connection first`); });
      const poll = () => {
        if (disposed || done) return;
        try { size = fs.statSync(partialFile).size; } catch { size = 0; }
        if (size >= minBytes) { finish(); return; }
        if (Date.now() - started >= capMs) { finish(state()); return; }
        waiting.set(partialFile, state());
        const t = setTimeout(() => { timers.delete(t); poll(); }, 5);
        timers.add(t);
      };
      poll();
    },
    expectDropped() {
      expect([...failures, ...waiting.values()]).toEqual([]);
    },
    dispose() {
      disposed = true;
      for (const t of timers) clearTimeout(t);
      timers.clear();
    },
  };
}
