import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { EventEmitter } from 'node:events';
import { spawn, spawnSync } from 'node:child_process';

// apra-fleet-oomh.14 -- regression guard for the single-entry-point invariant
// the sibling impl task (apra-fleet-oomh.9, streak ci-test-entrypoint) relies
// on: root `npm test` (scripts/run-all-tests.mjs) must enumerate ALL SIX
// suites (a vitest run, the @apralabs/apra-fleet-client,
// @apralabs/apra-fleet-workflow, @apralabs/apra-fleet-se and
// @apralabs/apra-fleet-gateway workspaces, and
// the packages/apra-fleet-se/apra-pm prefix path) and must not short-circuit
// the remaining suites when an earlier one fails.
//
// TECHNIQUE (per the bead's gotcha -- do not execute the script for real):
// this test dynamically imports scripts/run-all-tests.mjs itself, with
// node:child_process's spawn and spawnSync mocked and process.exit spied on, so
// the script's REAL top-level control flow (the suites loop, the `failed` flag,
// the final process.exit call) runs -- this is not a re-derivation of that
// logic inside the test body. It never actually spawns a subprocess: the
// script's own first suite entry is `npm exec -- vitest run`, and this guard
// lives inside the vitest suite itself -- letting it spawn a real subprocess
// here would recurse into `vitest run` and take minutes or hang. vi.mock
// intercepts spawn and spawnSync before the script's own import resolves, and
// vi.resetModules() + a fresh dynamic import is required per test because the
// script runs its suites loop unconditionally at import time and Vitest would
// otherwise cache that first run's side effects across tests.
//
// Suite identity (name + argv) is read from the *paired* runtime evidence the
// script itself produces each iteration -- the "> running <name> suite..."
// console.log immediately before that suite's spawn call -- and matched
// into a Map keyed by name, not by call position. This means a reordering of
// the suites array (which preserves behaviour) cannot produce a false
// failure here, unlike asserting on raw array/call position or grepping the
// file's source text.

vi.mock('node:child_process', () => ({
  spawn: vi.fn(),
  spawnSync: vi.fn(),
}));

// The Git Bash leak guard reads the real process table on Windows; this test
// is about suite enumeration only, so the guard is a no-op here.
vi.mock('../scripts/msys-leak-guard.mjs', () => ({
  reapLeakedMsys: () => ({ leaks: [], killed: false }),
  reapLeftoverChildren: () => ({ leftovers: [], killed: false }),
  reapAndCleanup: ({ sandbox }: { sandbox: { cleanup: () => void } }) => { sandbox.cleanup(); return { leaks: [], killed: false, mapped: false }; },
}));

interface MockChildProcess extends EventEmitter {
  pid: number;
  kill: ReturnType<typeof vi.fn>;
}

function createMockChildProcess(exitCode = 0): MockChildProcess {
  const child = Object.assign(new EventEmitter(), {
    pid: 12345,
    kill: vi.fn(),
  });
  queueMicrotask(() => {
    child.emit('exit', exitCode);
  });
  return child;
}

const SCRIPT_PATH = '../scripts/run-all-tests.mjs';
const npmCmd = process.platform === 'win32' ? 'npm.cmd' : 'npm';

async function runScript(): Promise<{ exitSpy: ReturnType<typeof vi.spyOn> }> {
  vi.resetModules();
  const exitSpy = vi.spyOn(process, 'exit').mockImplementation(((() => undefined) as unknown) as (code?: number) => never);
  await import(SCRIPT_PATH);
  return { exitSpy };
}

/** Pairs each "> running <name> suite..." console.log with the spawn call
 * emitted in the same loop iteration, so suite identity is resolved from
 * runtime behaviour rather than call position or source text. */
function extractSuiteRuns(logSpy: ReturnType<typeof vi.spyOn>): Map<string, unknown[]> {
  const runningLines = logSpy.mock.calls
    .map((args) => String(args[0]))
    .filter((line) => /running .+ suite\.\.\./.test(line));
  const names = runningLines.map((line) => {
    const m = line.match(/running (.+) suite\.\.\./);
    if (!m) throw new Error(`could not parse suite name from log line: ${line}`);
    return m[1];
  });

  const calls = vi.mocked(spawn).mock.calls;
  expect(names).toHaveLength(calls.length);

  const byName = new Map<string, unknown[]>();
  names.forEach((name, i) => {
    const [cmd, argv] = calls[i];
    byName.set(name, [cmd, ...(argv as string[])]);
  });
  return byName;
}

