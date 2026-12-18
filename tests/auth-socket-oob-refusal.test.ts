/**
 * OOB delivery refused by the waiting request: a pending request may carry a
 * validator; a refused submit is acked ok:false, keeps the request open, kills
 * nothing and stores nothing, and a later accepted submit resolves the waiter.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import net from 'node:net';
import { EventEmitter } from 'node:events';

// Observe terminal launch/kill without opening a real window: the real
// launchAuthTerminal runs, but spawn returns a fake child with a known pid,
// and the kill paths (taskkill via execFileSync on Windows, process.kill on
// POSIX) are spies.
const FAKE_PID = 424242;
const { mockSpawn, mockExecFileSync, mockExecSync } = vi.hoisted(() => ({
  mockSpawn: vi.fn(),
  mockExecFileSync: vi.fn(),
  mockExecSync: vi.fn(),
}));
vi.mock('node:child_process', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:child_process')>();
  return { ...actual, spawn: mockSpawn, execFileSync: mockExecFileSync, execSync: mockExecSync };
});

import {
  getSocketPath,
  ensureAuthSocket,
  createPendingAuth,
  getPendingPassword,
  hasPendingAuth,
  waitForPassword,
  cleanupAuthSocket,
  collectOobApiKey,
  submitPassword,
} from '../src/services/auth-socket.js';
import {
  credentialSet,
  credentialDelete,
  findCredentialInTier,
  sessionSetBlockedByExpiredPersistent,
} from '../src/services/credential-store.js';
import { decryptPassword } from '../src/utils/crypto.js';

const NAME = 'OobRefusalCred';
const PAST = () => new Date(Date.now() - 3600_000).toISOString();
const validator = (persist: boolean) => sessionSetBlockedByExpiredPersistent(NAME, persist);

function sendOverSocket(payload: Record<string, unknown>): Promise<any> {
  return new Promise((resolve, reject) => {
    const client = net.connect(getSocketPath(), () => {
      client.write(JSON.stringify(payload) + '\n');
    });
    let buffer = '';
    client.on('data', (chunk) => {
      buffer += chunk.toString();
      const nl = buffer.indexOf('\n');
      if (nl === -1) return;
      const data = JSON.parse(buffer.slice(0, nl));
      client.end();
      client.destroy();
      resolve(data);
    });
    client.on('error', (err) => { client.destroy(); reject(err); });
  });
}

/** True when the spawned terminal pid was killed by either platform path. */
function fakePidKilled(killSpy: ReturnType<typeof vi.spyOn>): boolean {
  const viaTaskkill = mockExecFileSync.mock.calls.some((c) => Array.isArray(c[1]) && c[1].includes(String(FAKE_PID)));
  const viaSignal = killSpy.mock.calls.some((c) => c[0] === FAKE_PID);
  return viaTaskkill || viaSignal;
}

