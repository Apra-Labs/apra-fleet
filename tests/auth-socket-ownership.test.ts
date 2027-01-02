/**
 * The secret socket belongs to the process that bound it (the HTTP server). A
 * process that never listened -- a stdio server shutting down, the CLI, a test --
 * must never delete it, or `apra-fleet secret --set NAME --persist:false` fails
 * with "No fleet server is listening" against a server that is still running.
 * POSIX only: a Windows named pipe leaves no file to delete.
 * Runs in a sandboxed data dir; the real ~/.apra-fleet is untouched.
 */
import { describe, it, expect, beforeEach, afterEach, afterAll, vi } from 'vitest';
import fs from 'node:fs';
import net from 'node:net';

const { sandbox } = vi.hoisted(() => {
  const fsH = require('node:fs') as typeof import('node:fs');
  const osH = require('node:os') as typeof import('node:os');
  const pathH = require('node:path') as typeof import('node:path');
  const dir = fsH.mkdtempSync(pathH.join(osH.tmpdir(), 'fleet-sockown-'));
  process.env.APRA_FLEET_DATA_DIR = dir;
  return { sandbox: dir };
});

import { ensureAuthSocket, cleanupAuthSocket, getSocketPath } from '../src/services/auth-socket.js';

const posix = process.platform !== 'win32';

/** A stand-in for the running HTTP server: another listener on the socket path. */
function listenElsewhere(p: string): Promise<net.Server> {
  return new Promise((resolve, reject) => {
    const s = net.createServer((c) => c.end());
    s.once('error', reject);
    s.listen(p, () => resolve(s));
  });
}

function answers(p: string): Promise<boolean> {
  return new Promise((resolve) => {
    const c = net.connect(p);
    c.once('connect', () => { c.destroy(); resolve(true); });
    c.once('error', () => resolve(false));
  });
}

describe.skipIf(!posix)('auth socket ownership', () => {
  let other: net.Server | null = null;

  beforeEach(async () => {
    await cleanupAuthSocket();
    try { fs.unlinkSync(getSocketPath()); } catch { /* none */ }
  });

  afterEach(async () => {
    await cleanupAuthSocket();
    if (other) await new Promise<void>((r) => other!.close(() => r()));
    other = null;
  });

  afterAll(() => {
    fs.rmSync(sandbox, { recursive: true, force: true });
  });

  it('cleanup in a process that never listened leaves the running server socket in place', async () => {
    const p = getSocketPath();
    other = await listenElsewhere(p);
    await cleanupAuthSocket();
    expect(fs.existsSync(p)).toBe(true);
    expect(await answers(p)).toBe(true);
  });

  it('a second process does not take over a socket a live server answers on', async () => {
    const p = getSocketPath();
    other = await listenElsewhere(p);
    const ino = fs.statSync(p).ino;
    await expect(ensureAuthSocket()).rejects.toThrow(/already listening/);
    expect(fs.statSync(p).ino).toBe(ino);
    expect(await answers(p)).toBe(true);
    await cleanupAuthSocket();
    expect(fs.existsSync(p)).toBe(true);
  });

  it('the process that bound the socket removes it on cleanup', async () => {
    const p = getSocketPath();
    await ensureAuthSocket();
    expect(await answers(p)).toBe(true);
    await cleanupAuthSocket();
    expect(fs.existsSync(p)).toBe(false);
  });

  it('a stale socket file nobody answers on is replaced', async () => {
    const p = getSocketPath();
    fs.writeFileSync(p, '');
    await ensureAuthSocket();
    expect(await answers(p)).toBe(true);
  });
});