describe('scripts/run-all-tests.mjs suite enumeration and failure semantics', () => {
  let logSpy: ReturnType<typeof vi.spyOn>;
  // The lane and shard come from the env; pin the default (core, unsharded)
  // so a CI job running in another lane or shard does not change what this
  // asserts.
  const savedLane = process.env.APRA_TEST_LANE;
  const savedShard = process.env.APRA_TEST_SHARD;

  beforeEach(() => {
    delete process.env.APRA_TEST_LANE;
    delete process.env.APRA_TEST_SHARD;
    vi.mocked(spawn).mockReset();
    vi.mocked(spawnSync).mockReset();
    vi.mocked(spawn).mockImplementation(() => createMockChildProcess(0));
    logSpy = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
  });

  afterEach(() => {
    vi.restoreAllMocks();
    if (savedLane === undefined) delete process.env.APRA_TEST_LANE; else process.env.APRA_TEST_LANE = savedLane;
    if (savedShard === undefined) delete process.env.APRA_TEST_SHARD; else process.env.APRA_TEST_SHARD = savedShard;
  });

  it('enumerates exactly the vitest, apra-fleet-client, apra-fleet-workflow, apra-fleet-se, apra-fleet-gateway, and apra-pm suites with their real argv', async () => {
    vi.mocked(spawn).mockImplementation(() => createMockChildProcess(0));

    await runScript();

    const byName = extractSuiteRuns(logSpy);
    expect(byName.size).toBe(6);
    expect(byName.get('vitest')).toEqual([npmCmd, 'exec', '--', 'vitest', 'run']);
    expect(byName.get('apra-fleet-client')).toEqual([npmCmd, 'test', '--workspace=@apralabs/apra-fleet-client']);
    expect(byName.get('apra-fleet-workflow')).toEqual([npmCmd, 'test', '--workspace=@apralabs/apra-fleet-workflow']);
    expect(byName.get('apra-fleet-se')).toEqual([npmCmd, 'test', '--workspace=@apralabs/apra-fleet-se']);
    expect(byName.get('apra-fleet-gateway')).toEqual([npmCmd, 'test', '--workspace=@apralabs/apra-fleet-gateway']);
    expect(byName.get('apra-pm')).toEqual([npmCmd, 'test', '--prefix', 'packages/apra-fleet-se/apra-pm']);
  });

  it('keeps running the remaining suites after an earlier one fails, and exits non-zero overall', async () => {
    vi.mocked(spawn)
      .mockImplementationOnce(() => createMockChildProcess(1))
      .mockImplementation(() => createMockChildProcess(0));

    const { exitSpy } = await runScript();

    // All six suites still ran -- the first failure did not skip the rest.
    expect(vi.mocked(spawn).mock.calls).toHaveLength(6);
    expect(exitSpy).toHaveBeenCalledWith(1);
  });

  it('exits zero when every suite passes', async () => {
    vi.mocked(spawn).mockImplementation(() => createMockChildProcess(0));

    const { exitSpy } = await runScript();

    expect(vi.mocked(spawn).mock.calls).toHaveLength(6);
    expect(exitSpy).toHaveBeenCalledWith(0);
  });

  it('shard 1/2 runs half of vitest plus apra-fleet-se; shard 2/2 the other half plus the small suites', async () => {
    process.env.APRA_TEST_SHARD = '1/2';
    await runScript();
    let byName = extractSuiteRuns(logSpy);
    expect([...byName.keys()]).toEqual(['vitest', 'apra-fleet-se']);
    expect(byName.get('vitest')).toEqual([npmCmd, 'exec', '--', 'vitest', 'run', '--shard=1/2']);

    vi.mocked(spawn).mockClear();
    logSpy.mockClear();
    process.env.APRA_TEST_SHARD = '2/2';
    await runScript();
    byName = extractSuiteRuns(logSpy);
    expect([...byName.keys()]).toEqual(['vitest', 'apra-fleet-client', 'apra-fleet-workflow', 'apra-fleet-gateway', 'apra-pm']);
    expect(byName.get('vitest')).toEqual([npmCmd, 'exec', '--', 'vitest', 'run', '--shard=2/2']);
  });

  it('the full lane adds the Linux real-bd topology suite on Linux only', async () => {
    process.env.APRA_TEST_LANE = 'full';
    await runScript();
    const byName = extractSuiteRuns(logSpy);
    expect(byName.has('apra-fleet-se-real-bd-topology')).toBe(process.platform === 'linux');
    expect(byName.size).toBe(process.platform === 'linux' ? 7 : 6);
  });

  it('fails loudly on an unknown lane instead of running a guessed one', async () => {
    process.env.APRA_TEST_LANE = 'fast';
    await expect(runScript()).rejects.toThrow(/APRA_TEST_LANE must be one of core, full/);
    expect(vi.mocked(spawn)).not.toHaveBeenCalled();
  });
});
