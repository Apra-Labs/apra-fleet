/**
 * execute_command max_total_s: a hard wall-clock ceiling, distinct from the
 * timeout_s inactivity timer.
 *
 * The strategy is the REAL local strategy (so the real timers run), wrapped in
 * a spy that records the arguments execCommand receives. The chatty command is
 * a POSIX shell loop, so the real-process tests are skipped on Windows hosts
 * (the loop syntax is bash-only; the argument/schema/refusal tests run everywhere).
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { makeTestLocalAgent, backupAndResetRegistry, restoreRegistry } from './test-helpers.js';
import { addAgent } from '../src/services/registry.js';
import { executeCommand, executeCommandSchema } from '../src/tools/execute-command.js';
import type { ExecuteCommandResult } from '../src/tools/execute-command.js';
import { waitUntil } from './helpers/wait-until.js';

const { execSpy } = vi.hoisted(() => ({ execSpy: vi.fn() }));

vi.mock('../src/services/strategy.js', async (importActual) => {
  const actual = await importActual<typeof import('../src/services/strategy.js')>();
  return {
    ...actual,
    getStrategy: (agent: any) => {
      const real = actual.getStrategy(agent);
      return new Proxy(real, {
        get(target, prop, receiver) {
          if (prop === 'execCommand') {
            return (...args: unknown[]) => {
              execSpy(...args);
              return (target as any).execCommand(...args);
            };
          }
          const v = Reflect.get(target, prop, receiver);
          return typeof v === 'function' ? v.bind(target) : v;
        },
      });
    },
  };
});

const isWindows = process.platform === 'win32';
// Prints a line every 200ms for ~30s unless killed. The marker file records
// the shell's pid so the test can prove the killed process is gone.
function chattyCommand(pidFile: string): string {
  return `echo $$ > '${pidFile}'; i=0; while [ $i -lt 150 ]; do echo tick $i; sleep 0.2; i=$((i+1)); done`;
}

function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

describe('execute_command max_total_s', () => {
  let workDir: string;
  let member: ReturnType<typeof makeTestLocalAgent>;

  beforeEach(() => {
    backupAndResetRegistry();
    execSpy.mockClear();
    workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'fleet-maxtotal-'));
    member = makeTestLocalAgent({ friendlyName: 'maxtotal-member', workFolder: workDir });
    addAgent(member);
  });

  afterEach(() => {
    restoreRegistry();
    fs.rmSync(workDir, { recursive: true, force: true });
  });

  it.skipIf(isWindows)('kills a chatty command at max_total_s even though output keeps resetting timeout_s', async () => {
    const pidFile = path.join(workDir, 'pid.txt');
    const started = Date.now();
    const result = await executeCommand({
      member_id: member.id, command: chattyCommand(pidFile), timeout_s: 60, max_total_s: 2, long_running: false,
      max_retries: 3,
    }) as ExecuteCommandResult;
    const elapsed = Date.now() - started;

    expect(elapsed).toBeLessThan(15_000);
    expect(result.structuredContent?.isError).toBe(true);
    expect(result.structuredContent?.reason).toBe('max_total_time');
    expect(result.structuredContent?.exitCode).toBe(-1);

    // maxTotalMs reached the strategy (the 3rd execCommand argument).
    const mainCall = execSpy.mock.calls.find(c => String(c[0]).includes('tick'));
    expect(mainCall![2]).toBe(2000);

    // The killed command's process is gone.
    const pid = Number(fs.readFileSync(pidFile, 'utf8').trim());
    expect(Number.isInteger(pid) && pid > 0).toBe(true);
    // Well before the ~30s at which the loop would end by itself.
    await waitUntil(() => !pidAlive(pid), `the killed shell ${pid} exiting`, 10_000);
  }, 30_000);

  it.skipIf(isWindows)('timeout_s alone is inactivity-only: a command that keeps printing is not killed by it', async () => {
    // Prints every 200ms for ~3s, well past timeout_s=1.
    const cmd = 'i=0; while [ $i -lt 15 ]; do echo tick $i; sleep 0.2; i=$((i+1)); done';
    const result = await executeCommand({
      member_id: member.id, command: cmd, timeout_s: 1, long_running: false, max_retries: 3,
    }) as ExecuteCommandResult;

    expect(result.structuredContent?.isError).toBeUndefined();
    expect(result.structuredContent?.exitCode).toBe(0);
    expect(result.structuredContent?.stdout).toContain('tick 14');
  }, 30_000);

  it('passes maxTotalMs undefined to strategy.execCommand when max_total_s is omitted', async () => {
    const cmd = 'echo hi';
    await executeCommand({ member_id: member.id, command: cmd, timeout_s: 5, long_running: false, max_retries: 3 });
    const mainCall = execSpy.mock.calls.find(c => String(c[0]).includes('hi'));
    expect(mainCall).toBeDefined();
    expect(mainCall![1]).toBe(5000);
    expect(mainCall![2]).toBeUndefined();
  });

  it('refuses long_running with max_total_s, naming both parameters, and launches nothing', async () => {
    const result = await executeCommand({
      member_id: member.id, command: 'echo hi', timeout_s: 5, max_total_s: 10, long_running: true, max_retries: 3,
    });
    expect(typeof result).toBe('string');
    expect(result as string).toContain('max_total_s');
    expect(result as string).toContain('long_running');
    expect(execSpy).not.toHaveBeenCalled();
  });

  it('documents timeout_s as inactivity and exposes an optional max_total_s', () => {
    const { timeout_s, max_total_s } = executeCommandSchema.shape;
    expect(timeout_s.description).toMatch(/inactivity/i);
    expect(timeout_s.description).not.toMatch(/total time limit\)?\.?$/i);
    expect(max_total_s.isOptional()).toBe(true);
    expect(max_total_s.description).toMatch(/hard/i);
    expect(executeCommandSchema.safeParse({ member_id: 'x', command: 'ls' }).success).toBe(true);
    expect(executeCommandSchema.safeParse({ member_id: 'x', command: 'ls', max_total_s: 0 }).success).toBe(false);
    // Upper bound: the ms value must fit Node's 32-bit timer, else it fires at once.
    expect(executeCommandSchema.safeParse({ member_id: 'x', command: 'ls', max_total_s: 2147483 }).success).toBe(true);
    expect(executeCommandSchema.safeParse({ member_id: 'x', command: 'ls', max_total_s: 2147484 }).success).toBe(false);
    expect(max_total_s.description).toContain('2147483');
  });
});
