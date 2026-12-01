/**
 * Remote Git Bash members: a command over GITBASH_INLINE_COMMAND_MAX_BYTES is
 * not sent as the SSH exec request (Windows OpenSSH hands it to bash as one
 * command-line element, which MSYS argv reconstruction corrupts past ~8KB).
 * Instead the exec request is the short GITBASH_STDIN_EVAL_COMMAND and the
 * full command -- which may carry resolved secrets -- is written to the
 * channel stdin, then stdin is ended. Every other member, and commands at or
 * under the limit, keep the exact exec string and an empty stdin + end().
 *
 * ssh2 doubles follow tests/ssh-channel-leak.test.ts.
 */
import { EventEmitter } from 'node:events';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import type { Agent } from '../src/types.js';

class MockStream extends EventEmitter {
  stderr = new EventEmitter();
  written: Buffer[] = [];
  write = vi.fn((chunk: Buffer | string) => {
    this.written.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk, 'utf8'));
    return true;
  });
  end = vi.fn();
  close = vi.fn();
  finish(code = 0): void { this.emit('close', code); }
}

let clients: MockClient[] = [];

class MockClient extends EventEmitter {
  streams: MockStream[] = [];
  execCalls: string[] = [];
  end = vi.fn(() => { this.emit('close'); });
  connect(_config: unknown): void { this.emit('ready'); }
  exec(command: string, cb: (err: Error | null, stream?: MockStream) => void): void {
    this.execCalls.push(command);
    const s = new MockStream();
    this.streams.push(s);
    cb(null, s);
  }
}

vi.mock('ssh2', () => ({
  Client: vi.fn().mockImplementation(function mockClientCtor() {
    const c = new MockClient();
    clients.push(c);
    return c;
  }),
}));

function agentFor(overrides: Partial<Agent>): Agent {
  return {
    id: `agent-${Math.random().toString(36).slice(2)}`,
    friendlyName: 'stdin-delivery-member',
    host: `test-host-${Math.random().toString(36).slice(2)}`,
    port: 22,
    username: 'testuser',
    workFolder: '/c/work',
    llmProvider: 'claude',
    os: 'linux',
    ...overrides,
  } as Agent;
}

const FAKE_SECRET = 'fake-secret-value-7f3a9c';

/** A command of exactly `bytes` UTF-8 bytes carrying FAKE_SECRET. */
function commandOfBytes(bytes: number): string {
  const head = `export GIT_CONFIG_PARAMETERS="'credential.helper=!f() { echo password=${FAKE_SECRET}; }; f'"; echo "`;
  const tail = '"';
  const pad = bytes - Buffer.byteLength(head + tail, 'utf8');
  if (pad < 0) throw new Error('size too small');
  return head + 'x'.repeat(pad) + tail;
}

const flush = () => vi.advanceTimersByTimeAsync(0);

describe('SSH exec delivers oversized Git Bash commands on stdin', () => {
  let ssh: typeof import('../src/services/ssh.js');
  let delivery: typeof import('../src/services/gitbash-command-delivery.js');

  beforeEach(async () => {
    vi.resetModules();
    clients = [];
    ssh = await import('../src/services/ssh.js');
    delivery = await import('../src/services/gitbash-command-delivery.js');
    vi.useFakeTimers();
  });

  afterEach(() => {
    ssh.closeAllConnections();
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  async function run(agent: Agent, command: string): Promise<{ exec: string; stream: MockStream }> {
    const p = ssh.execCommand(agent, command, 5000);
    await flush();
    const client = clients[clients.length - 1];
    const stream = client.streams[0];
    stream.emit('data', Buffer.from('ok\n'));
    stream.finish(0);
    await expect(p).resolves.toMatchObject({ code: 0, stdout: 'ok\n' });
    return { exec: client.execCalls[0], stream };
  }

  it('oversized Git Bash command: short exec string, exact payload on stdin, then end()', async () => {
    const command = commandOfBytes(delivery.GITBASH_INLINE_COMMAND_MAX_BYTES + 1);
    const { exec, stream } = await run(agentFor({ os: 'windows', shell: 'gitbash' }), command);

    expect(exec).toBe(delivery.GITBASH_STDIN_EVAL_COMMAND);
    expect(exec).not.toContain(FAKE_SECRET);
    expect(Buffer.concat(stream.written).equals(Buffer.from(command, 'utf8'))).toBe(true);
    expect(stream.end).toHaveBeenCalledTimes(1);
    expect(stream.end).toHaveBeenCalledWith();
    expect(stream.write.mock.invocationCallOrder[0]).toBeLessThan(stream.end.mock.invocationCallOrder[0]);
  });

  it('small Git Bash command and non-Git-Bash members: exec string unchanged, nothing written, end() called', async () => {
    const small = commandOfBytes(200);
    const big = commandOfBytes(delivery.GITBASH_INLINE_COMMAND_MAX_BYTES * 3);
    const cases: Array<[Partial<Agent>, string]> = [
      [{ os: 'windows', shell: 'gitbash' }, small],
      [{ os: 'linux' }, big],
      [{ os: 'windows', shell: 'pwsh7' }, big],
    ];
    for (const [overrides, command] of cases) {
      const { exec, stream } = await run(agentFor(overrides), command);
      expect(exec).toBe(command);
      expect(stream.write).not.toHaveBeenCalled();
      expect(stream.end).toHaveBeenCalledTimes(1);
      expect(stream.end).toHaveBeenCalledWith();
    }
  });
});
