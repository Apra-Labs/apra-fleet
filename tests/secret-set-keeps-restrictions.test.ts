/**
 * secret --set --persist on an existing persistent secret keeps its
 * network policy, allowed members and (future) expiry. Uses the real
 * credential store in an isolated data dir.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import os from 'node:os';
import fs from 'node:fs';
import path from 'node:path';
import { EventEmitter } from 'node:events';

const { mockNetConnect } = vi.hoisted(() => ({ mockNetConnect: vi.fn() }));

vi.mock('node:net', () => ({ default: { connect: mockNetConnect } }));
vi.mock('../src/services/auth-socket.js', () => ({
  getSocketPath: vi.fn().mockReturnValue('/tmp/apra-fleet-test-keep.sock'),
}));
vi.mock('../src/utils/collect-secret.js', () => ({
  collectSecret: vi.fn(),
  NON_TTY_SET_MESSAGE: 'x secret --set needs a terminal. add -y',
}));

import { runSecret } from '../src/cli/secret.js';
import { credentialSet, credentialList, credentialResolve } from '../src/services/credential-store.js';

const NAME = 'keep_tok';

function errorSocket(): any {
  const e = new EventEmitter() as any;
  e.write = vi.fn();
  e.end = vi.fn();
  process.nextTick(() => e.emit('error', new Error('ENOENT')));
  return e;
}
function okSocket(): any {
  const e = new EventEmitter() as any;
  e.end = vi.fn();
  e.write = vi.fn(() => process.nextTick(() => e.emit('data', Buffer.from(JSON.stringify({ ok: true }) + '\n'))));
  process.nextTick(() => { /* connect callback fired below */ });
  return e;
}

class ExitError extends Error { constructor(public code: number) { super(`exit ${code}`); } }