describe('OOB submit refused by the pending request validator', () => {
  const savedEnv = { SESSIONNAME: process.env.SESSIONNAME, DISPLAY: process.env.DISPLAY, SSH_TTY: process.env.SSH_TTY };
  let killSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    vi.clearAllMocks();
    credentialDelete(NAME);
    // An expired persistent record: a session-tier value would be hidden by it.
    credentialSet(NAME, 'old-value', true, 'deny', '*', undefined, PAST());
    // Let launchAuthTerminal take its "terminal launched" path on every OS.
    process.env.SESSIONNAME = 'Console';
    process.env.DISPLAY = ':0';
    delete process.env.SSH_TTY;
    mockExecSync.mockReturnValue(Buffer.from('')); // `which <terminal>` succeeds
    mockSpawn.mockImplementation(() => {
      const child = new EventEmitter() as EventEmitter & { pid: number; exitCode: number | null; signalCode: string | null; unref: () => void };
      child.pid = FAKE_PID;
      // Still running, as a real ChildProcess reports it: only a running launcher is killed.
      child.exitCode = null;
      child.signalCode = null;
      child.unref = () => {};
      return child; // never emits 'close': the window stays open
    });
    killSpy = vi.spyOn(process, 'kill').mockImplementation(() => true);
  });

  afterEach(async () => {
    killSpy.mockRestore();
    for (const [k, v] of Object.entries(savedEnv)) {
      if (v === undefined) delete process.env[k]; else process.env[k] = v;
    }
    credentialDelete(NAME);
    await cleanupAuthSocket();
  });

  it('submitPassword: session-tier submit is refused, nothing is stored, the waiter stays pending', async () => {
    createPendingAuth(NAME, { validator });
    let settled = false;
    const waiting = waitForPassword(NAME, 5000).finally(() => { settled = true; });

    const res = submitPassword(NAME, 'new-value', false);

    expect(res.ok).toBe(false);
    expect(res.reason).toBe('refused');
    expect(res.error).toContain('was NOT stored');
    expect(res.error).toContain('expired');
    expect(hasPendingAuth(NAME)).toBe(true);
    expect(getPendingPassword(NAME)).toBeNull(); // no encrypted value kept on the entry
    await new Promise((r) => setTimeout(r, 20));
    expect(settled).toBe(false);
    expect(findCredentialInTier(NAME, false)).toBeUndefined();

    // A later persist=true submit for the same request is accepted.
    const ok = submitPassword(NAME, 'new-value', true);
    expect(ok).toEqual({ ok: true, stored: false });
    expect(decryptPassword(await waiting)).toBe('new-value');
  });

  it('falls back to the pending entry persist flag when the submit carries none', () => {
    createPendingAuth(NAME, { validator });
    const res = submitPassword(NAME, 'new-value');
    expect(res.ok).toBe(false);
    expect(res.reason).toBe('refused');
    expect(hasPendingAuth(NAME)).toBe(true);
  });

  it('a throwing validator refuses instead of accepting', () => {
    createPendingAuth(NAME, { validator: () => { throw new Error('boom'); } });
    const res = submitPassword(NAME, 'v', true);
    expect(res).toEqual({ ok: false, error: 'boom', reason: 'refused' });
    expect(hasPendingAuth(NAME)).toBe(true);
  });

  // macOS launches through osascript and records no terminal pid to kill.
  it.skipIf(process.platform === 'darwin')('via the socket and a launched terminal: refused submit is acked ok:false and the terminal is not killed; persist=true then resolves', async () => {
    const collecting = collectOobApiKey(NAME, 'register_member', { validator, waitTimeoutMs: 10_000 });
    // Wait for the request to be registered and the (fake) terminal launched.
    for (let i = 0; i < 200 && mockSpawn.mock.calls.length === 0; i++) await new Promise((r) => setTimeout(r, 10));
    expect(mockSpawn).toHaveBeenCalled();
    expect(hasPendingAuth(NAME)).toBe(true);

    const refused = await sendOverSocket({ type: 'auth', member_name: NAME, password: 'new-value', persist: false });

    expect(refused.type).toBe('ack');
    expect(refused.ok).toBe(false);
    expect(refused.reason).toBe('refused');
    expect(refused.error).toContain('was NOT stored');
    expect(hasPendingAuth(NAME)).toBe(true);
    expect(getPendingPassword(NAME)).toBeNull();
    expect(fakePidKilled(killSpy)).toBe(false);
    expect(findCredentialInTier(NAME, false)).toBeUndefined();

    const accepted = await sendOverSocket({ type: 'auth', member_name: NAME, password: 'new-value', persist: true });
    expect(accepted.ok).toBe(true);
    const result = await collecting;
    expect(result.persist).toBe(true);
    expect(decryptPassword(result.password!)).toBe('new-value');
    // Positive control: an accepted delivery does kill the spawned terminal,
    // so the not-killed assertion above can fail.
    expect(fakePidKilled(killSpy)).toBe(true);
  });

  it('the ack tells the CLI whether the waiting request stores the value, and whether in the delivered tier', () => {
    createPendingAuth(NAME, { storesSecret: true, tierFromDelivery: true });
    expect(submitPassword(NAME, 'v', false)).toEqual({ ok: true, stored: true, tierFromDelivery: true });
    createPendingAuth(NAME, { storesSecret: true });
    expect(submitPassword(NAME, 'v', false)).toEqual({ ok: true, stored: true });
    createPendingAuth(NAME);
    expect(submitPassword(NAME, 'v', false)).toEqual({ ok: true, stored: false });
  });

  it('a pending request without a validator accepts a session-tier submit as before', async () => {
    createPendingAuth(NAME);
    const waiting = waitForPassword(NAME, 5000);
    const res = submitPassword(NAME, 'new-value', false);
    expect(res).toEqual({ ok: true, stored: false });
    expect(decryptPassword(await waiting)).toBe('new-value');
  });

  // The CLI prints a refusal and exits 1, so the terminal ends with a non-zero
  // exit and no delivery. The tool must get the refusal, not 'cancelled'.
  it('a terminal that exits non-zero after a refused submit returns the refusal text, not the cancelled message', async () => {
    let ack: ReturnType<typeof submitPassword> | undefined;
    const launchFn = (name: string, _extra: string[] | undefined, onExit: (code: number | null) => void) => {
      setTimeout(() => {
        ack = submitPassword(name, 'new-value', false); // refused: expired persistent record
        onExit(1);
      }, 10);
      return 'launched';
    };

    const result = await collectOobApiKey(NAME, 'register_member', { validator, launchFn, waitTimeoutMs: 10_000 });

    expect(ack?.ok).toBe(false);
    expect(ack?.reason).toBe('refused');
    expect(result.password).toBeUndefined();
    expect(result.refused).toBe(true);
    expect(result.fallback).toContain('was NOT stored');
    expect(result.fallback).toContain(ack!.error!);
    expect(result.fallback).not.toContain('Password entry cancelled');
    expect(hasPendingAuth(NAME)).toBe(false);
    expect(findCredentialInTier(NAME, false)).toBeUndefined();
  });

  it('a refusal followed by a wait timeout (terminal left at its pause) reports the refusal, not timed out', async () => {
    const launchFn = (name: string) => {
      setTimeout(() => { submitPassword(name, 'new-value', false); }, 10); // refused; window stays open
      return 'launched';
    };

    const result = await collectOobApiKey(NAME, 'register_member', { validator, launchFn, waitTimeoutMs: 200 });

    expect(result.refused).toBe(true);
    expect(result.fallback).toContain('was NOT stored');
    expect(result.fallback).not.toContain('timed out');
    expect(hasPendingAuth(NAME)).toBe(false);
  });

  it('a wait timeout with no refusal still reports timed out', async () => {
    const launchFn = () => 'launched';
    const result = await collectOobApiKey(NAME, 'register_member', { validator, launchFn, waitTimeoutMs: 100 });
    expect(result.refused).toBeUndefined();
    expect(result.fallback).toContain('timed out');
  });

  it('a terminal that exits non-zero with no refusal still returns the generic cancelled message', async () => {
    const launchFn = (_name: string, _extra: string[] | undefined, onExit: (code: number | null) => void) => {
      setTimeout(() => onExit(1), 10);
      return 'launched';
    };

    const result = await collectOobApiKey(NAME, 'register_member', { validator, launchFn, waitTimeoutMs: 10_000 });

    expect(result.password).toBeUndefined();
    expect(result.refused).toBeUndefined();
    expect(result.fallback).toContain('Password entry cancelled');
    expect(result.fallback).not.toContain('was NOT stored');
    expect(hasPendingAuth(NAME)).toBe(false);
  });

  it('an unknown name is reported as no_pending (not refused)', () => {
    const res = submitPassword('NoSuchRequest', 'v', false);
    expect(res.ok).toBe(false);
    expect(res.reason).toBe('no_pending');
  });
});
