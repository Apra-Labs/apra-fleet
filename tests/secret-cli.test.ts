/**
 * T5: Unit tests for secret CLI — arg parsing, error messages, output formatting.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { EventEmitter } from 'node:events';

// ---------------------------------------------------------------------------
// Hoisted mocks (must be defined before vi.mock calls)
// ---------------------------------------------------------------------------

const {
  mockNetConnect,
  mockReadlineCreateInterface,
  mockCollectSecret,
  mockCredentialList,
  mockCredentialDelete,
  mockCredentialSet,
  mockCredentialUpdate,
} = vi.hoisted(() => ({
  mockNetConnect: vi.fn(),
  mockReadlineCreateInterface: vi.fn(),
  mockCollectSecret: vi.fn(),
  mockCredentialList: vi.fn(),
  mockCredentialDelete: vi.fn(),
  mockCredentialSet: vi.fn(),
  mockCredentialUpdate: vi.fn(),
}));

vi.mock('node:net', () => ({
  default: { connect: mockNetConnect },
}));

vi.mock('node:readline', () => ({
  default: { createInterface: mockReadlineCreateInterface },
}));

vi.mock('../src/utils/collect-secret.js', () => ({
  collectSecret: mockCollectSecret,
  NON_TTY_SET_MESSAGE: 'x secret --set needs a terminal to read the value. Add -y to pipe stdin.',
}));

vi.mock('../src/services/auth-socket.js', () => ({
  getSocketPath: vi.fn().mockReturnValue('/tmp/apra-fleet-test.sock'),
}));

vi.mock('../src/services/credential-store.js', () => ({
  credentialList: mockCredentialList,
  credentialDelete: mockCredentialDelete,
  credentialSetValue: mockCredentialSet,
  credentialUpdate: mockCredentialUpdate,
  isLiveSecret: () => false,
}));

import { runSecret } from '../src/cli/secret.js';

// ---------------------------------------------------------------------------
// Test helpers
// ---------------------------------------------------------------------------

class ExitError extends Error {
  constructor(public readonly code: number) {
    super(`process.exit(${code})`);
    this.name = 'ExitError';
  }
}

function makeErrorSocket(): any {
  const emitter = new EventEmitter() as any;
  emitter.write = vi.fn();
  emitter.end = vi.fn();
  process.nextTick(() => emitter.emit('error', new Error('ENOENT')));
  return emitter;
}

function makeSuccessSocket(response: object): any {
  const emitter = new EventEmitter() as any;
  emitter.end = vi.fn();
  emitter.write = vi.fn(() => {
    process.nextTick(() => {
      emitter.emit('data', Buffer.from(JSON.stringify(response) + '\n'));
    });
  });
  return emitter;
}

let exitSpy: ReturnType<typeof vi.spyOn>;
let logSpy: ReturnType<typeof vi.spyOn>;
let errSpy: ReturnType<typeof vi.spyOn>;

const origIsTTY = Object.getOwnPropertyDescriptor(process.stdin, 'isTTY');
function setStdinTTY(v: boolean | undefined) {
  Object.defineProperty(process.stdin, 'isTTY', { value: v, configurable: true, writable: true });
}

beforeEach(() => {
  vi.clearAllMocks();
  // --set without -y needs a terminal; default to a TTY like an interactive run.
  setStdinTTY(true);

  exitSpy = vi.spyOn(process, 'exit').mockImplementation((code?: number) => {
    throw new ExitError(code ?? 0);
  });
  logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
  errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});

  mockCredentialList.mockReturnValue([]);
  mockCredentialDelete.mockReturnValue(true);
  mockCredentialSet.mockReturnValue({ name: 'x', scope: 'persistent', network_policy: 'allow', created_at: '', allowedMembers: '*', existed: false, kept: false });
  mockCredentialUpdate.mockReturnValue({ members: '*', network_policy: 'allow' });
  mockCollectSecret.mockResolvedValue('my-secret-value');

  // Stub readline for --delete --all and the server-launched refusal pause
  mockReadlineCreateInterface.mockReturnValue({
    question: vi.fn((_prompt: string, cb: (ans: string) => void) => cb('n')),
    close: vi.fn(),
    on: vi.fn(),
  });
});

afterEach(() => {
  if (origIsTTY) Object.defineProperty(process.stdin, 'isTTY', origIsTTY);
  else delete (process.stdin as any).isTTY;
  exitSpy.mockRestore();
  logSpy.mockRestore();
  errSpy.mockRestore();
  vi.restoreAllMocks();
});

// ---------------------------------------------------------------------------
// No-arg / help
// ---------------------------------------------------------------------------

describe('runSecret: no args', () => {
  it('prints usage and exits 1 when called with no args', async () => {
    await expect(runSecret([])).rejects.toThrow(ExitError);
    expect(exitSpy).toHaveBeenCalledWith(1);
  });

  it('exits 0 for --help', async () => {
    await expect(runSecret(['--help'])).rejects.toThrow(ExitError);
    expect(exitSpy).toHaveBeenCalledWith(0);
    expect(errSpy.mock.calls.flat().join('\n')).not.toContain('--confirm');
  });
});

// A non-zero exit also lets a still-running older server treat its prompt as cancelled.
describe('runSecret: the removed --confirm', () => {
  it.each([
    [['--confirm', 'tok']],
    [['--confirm', 'tok', '--context', 'curl x', '--on', 'alice']],
    [['--update', 'tok', '--confirm']],
  ])('%j says it was removed and exits 1 without touching the store', async (args) => {
    await expect(runSecret(args)).rejects.toThrow(ExitError);
    expect(exitSpy).toHaveBeenCalledWith(1);
    expect(errSpy.mock.calls.flat().join('\n')).toContain('--confirm is not an option');
    expect(mockCredentialUpdate).not.toHaveBeenCalled();
  });
});

// ---------------------------------------------------------------------------
// Name validation (NAME_REGEX = /^[a-zA-Z0-9_]{1,64}$/)
// ---------------------------------------------------------------------------

describe('runSecret: name validation via --delete', () => {
  it('accepts lowercase letters', async () => {
    await runSecret(['--delete', 'valid_name']);
    expect(exitSpy).not.toHaveBeenCalled();
  });

  it('accepts uppercase letters and digits', async () => {
    await runSecret(['--delete', 'ABC123']);
    expect(exitSpy).not.toHaveBeenCalled();
  });

  it('accepts exactly 64-character name', async () => {
    const name = 'a'.repeat(64);
    await runSecret(['--delete', name]);
    expect(exitSpy).not.toHaveBeenCalled();
  });

  it('accepts name with hyphen', async () => {
    mockCredentialDelete.mockReturnValue(true);
    await runSecret(['--delete', 'bad-name']);
    expect(mockCredentialDelete).toHaveBeenCalledWith('bad-name');
  });

  it('rejects name with space', async () => {
    await expect(runSecret(['--delete', 'bad name'])).rejects.toThrow(ExitError);
    expect(exitSpy).toHaveBeenCalledWith(1);
  });

  it('rejects name longer than 64 characters', async () => {
    const name = 'a'.repeat(65);
    await expect(runSecret(['--delete', name])).rejects.toThrow(ExitError);
    expect(exitSpy).toHaveBeenCalledWith(1);
    const msg = errSpy.mock.calls.flat().join('\n');
    expect(msg).toContain('[a-zA-Z0-9_-]{1,64}');
  });
});

// ---------------------------------------------------------------------------
// --list
// ---------------------------------------------------------------------------

describe('runSecret --list', () => {
  it('prints "No secrets stored." when list is empty', async () => {
    mockCredentialList.mockReturnValue([]);
    await runSecret(['--list']);
    expect(logSpy).toHaveBeenCalledWith('No secrets stored.');
  });

  it('prints a table with NAME/SCOPE/POLICY/MEMBERS/EXPIRES headers', async () => {
    mockCredentialList.mockReturnValue([
      {
        name: 'my_token',
        scope: 'persistent',
        network_policy: 'allow',
        created_at: '2026-01-01T00:00:00.000Z',
        allowedMembers: '*',
        expiresAt: undefined,
      },
    ]);
    await runSecret(['--list']);

    const output = logSpy.mock.calls.map(c => c[0]).join('\n');
    expect(output).toContain('NAME');
    expect(output).toContain('SCOPE');
    expect(output).toContain('POLICY');
    expect(output).toContain('MEMBERS');
    expect(output).toContain('EXPIRES');
    expect(output).toContain('my_token');
    expect(output).toContain('persistent');
    expect(output).toContain('allow');
    expect(output).toContain('*');
    // Secret value must NOT appear
    expect(output).not.toContain('secret');
  });

  it('shows "—" for missing expiresAt', async () => {
    mockCredentialList.mockReturnValue([
      { name: 'tok', scope: 'session', network_policy: 'allow', created_at: '', allowedMembers: '*' },
    ]);
    await runSecret(['--list']);
    const output = logSpy.mock.calls.map(c => c[0]).join('\n');
    expect(output).toContain('—');
  });

  it('marks only past expiries with [expired]', async () => {
    mockCredentialList.mockReturnValue([
      { name: 'old_tok', scope: 'persistent', network_policy: 'allow', created_at: '', allowedMembers: '*', expiresAt: new Date(Date.now() - 3600_000).toISOString() },
      { name: 'new_tok', scope: 'persistent', network_policy: 'allow', created_at: '', allowedMembers: '*', expiresAt: new Date(Date.now() + 3600_000).toISOString() },
      { name: 'none_tok', scope: 'session', network_policy: 'allow', created_at: '', allowedMembers: '*' },
    ]);
    await runSecret(['--list']);
    const lines = logSpy.mock.calls.map(c => String(c[0]));
    expect(lines.find(l => l.includes('old_tok'))).toContain('[expired]');
    expect(lines.find(l => l.includes('new_tok'))).not.toContain('[expired]');
    expect(lines.find(l => l.includes('none_tok'))).not.toContain('[expired]');
  });
});

// ---------------------------------------------------------------------------
// --set
// ---------------------------------------------------------------------------

describe('runSecret --set', () => {
  it('exits 1 when name argument is missing', async () => {
    await expect(runSecret(['--set'])).rejects.toThrow(ExitError);
    expect(exitSpy).toHaveBeenCalledWith(1);
    const msg = errSpy.mock.calls.flat().join('\n');
    expect(msg).toContain('Usage');
  });

  it('exits 1 for invalid name', async () => {
    await expect(runSecret(['--set', 'bad-name!'])).rejects.toThrow(ExitError);
    expect(exitSpy).toHaveBeenCalledWith(1);
    const msg = errSpy.mock.calls.flat().join('\n');
    expect(msg).toContain('Invalid credential name');
  });

  it('calls collectSecret with default prompt when no --prompt flag', async () => {
    mockNetConnect.mockImplementation(() => makeErrorSocket());
    await runSecret(['--set', 'my_secret']);
    expect(mockCollectSecret).toHaveBeenCalledWith('Enter value for my_secret');
  });

  it('calls collectSecret with custom prompt when --prompt is given', async () => {
    mockNetConnect.mockImplementation(() => makeErrorSocket());
    await runSecret(['--set', 'my_secret', '--prompt', 'SSH password for host']);
    expect(mockCollectSecret).toHaveBeenCalledWith('SSH password for host');
  });

  it.each([[[]], [['--persist']], [['--persist:true']]])('with no server, --set %j stores the value persistently', async (flags) => {
    mockNetConnect.mockImplementation(() => makeErrorSocket());
    await runSecret(['--set', 'my_secret', ...flags]);
    expect(mockCredentialSet).toHaveBeenCalledWith('my_secret', 'my-secret-value', { persist: true });
    expect(exitSpy).not.toHaveBeenCalled();
  });

  it('with no server, --persist:false stores nothing and exits 1 saying how to store it', async () => {
    mockNetConnect.mockImplementation(() => makeErrorSocket());
    await expect(runSecret(['--set', 'my_secret', '--persist:false'])).rejects.toThrow(ExitError);
    expect(exitSpy).toHaveBeenCalledWith(1);
    expect(mockCredentialSet).not.toHaveBeenCalled();
    const msg = errSpy.mock.calls.flat().join('\n');
    expect(msg).toContain('No waiting request');
    expect(msg).toContain('leave out --persist:false to store it');
  });

  it.each([
    [['--persist:yes'], 'Unknown option "--persist:yes"'],
    [['--persist:true', '--persist:false'], 'cannot be combined'],
    [['--persist:false', '--deny'], 'cannot be combined with --persist:false'],
    [['--persist:false', '--expires-at', 'none'], 'cannot be combined with --persist:false'],
  ])('--set %j is refused before any value is read', async (flags, text) => {
    await expect(runSecret(['--set', 'my_secret', ...flags])).rejects.toThrow(ExitError);
    expect(exitSpy).toHaveBeenCalledWith(1);
    expect(mockCollectSecret).not.toHaveBeenCalled();
    expect(errSpy.mock.calls.flat().join('\n')).toContain(text);
  });

  // An older server opens its window with --ask-persist and replies {ok:true}
  // with no stored field. It keeps the value persistently when the delivery
  // says persist:true, so the window asks, as that server expects.
  describe('a window opened by an older server (--ask-persist, reply without stored)', () => {
    let sockets: any[];
    let questions: string[];
    const answer = (ans: string) => mockReadlineCreateInterface.mockReturnValue({
      question: vi.fn((prompt: string, cb: (a: string) => void) => { questions.push(prompt); cb(ans); }),
      close: vi.fn(),
      on: vi.fn(),
    });
    beforeEach(() => {
      sockets = [];
      questions = [];
      mockNetConnect.mockImplementation((_path: string, connectCb?: () => void) => {
        const socket = makeSuccessSocket({ ok: true });
        sockets.push(socket);
        if (connectCb) process.nextTick(connectCb);
        return socket;
      });
    });
    const sent = () => JSON.parse(String(sockets[0].write.mock.calls[0][0]));

    it('asks whether to persist; no answer y sends persist:false, and nothing is stored here or claimed', async () => {
      answer('n');
      await runSecret(['--set', 'my_secret', '--ask-persist']);
      expect(exitSpy).not.toHaveBeenCalled();
      expect(questions.some((q) => q.includes('Persist this secret?'))).toBe(true);
      expect(sent().persist).toBe(false);
      expect(mockCredentialSet).not.toHaveBeenCalled();
      const msg = errSpy.mock.calls.flat().join('\n');
      expect(msg).toContain('delivered');
      expect(msg).not.toContain('Not kept as secret');
      expect(msg).not.toContain('Unknown option');
    });

    it('answer y sends persist:true', async () => {
      answer('y');
      await runSecret(['--set', 'my_secret', '--ask-persist']);
      expect(sent().persist).toBe(true);
      expect(mockCredentialSet).not.toHaveBeenCalled();
      expect(errSpy.mock.calls.flat().join('\n')).not.toContain('Not kept as secret');
    });

    it('an explicit --persist:false is not asked again', async () => {
      await runSecret(['--set', 'my_secret', '--ask-persist', '--persist:false']);
      expect(questions).toEqual([]);
      expect(sent().persist).toBe(false);
    });

    it('a window it opens with no flags makes no claim about where the value went', async () => {
      await runSecret(['--set', 'my_secret']);
      expect(mockCredentialSet).not.toHaveBeenCalled();
      const msg = errSpy.mock.calls.flat().join('\n');
      expect(msg).toContain('delivered');
      expect(msg).not.toContain('Not kept as secret');
    });

    it('--ask-persist is not in the help text', async () => {
      await expect(runSecret(['--help'])).rejects.toThrow(ExitError);
      expect(errSpy.mock.calls.flat().join('\n')).not.toContain('--ask-persist');
    });
  });

  it('sends the tier on the socket (persistent unless --persist:false) and no typed fields', async () => {
    const sockets: any[] = [];
    mockNetConnect.mockImplementation((_path: string, connectCb?: () => void) => {
      const socket = makeSuccessSocket({ ok: true });
      sockets.push(socket);
      if (connectCb) process.nextTick(connectCb);
      return socket;
    });
    await runSecret(['--set', 'my_secret', '--deny']);
    await runSecret(['--set', 'my_secret', '--persist:false']);
    const msgs = sockets.map((s) => JSON.parse(String(s.write.mock.calls[0][0])));
    expect(msgs.map((m) => m.persist)).toEqual([true, false]);
    expect(msgs.every((m) => !('given' in m))).toBe(true);
  });

  it('delivers via OOB when server is listening', async () => {
    mockNetConnect.mockImplementation((_path: string, connectCb?: () => void) => {
      const socket = makeSuccessSocket({ ok: true });
      if (connectCb) process.nextTick(connectCb);
      return socket;
    });
    await runSecret(['--set', 'my_secret']);
    expect(exitSpy).not.toHaveBeenCalled();
    const msg = errSpy.mock.calls.flat().join('\n');
    expect(msg).toContain('delivered');
  });

  it.each([[[]], [['--launched-by-server']]])('--set %j delivered to a request that does not store it stores nothing here', async (flags) => {
    // e.g. the window the server opens for an SSH password or API key: the
    // value is handed over, never kept under the member's name.
    mockNetConnect.mockImplementation((_path: string, connectCb?: () => void) => {
      const socket = makeSuccessSocket({ ok: true, stored: false });
      if (connectCb) process.nextTick(connectCb);
      return socket;
    });
    await runSecret(['--set', 'my_secret', ...flags]);
    expect(exitSpy).not.toHaveBeenCalled();
    expect(mockCredentialSet).not.toHaveBeenCalled();
    // A hand-typed command says the value was not kept and how to keep it;
    // the server-opened window (closed on delivery) does not.
    const msg = errSpy.mock.calls.flat().join('\n');
    const note = 'Not kept as secret my_secret: the waiting request only uses this value. Add --persist to also keep it as secret my_secret.';
    if (flags.length === 0) expect(msg).toContain(note);
    else expect(msg).not.toContain('Not kept as secret');
  });

  it('delivered to a request that stores it: not stored again, and typed flags are said not to apply', async () => {
    mockNetConnect.mockImplementation((_path: string, connectCb?: () => void) => {
      const socket = makeSuccessSocket({ ok: true, stored: true });
      if (connectCb) process.nextTick(connectCb);
      return socket;
    });
    await runSecret(['--set', 'my_secret', '--deny']);
    expect(mockCredentialSet).not.toHaveBeenCalled();
    expect(errSpy.mock.calls.flat().join('\n')).toContain('--deny on this command was not applied');
  });

  it('a request that takes the tier from the delivery (register_member): --persist:false is said to apply, not to be ignored', async () => {
    mockNetConnect.mockImplementation((_path: string, connectCb?: () => void) => {
      const socket = makeSuccessSocket({ ok: true, stored: true, tierFromDelivery: true });
      if (connectCb) process.nextTick(connectCb);
      return socket;
    });
    await runSecret(['--set', 'my_secret', '--persist:false']);
    const msg = errSpy.mock.calls.flat().join('\n');
    expect(msg).toContain('Stored by the waiting request as memory-only, as this command asked.');
    expect(msg).not.toContain('not applied');
    expect(mockCredentialSet).not.toHaveBeenCalled();
  });

  it('a request with its own tier (credential_store_set): --persist:false is said not to apply', async () => {
    mockNetConnect.mockImplementation((_path: string, connectCb?: () => void) => {
      const socket = makeSuccessSocket({ ok: true, stored: true });
      if (connectCb) process.nextTick(connectCb);
      return socket;
    });
    await runSecret(['--set', 'my_secret', '--persist:false']);
    const msg = errSpy.mock.calls.flat().join('\n');
    expect(msg).toContain('--persist:false on this command was not applied');
    expect(msg).not.toContain('as this command asked');
  });

  it('prints the server refusal and exits 1 when a live server answers ok:false (refused)', async () => {
    mockNetConnect.mockImplementation((_path: string, connectCb?: () => void) => {
      const socket = makeSuccessSocket({ ok: false, reason: 'refused', error: "Secret 'my_secret' was NOT stored: expired persistent record" });
      if (connectCb) process.nextTick(connectCb);
      return socket;
    });
    await expect(runSecret(['--set', 'my_secret'])).rejects.toThrow(ExitError);
    expect(exitSpy).toHaveBeenCalledWith(1);
    const msg = errSpy.mock.calls.flat().join('\n');
    expect(msg).toContain("[FAIL] Secret 'my_secret' was NOT stored: expired persistent record");
    expect(msg).not.toContain('delivered');
    expect(msg).not.toContain('No waiting request');
  });

  describe('server-launched refusal pauses before exit', () => {
    const REFUSAL = "Secret 'my_secret' was NOT stored: expired persistent record";
    let pressEnter: (() => void) | undefined;
    let questionMock: ReturnType<typeof vi.fn>;

    beforeEach(() => {
      pressEnter = undefined;
      setStdinTTY(true); // an attended window
      mockNetConnect.mockImplementation((_path: string, connectCb?: () => void) => {
        const socket = makeSuccessSocket({ ok: false, reason: 'refused', error: REFUSAL });
        if (connectCb) process.nextTick(connectCb);
        return socket;
      });
      // 'Persist this secret?' is answered at once; 'Press Enter to close'
      // stays unanswered until the test presses Enter.
      questionMock = vi.fn((prompt: string, cb: (ans: string) => void) => {
        if (prompt.includes('Press Enter to close')) pressEnter = () => cb('');
        else cb('n');
      });
      mockReadlineCreateInterface.mockReturnValue({ question: questionMock, close: vi.fn(), on: vi.fn() });
    });

    for (const flag of ['--launched-by-server', '--ask-persist']) {
      it(`with ${flag}: prints [FAIL] <error>, then waits for Enter before exiting 1`, async () => {
        const run = runSecret(['--set', 'my_secret', flag]);
        const settled = run.then(() => 'resolved', (e) => e);
        for (let i = 0; i < 100 && !pressEnter; i++) await new Promise((r) => setTimeout(r, 5));

        expect(pressEnter).toBeTypeOf('function');
        const msg = errSpy.mock.calls.flat().join('\n');
        expect(msg).toContain(`[FAIL] ${REFUSAL}`);
        expect(msg).not.toContain('delivered');
        await new Promise((r) => setTimeout(r, 20));
        expect(exitSpy).not.toHaveBeenCalled(); // still waiting for Enter

        pressEnter!();
        const outcome = await settled;
        expect(outcome).toBeInstanceOf(ExitError);
        expect(exitSpy).toHaveBeenCalledWith(1);
      });
    }

    for (const flag of ['--launched-by-server']) {
      it(`with ${flag} and stdin not a TTY: no pause, exits 1`, async () => {
        // -y reads the value from stdin, which is piped (not a TTY).
        const stdinMock = new EventEmitter() as any;
        stdinMock.setEncoding = vi.fn();
        stdinMock.resume = vi.fn();
        stdinMock.pause = vi.fn();
        stdinMock.isTTY = false;
        vi.stubGlobal('process', { ...process, stdin: stdinMock });
        try {
          const run = runSecret(['--set', 'my_secret', '-y', flag]);
          const settled = run.then(() => 'resolved', (e) => e);
          process.nextTick(() => { stdinMock.emit('data', 'piped-value'); stdinMock.emit('end'); });
          expect(await settled).toBeInstanceOf(ExitError);
        } finally {
          vi.unstubAllGlobals();
        }
        expect(exitSpy).toHaveBeenCalledWith(1);
        expect(questionMock.mock.calls.some((c) => String(c[0]).includes('Press Enter to close'))).toBe(false);
        expect(errSpy.mock.calls.flat().join(' ')).toContain(`[FAIL] ${REFUSAL}`);
      });
    }

    it('a manual secret --set answered ok:false exits 1 without the pause', async () => {
      await expect(runSecret(['--set', 'my_secret'])).rejects.toThrow(ExitError);
      expect(exitSpy).toHaveBeenCalledWith(1);
      expect(questionMock.mock.calls.some((c) => String(c[0]).includes('Press Enter to close'))).toBe(false);
      const msg = errSpy.mock.calls.flat().join('\n');
      expect(msg).toContain(`[FAIL] ${REFUSAL}`);
    });
  });

  it('a refused delivery with --persist is not stored locally either', async () => {
    mockNetConnect.mockImplementation((_path: string, connectCb?: () => void) => {
      const socket = makeSuccessSocket({ ok: false, reason: 'refused', error: 'refused by the waiting request' });
      if (connectCb) process.nextTick(connectCb);
      return socket;
    });
    await expect(runSecret(['--set', 'my_secret', '--persist'])).rejects.toThrow(ExitError);
    expect(exitSpy).toHaveBeenCalledWith(1);
    expect(mockCredentialSet).not.toHaveBeenCalled();
    const msg = errSpy.mock.calls.flat().join('\n');
    expect(msg).toContain('[FAIL] refused by the waiting request');
    expect(msg).not.toContain('delivered');
  });

  it('a live server with no waiting request still lets --persist store locally', async () => {
    mockNetConnect.mockImplementation((_path: string, connectCb?: () => void) => {
      const socket = makeSuccessSocket({ ok: false, reason: 'no_pending', error: 'No pending auth for my_secret' });
      if (connectCb) process.nextTick(connectCb);
      return socket;
    });
    await runSecret(['--set', 'my_secret', '--persist']);
    expect(exitSpy).not.toHaveBeenCalled();
    expect(mockCredentialSet).toHaveBeenCalledWith('my_secret', 'my-secret-value', { persist: true });
  });

  it('a live server with no waiting request and --persist:false prints the server error and exits 1', async () => {
    mockNetConnect.mockImplementation((_path: string, connectCb?: () => void) => {
      const socket = makeSuccessSocket({ ok: false, reason: 'no_pending', error: 'No pending auth for my_secret' });
      if (connectCb) process.nextTick(connectCb);
      return socket;
    });
    await expect(runSecret(['--set', 'my_secret', '--persist:false'])).rejects.toThrow(ExitError);
    expect(exitSpy).toHaveBeenCalledWith(1);
    expect(mockCredentialSet).not.toHaveBeenCalled();
    const msg = errSpy.mock.calls.flat().join('\n');
    expect(msg).toContain('[FAIL] No pending auth for my_secret');
    expect(msg).not.toContain('delivered');
  });

  it('regression: persists the real value (not empty string) when OOB delivery AND --persist both succeed', async () => {
    // Reproduces the bug where secretValue was wiped for the socket send
    // before the later credentialSet() call read it back, silently
    // persisting an empty string instead of the real collected value.
    mockNetConnect.mockImplementation((_path: string, connectCb?: () => void) => {
      const socket = makeSuccessSocket({ ok: true });
      if (connectCb) process.nextTick(connectCb);
      return socket;
    });
    await runSecret(['--set', 'my_secret', '--persist']);
    expect(exitSpy).not.toHaveBeenCalled();
    expect(mockCredentialSet).toHaveBeenCalledWith('my_secret', 'my-secret-value', { persist: true });
  });

  describe('runSecret --set with -y (stdin)', () => {
    let stdinMock: EventEmitter & { setEncoding: any; resume: any; pause: any };

    beforeEach(() => {
      stdinMock = new EventEmitter() as any;
      stdinMock.setEncoding = vi.fn();
      stdinMock.resume = vi.fn();
      stdinMock.pause = vi.fn();
      vi.stubGlobal('process', { ...process, stdin: stdinMock });
    });

    afterEach(() => {
      vi.unstubAllGlobals();
    });

    it('reads secret from stdin when -y is passed', async () => {
      mockNetConnect.mockImplementation(() => makeErrorSocket());
      
      const runPromise = runSecret(['--set', 'stdin_secret', '--persist', '-y']);
      
      process.nextTick(() => {
        stdinMock.emit('data', 'secret-from-stdin');
        stdinMock.emit('end');
      });

      await runPromise;

      expect(mockCredentialSet).toHaveBeenCalledWith('stdin_secret', 'secret-from-stdin', { persist: true });
      expect(mockCollectSecret).not.toHaveBeenCalled();
    });

    it('exits 1 when -y is passed but stdin is empty', async () => {
      // For this test, we expect process.exit to be called inside the 'end' event handler.
      // Since our mock process.exit throws ExitError, the emit('end') call itself will throw.
      
      const runPromise = runSecret(['--set', 'empty_secret', '-y']);
      
      stdinMock.emit('data', '   ');
      
      expect(() => {
        stdinMock.emit('end');
      }).toThrow(ExitError);

      expect(exitSpy).toHaveBeenCalledWith(1);
      const msg = errSpy.mock.calls.flat().join('\n');
      expect(msg).toContain('Empty value on stdin');
    });

    it('handles multiple data chunks from stdin', async () => {
      mockNetConnect.mockImplementation(() => makeErrorSocket());
      
      const runPromise = runSecret(['--set', 'chunk_secret', '--persist', '-y']);
      
      process.nextTick(() => {
        stdinMock.emit('data', 'part1-');
        stdinMock.emit('data', 'part2');
        stdinMock.emit('end');
      });

      await runPromise;

      expect(mockCredentialSet).toHaveBeenCalledWith('chunk_secret', 'part1-part2', { persist: true });
    });
  });
});

// ---------------------------------------------------------------------------
// --delete
// ---------------------------------------------------------------------------

describe('runSecret --delete', () => {
  it('exits 1 when no name and no --all', async () => {
    await expect(runSecret(['--delete'])).rejects.toThrow(ExitError);
    expect(exitSpy).toHaveBeenCalledWith(1);
    const msg = errSpy.mock.calls.flat().join('\n');
    expect(msg).toContain('Usage');
  });

  it('exits 1 when name is invalid', async () => {
    await expect(runSecret(['--delete', 'bad name'])).rejects.toThrow(ExitError);
    expect(exitSpy).toHaveBeenCalledWith(1);
  });

  it('exits 1 when credential not found', async () => {
    mockCredentialDelete.mockReturnValue(false);
    await expect(runSecret(['--delete', 'missing_cred'])).rejects.toThrow(ExitError);
    expect(exitSpy).toHaveBeenCalledWith(1);
    const msg = errSpy.mock.calls.flat().join('\n');
    expect(msg).toContain('not found');
  });

  it('prints success when credential is deleted', async () => {
    mockCredentialDelete.mockReturnValue(true);
    await runSecret(['--delete', 'my_token']);
    expect(exitSpy).not.toHaveBeenCalled();
    const msg = logSpy.mock.calls.flat().join('\n');
    expect(msg).toContain('deleted');
    expect(msg).toContain('my_token');
  });

  it('--delete --all: cancels when answer is not "yes"', async () => {
    mockReadlineCreateInterface.mockReturnValue({
      question: vi.fn((_prompt: string, cb: (ans: string) => void) => cb('no')),
      close: vi.fn(),
    });
    await runSecret(['--delete', '--all']);
    expect(mockCredentialDelete).not.toHaveBeenCalled();
    const output = logSpy.mock.calls.flat().join('\n');
    expect(output).toContain('Cancelled');
  });

  it('--delete --all: deletes all after "yes" confirmation', async () => {
    mockReadlineCreateInterface.mockReturnValue({
      question: vi.fn((_prompt: string, cb: (ans: string) => void) => cb('yes')),
      close: vi.fn(),
    });
    mockCredentialList.mockReturnValue([
      { name: 'tok1', scope: 'session', network_policy: 'allow', created_at: '', allowedMembers: '*' },
      { name: 'tok2', scope: 'persistent', network_policy: 'deny', created_at: '', allowedMembers: '*' },
    ]);
    await runSecret(['--delete', '--all']);
    expect(mockCredentialDelete).toHaveBeenCalledWith('tok1');
    expect(mockCredentialDelete).toHaveBeenCalledWith('tok2');
    const output = logSpy.mock.calls.flat().join('\n');
    expect(output).toContain('Deleted 2');
  });
});

// ---------------------------------------------------------------------------
// --update
// ---------------------------------------------------------------------------

describe('runSecret --update', () => {
  it('exits 1 when name is missing', async () => {
    await expect(runSecret(['--update'])).rejects.toThrow(ExitError);
    expect(exitSpy).toHaveBeenCalledWith(1);
  });

  it('exits 1 when no update flags are provided (zero-flag no-op)', async () => {
    await expect(runSecret(['--update', 'my_token'])).rejects.toThrow(ExitError);
    expect(exitSpy).toHaveBeenCalledWith(1);
    const msg = errSpy.mock.calls.flat().join('\n');
    expect(msg).toContain('No fields to update');
    // Must not call credentialUpdate with empty patch
    expect(mockCredentialUpdate).not.toHaveBeenCalled();
  });

  it('exits 1 when credential not found', async () => {
    mockCredentialUpdate.mockReturnValue(null);
    await expect(runSecret(['--update', 'missing_cred', '--allow'])).rejects.toThrow(ExitError);
    expect(exitSpy).toHaveBeenCalledWith(1);
    const msg = errSpy.mock.calls.flat().join('\n');
    expect(msg).toContain('not found');
  });

  it('updates with --allow flag', async () => {
    await runSecret(['--update', 'my_token', '--allow']);
    expect(mockCredentialUpdate).toHaveBeenCalledWith('my_token', expect.objectContaining({ network_policy: 'allow' }));
    expect(exitSpy).not.toHaveBeenCalled();
  });

  it('updates with --deny flag', async () => {
    await runSecret(['--update', 'my_token', '--deny']);
    expect(mockCredentialUpdate).toHaveBeenCalledWith('my_token', expect.objectContaining({ network_policy: 'deny' }));
  });

  it('updates with --members flag', async () => {
    await runSecret(['--update', 'my_token', '--members', 'alice,bob']);
    expect(mockCredentialUpdate).toHaveBeenCalledWith('my_token', expect.objectContaining({ members: 'alice,bob' }));
  });

  it('updates with --ttl flag', async () => {
    await runSecret(['--update', 'my_token', '--ttl', '3600']);
    const call = mockCredentialUpdate.mock.calls[0];
    expect(call[0]).toBe('my_token');
    expect(typeof call[1].expiresAt).toBe('number');
    expect(call[1].expiresAt).toBeGreaterThan(Date.now() + 3000 * 1000);
  });

  it('exits 1 when --ttl value is not a positive number', async () => {
    await expect(runSecret(['--update', 'my_token', '--ttl', 'abc'])).rejects.toThrow(ExitError);
    expect(exitSpy).toHaveBeenCalledWith(1);
    const msg = errSpy.mock.calls.flat().join('\n');
    expect(msg).toContain('Invalid TTL');
  });

  it.each(['0abc', '1.5', '10s', '-1', ''])('rejects --ttl %j with exit 1 and no update', async (bad) => {
    await expect(runSecret(['--update', 'my_token', '--ttl', bad])).rejects.toThrow(ExitError);
    expect(exitSpy).toHaveBeenCalledWith(1);
    expect(errSpy.mock.calls.flat().join(' ')).toContain('Invalid TTL');
    expect(mockCredentialUpdate).not.toHaveBeenCalled();
  });

  it('--ttl 0 clears the expiry', async () => {
    await runSecret(['--update', 'my_token', '--ttl', '0']);
    expect(mockCredentialUpdate).toHaveBeenCalledWith('my_token', expect.objectContaining({ expiresAt: null }));
  });

  it('--ttl 60 sets the expiry', async () => {
    await runSecret(['--update', 'my_token', '--ttl', '60']);
    const patch = mockCredentialUpdate.mock.calls[0][1];
    expect(patch.expiresAt).toBeGreaterThan(Date.now() + 50 * 1000);
  });
});

// ---------------------------------------------------------------------------
// Non-TTY guard (test E)
// ---------------------------------------------------------------------------

describe('runSecret --set without a terminal and without -y', () => {
  it('exits 1 mentioning -y and never prompts or stores', async () => {
    setStdinTTY(false);
    await expect(runSecret(['--set', 'tok', '--persist'])).rejects.toThrow(ExitError);
    expect(exitSpy).toHaveBeenCalledWith(1);
    const out = errSpy.mock.calls.map((c) => String(c[0])).join('\n');
    expect(out).toContain('-y');
    expect(mockCollectSecret).not.toHaveBeenCalled();
    expect(mockCredentialSet).not.toHaveBeenCalled();
    expect(mockNetConnect).not.toHaveBeenCalled();
  });
});
