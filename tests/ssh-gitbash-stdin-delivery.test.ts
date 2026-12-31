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
import { spawn, spawnSync } from 'node:child_process';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import type { Agent } from '../src/types.js';
import { GITBASH_STDIN_EVAL_COMMAND } from '../src/services/gitbash-command-delivery.js';
import { resolveGitBashPath, pidWrapGitBash } from '../src/os/windows-gitbash.js';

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

/**
 * The ~10.6KB command from the field report: a fake secret up front and one
 * double-quoted string that opens before and closes after the 8KB mark (the
 * truncation point produced "unexpected EOF while looking for matching quote").
 */
function boundarySpanningCommand(): string {
  const head = `export GIT_CONFIG_PARAMETERS="'credential.helper=!f() { echo password=${FAKE_SECRET}; }; f'"; `;
  const filler = 'true; '.repeat(Math.ceil((7900 - head.length) / 6));
  const quoted = `echo "${'q'.repeat(700)}"; `;
  const tail = 'true; '.repeat(Math.ceil((10850 - (head + filler + quoted).length) / 6)) + 'echo done';
  return head + filler + quoted + tail;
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

  it('~10.6KB command with a quoted string across the 8KB mark: no secret in the exec request, exact bytes on stdin', async () => {
    const command = boundarySpanningCommand();
    expect(Buffer.byteLength(command, 'utf8')).toBeGreaterThan(10 * 1024);
    const open = command.indexOf('echo "');
    expect(open).toBeLessThan(8192);
    expect(command.indexOf('"', open + 6)).toBeGreaterThan(8192);

    const { exec, stream } = await run(agentFor({ os: 'windows', shell: 'gitbash' }), command);
    expect(exec).toBe(delivery.GITBASH_STDIN_EVAL_COMMAND);
    expect(Buffer.byteLength(exec, 'utf8')).toBeLessThanOrEqual(64);
    expect(exec).not.toContain(FAKE_SECRET);
    expect(exec).not.toContain('GIT_CONFIG_PARAMETERS');
    expect(Buffer.concat(stream.written).equals(Buffer.from(command, 'utf8'))).toBe(true);
    expect(stream.end).toHaveBeenCalledTimes(1);
    expect(stream.end).toHaveBeenCalledWith();
    expect(stream.write.mock.invocationCallOrder.at(-1)!).toBeLessThan(stream.end.mock.invocationCallOrder[0]);
  });

  it('threshold is in UTF-8 bytes: over the limit in bytes but not in chars goes on stdin', async () => {
    const limit = delivery.GITBASH_INLINE_COMMAND_MAX_BYTES;
    const command = `echo "${'\u00e9'.repeat(Math.ceil(limit / 2))}"`;
    expect(command.length).toBeLessThanOrEqual(limit);
    expect(Buffer.byteLength(command, 'utf8')).toBeGreaterThan(limit);
    const { exec, stream } = await run(agentFor({ os: 'windows', shell: 'gitbash' }), command);
    expect(exec).toBe(delivery.GITBASH_STDIN_EVAL_COMMAND);
    expect(Buffer.concat(stream.written).equals(Buffer.from(command, 'utf8'))).toBe(true);
  });

  it('exact threshold on Git Bash and every non-Git-Bash member: exec string unchanged, nothing written, end() called', async () => {
    const atLimit = commandOfBytes(delivery.GITBASH_INLINE_COMMAND_MAX_BYTES);
    const big = boundarySpanningCommand();
    const cases: Array<[Partial<Agent>, string]> = [
      [{ os: 'windows', shell: 'gitbash' }, atLimit],
      [{ os: 'linux' }, atLimit],
      [{ os: 'linux' }, big],
      [{ os: 'macos' }, big],
      [{ os: 'windows', shell: 'pwsh7' }, atLimit],
      [{ os: 'windows', shell: 'pwsh7' }, big],
      [{ os: 'windows', shell: 'powershell5' }, big],
      [{ os: 'windows' }, big],
    ];
    for (const [overrides, command] of cases) {
      const { exec, stream } = await run(agentFor(overrides), command);
      expect(exec).toBe(command);
      expect(stream.write).not.toHaveBeenCalled();
      expect(stream.end).toHaveBeenCalledTimes(1);
      expect(stream.end).toHaveBeenCalledWith();
    }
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

/**
 * Real bash: the exact exec request the impl sends, with a >10KB script piped
 * into stdin the way sshd feeds the channel stdin. Git for Windows bash on
 * Windows (never the WSL bash.exe on PATH), plain bash on Linux/macOS.
 */
function findRealBash(): string | undefined {
  if (process.platform === 'win32') {
    try { return resolveGitBashPath(); } catch { return undefined; }
  }
  const r = spawnSync('bash', ['-c', 'exit 0'], { stdio: 'ignore' });
  return r.status === 0 ? 'bash' : undefined;
}
const realBash = findRealBash();
const realBashSkip = realBash ? '' : ' [SKIPPED: no bash (Git for Windows bash on Windows) on this host]';

function runBash(bash: string, inline: string, stdin: string): Promise<{ stdout: string; stderr: string; code: number | null }> {
  return new Promise((resolve, reject) => {
    const child = spawn(bash, ['-c', inline], { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
    const out: Buffer[] = [];
    const err: Buffer[] = [];
    child.stdout.on('data', (d: Buffer) => out.push(d));
    child.stderr.on('data', (d: Buffer) => err.push(d));
    child.on('error', reject);
    child.on('close', (code) => resolve({
      stdout: Buffer.concat(out).toString('utf8'),
      stderr: Buffer.concat(err).toString('utf8'),
      code,
    }));
    child.stdin.end(Buffer.from(stdin, 'utf8'));
  });
}

describe.skipIf(!realBash)(`real bash runs a stdin-delivered script intact${realBashSkip}`, () => {
  /** >10KB script: a quoted string across the 8KB mark, a stdin reader, an end marker. */
  function script(): string {
    return [
      'echo "PAYLOAD_PID=$$"',
      `x="${'a'.repeat(9000)}"`,
      'echo "LEN=${#x}"',
      'r=$(cat); echo "CAT_GOT=[${#r}]"',
      "printf '%s\\n' 'utf8:q\u00e9'",
      `# ${'b'.repeat(3000)}`,
      'echo END_MARKER',
    ].join('\n') + '\n';
  }

  it('whole script runs, a stdin reader inside it sees EOF, and it runs in the same bash process', async () => {
    const body = script();
    expect(Buffer.byteLength(body, 'utf8')).toBeGreaterThan(10 * 1024);
    const r = await runBash(realBash!, `echo "INLINE_PID=$$"; ${GITBASH_STDIN_EVAL_COMMAND}`, body);
    expect(r.stderr).toBe('');
    expect(r.code).toBe(0);
    expect(r.stdout).toContain('LEN=9000\n');
    expect(r.stdout).toContain('CAT_GOT=[0]\n');
    expect(r.stdout).toContain('utf8:q\u00e9\n');
    expect(r.stdout.trimEnd().endsWith('END_MARKER')).toBe(true);
    const inline = /INLINE_PID=(\d+)/.exec(r.stdout)?.[1];
    const payload = /PAYLOAD_PID=(\d+)/.exec(r.stdout)?.[1];
    expect(inline).toBeDefined();
    expect(payload).toBe(inline);
  }, 30000);

  it.skipIf(process.platform !== 'win32')('Git Bash FLEET_PID wrapper still emits its marker when delivered on stdin', async () => {
    // The payload as execute_command sends it: the Git Bash pid wrapper around
    // a command that prints the winpid of its parent -- the backgrounded
    // subshell whose winpid the marker must carry.
    const inner = 'read -r w < "/proc/$PPID/winpid"; echo "SUBSHELL_WINPID=$w"';
    const body = pidWrapGitBash(`bash -c '${inner}'; : ${'c'.repeat(5000)}`) + '\n';
    expect(Buffer.byteLength(body, 'utf8')).toBeGreaterThan(4096);
    const r = await runBash(realBash!, GITBASH_STDIN_EVAL_COMMAND, body);
    expect(r.code).toBe(0);
    const marker = /^FLEET_PID:(\d+)\r?$/m.exec(r.stdout)?.[1];
    expect(marker).toBeDefined();
    const sub = /SUBSHELL_WINPID=(\d+)/.exec(r.stdout)?.[1];
    expect(sub).toBe(marker);
  }, 30000);
});
