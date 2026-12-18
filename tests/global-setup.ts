import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import type { TestProject } from 'vitest/node';
// @ts-expect-error -- plain .mjs helper shared with the node --test runners
import { ensureTestSandbox } from '../scripts/test-sandbox.mjs';
// @ts-expect-error -- plain .mjs helper shared with the node --test runners
import { reapAndCleanup } from '../scripts/msys-leak-guard.mjs';

// apra-fleet-2xs.9: tests/setup.ts used to point EVERY test run at the SAME fixed
// os.tmpdir()/apra-fleet-test-data directory, never cleaned up between runs, so two
// concurrent vitest processes (e.g. two overlapping orchestrator-dispatched sessions
// in the same checkout) read and wrote the exact same registry.json at once: the
// non-deterministic suite failures during the 2026-07-02 git-loss incident.
//
// Fix: globalSetup runs once in the MAIN vitest process (before any per-file worker is
// forked) and computes ONE unique directory per `vitest run` invocation
// (pid + random suffix), handed to every worker via `provide`/`inject`. No test file
// uses it as its data dir: tests/setup.ts gives each file its own profile (HOME, data
// dir) inside the run sandbox, so files run in parallel. KB suites compare their own
// data dir against it (tests/helpers/file-kb-data-dir.ts). Removed in the teardown hook.
export default function globalSetup(project: TestProject) {
  // Sandbox HOME/USERPROFILE/APRA_FLEET_DATA_DIR in the MAIN process before
  // any worker forks, so a bare `npx vitest` is as hermetic as `npm test`
  // (scripts/test-sandbox.mjs). Reused when the runner already made one.
  const sandbox = ensureTestSandbox(process.env);
  const startMs = Date.now();
  const dataDir = path.join(
    os.tmpdir(),
    `apra-fleet-test-data-${process.pid}-${crypto.randomBytes(4).toString('hex')}`
  );
  fs.mkdirSync(dataDir, { recursive: true });
  project.provide('APRA_FLEET_TEST_DATA_DIR', dataDir);

  return () => {
    try {
      fs.rmSync(dataDir, { recursive: true, force: true });
    } catch {
      // best-effort cleanup; a leftover temp dir is not fatal
    }
    // A sandbox made here (bare `npx vitest`): reap leaked Git Bash processes
    // before its temp dir goes (scripts/msys-leak-guard.mjs).
    if (sandbox.created) reapAndCleanup({ sandbox, sinceMs: startMs, label: 'vitest' });
  };
}

declare module 'vitest' {
  export interface ProvidedContext {
    APRA_FLEET_TEST_DATA_DIR: string;
  }
}