describe('secret --set --persist re-set keeps restrictions', () => {
  let dir: string;
  const origDir = process.env.APRA_FLEET_DATA_DIR;
  let errSpy: ReturnType<typeof vi.spyOn>;
  let stdinOn: ReturnType<typeof vi.spyOn>;

  function feedStdin(value: string) {
    stdinOn.mockImplementation(((ev: string, cb: any) => {
      if (ev === 'data') process.nextTick(() => cb(value));
      if (ev === 'end') setTimeout(() => cb(), 5);
      return process.stdin;
    }) as any);
  }
  const stderr = () => errSpy.mock.calls.map((c) => String(c[0])).join('\n');
  const rec = () => credentialList().find((c) => c.name === NAME && c.scope === 'persistent');

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fleet-test-secret-keep-'));
    process.env.APRA_FLEET_DATA_DIR = dir;
    vi.spyOn(process, 'exit').mockImplementation((c?: any) => { throw new ExitError(c ?? 0); });
    errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    stdinOn = vi.spyOn(process.stdin, 'on');
    vi.spyOn(process.stdin, 'resume').mockImplementation(() => process.stdin);
    vi.spyOn(process.stdin, 'setEncoding').mockImplementation(() => process.stdin);
    mockNetConnect.mockReset();
    mockNetConnect.mockImplementation(() => errorSocket());
  });

  afterEach(() => {
    vi.restoreAllMocks();
    if (origDir) process.env.APRA_FLEET_DATA_DIR = origDir; else delete process.env.APRA_FLEET_DATA_DIR;
    fs.rmSync(dir, { recursive: true, force: true });
  });

  function seed(expiresInSec: number) {
    credentialSet(NAME, 'old-value', true, 'deny', ['spark'], expiresInSec);
    return rec()!.expiresAt!;
  }

  it('A+B: no-server branch keeps deny/spark/expiry and says so', async () => {
    const exp = seed(3600);
    feedStdin('new-value');
    await runSecret(['--set', NAME, '--persist', '-y']);
    const r = rec()!;
    expect(r.network_policy).toBe('deny');
    expect(r.allowedMembers).toEqual(['spark']);
    expect(r.expiresAt).toBe(exp);
    expect(credentialResolve(NAME, 'spark')).toMatchObject({ plaintext: 'new-value' });
    const out = stderr();
    expect(out).toContain('Kept existing restrictions');
    expect(out).toContain('--ttl 0');
    expect(out).toContain('policy=deny');
    expect(out).toContain('members=spark');
    expect(out).not.toContain('Network policy: allow');
  });

  it('A+B: OOB-delivered + persist branch keeps restrictions', async () => {
    const exp = seed(3600);
    feedStdin('new-value-2');
    mockNetConnect.mockImplementation((_p: string, cb: () => void) => {
      const s = okSocket();
      process.nextTick(cb);
      return s;
    });
    await runSecret(['--set', NAME, '--persist', '-y']);
    const r = rec()!;
    expect(r.network_policy).toBe('deny');
    expect(r.allowedMembers).toEqual(['spark']);
    expect(r.expiresAt).toBe(exp);
    expect(credentialResolve(NAME, 'spark')).toMatchObject({ plaintext: 'new-value-2' });
    expect(stderr()).not.toContain('Network policy: allow');
  });

  it('C: expired existing record is re-set with no expiry and a warning', async () => {
    credentialSet(NAME, 'old-value', true, 'deny', ['spark'], -60);
    feedStdin('fresh');
    await runSecret(['--set', NAME, '--persist', '-y']);
    const r = rec()!;
    expect(r.expiresAt).toBeUndefined();
    expect(r.network_policy).toBe('deny');
    const out = stderr();
    expect(out).toMatch(/expiry/i);
    expect(out).toContain('secret --update');
  });

  it('D: brand-new secret is stored as allow, *, no expiry with the hint', async () => {
    feedStdin('brand-new');
    await runSecret(['--set', NAME, '--persist', '-y']);
    const r = rec()!;
    expect(r.network_policy).toBe('allow');
    expect(r.allowedMembers).toBe('*');
    expect(r.expiresAt).toBeUndefined();
    const out = stderr();
    expect(out).toContain('Network policy: allow');
    expect(out).toContain('Stored as a new secret');
    expect(out).not.toContain('Kept existing restrictions');
  });

  it('expired record: resolve twice stays expired and the record keeps deny and members', () => {
    credentialSet(NAME, 'old-value', true, 'deny', ['a', 'b'], -60);
    expect('expired' in credentialResolve(NAME)!).toBe(true);
    expect('expired' in credentialResolve(NAME)!).toBe(true);
    const r = rec()!;
    expect(r.network_policy).toBe('deny');
    expect(r.allowedMembers).toEqual(['a', 'b']);
  });

  it('expired record: CLI re-set keeps deny and members, drops expiry, warns, no new-secret message', async () => {
    credentialSet(NAME, 'old-value', true, 'deny', ['a', 'b'], -60);
    credentialResolve(NAME);
    feedStdin('fresh');
    await runSecret(['--set', NAME, '--persist', '-y']);
    const r = rec()!;
    expect(r.network_policy).toBe('deny');
    expect(r.allowedMembers).toEqual(['a', 'b']);
    expect(r.expiresAt).toBeUndefined();
    const out = stderr();
    expect(out).toMatch(/expiry/i);
    expect(out).not.toContain('Stored as a new secret');
  });

  it('--update --ttl 0 clears expiresAt', async () => {
    seed(3600);
    await runSecret(['--update', NAME, '--ttl', '0']);
    expect(rec()!.expiresAt).toBeUndefined();
  });

  it('--update --confirm is refused (the confirm policy was removed) and changes nothing', async () => {
    seed(3600);
    await expect(runSecret(['--update', NAME, '--confirm'])).rejects.toMatchObject({ code: 1 });
    expect(rec()!.network_policy).toBe('deny');
    expect(stderr()).toContain('--confirm is not an option');
  });

  it('--update --allow --deny exits non-zero and changes nothing', async () => {
    const exp = seed(3600);
    await expect(runSecret(['--update', NAME, '--allow', '--deny'])).rejects.toMatchObject({ code: 1 });
    const r = rec()!;
    expect(r.network_policy).toBe('deny');
    expect(r.expiresAt).toBe(exp);
    expect(stderr()).toContain('--allow');
  });

  it('--set without --persist over an expired persistent record still delivers (the OOB terminal of a persist=true request)', async () => {
    const exp = seed(-60);
    feedStdin('new-value');
    mockNetConnect.mockImplementation((_p: string, cb: () => void) => {
      const s = okSocket();
      process.nextTick(cb);
      return s;
    });
    await runSecret(['--set', NAME, '-y']);
    expect(mockNetConnect).toHaveBeenCalled();
    expect(stderr()).toContain('Secret delivered');
    expect(rec()!.expiresAt).toBe(exp);
  });
});
