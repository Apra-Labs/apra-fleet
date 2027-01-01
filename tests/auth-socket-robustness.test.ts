/**
 * The local socket of `apra-fleet secret --set NAME --persist:false`: whatever a
 * client sends, and whenever it goes away, the server lives on and the client
 * gets one clear answer. An uncaught socket error would end the whole server; in
 * vitest it fails the run. Real sockets, in this file's own data folder.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { ensureAuthSocket, cleanupAuthSocket, getSocketPath } from '../src/services/auth-socket.js';
import { credentialDelete, credentialResolve, credentialSet } from '../src/services/credential-store.js';
import { fleetEvents } from '../src/services/event-bus.js';

interface Reply { ok: boolean; error?: string; reason?: string }

/** Send `data`, then read until the server closes the connection. */
function send(data: string | Buffer, opts: { half?: boolean } = {}): Promise<{ raw: string; reply: Reply | null }> {
  return new Promise((resolve, reject) => {
    let raw = '';
    const c = net.connect(getSocketPath(), () => { if (opts.half) c.end(data); else c.write(data); });
    c.on('data', (d) => { raw += d.toString(); });
    c.on('error', reject);
    c.on('close', () => resolve({ raw, reply: raw.trim() ? JSON.parse(raw) : null }));
    setTimeout(() => { c.destroy(); reject(new Error(`no close; got ${raw}`)); }, 8000).unref();
  });
}

const session = (name: string, value: string) => `${JSON.stringify({ type: 'session', name, value })}\n`;

async function stillServes(): Promise<void> {
  const { reply } = await send(session('sock_alive', 'alive-value'));
  expect(reply).toMatchObject({ ok: true });
  expect(credentialResolve('sock_alive')).toMatchObject({ plaintext: 'alive-value' });
  credentialDelete('sock_alive');
}

beforeEach(async () => { await ensureAuthSocket(); });
afterEach(async () => { await cleanupAuthSocket(); vi.restoreAllMocks(); });

describe('the socket survives every client', () => {
  it('a value over the limit gets one answer naming the limit, and is not stored', async () => {
    const { raw, reply } = await send(session('sock_big', 'x'.repeat(400 * 1024)));
    expect(reply).toMatchObject({ ok: false });
    expect(reply!.error).toMatch(/too large .*64 KB.*nothing was stored/);
    expect(raw.trim().split('\n')).toHaveLength(1);
    expect(credentialResolve('sock_big')).toBeNull();
    await stillServes();
  });

  it('clients that leave before, during and after the message do not end the server', async () => {
    for (const data of ['', '{"type":"ses', session('sock_gone', 'v'), 'x'.repeat(300 * 1024)]) {
      for (let i = 0; i < 5; i++) {
        await new Promise<void>((resolve) => {
          const c = net.connect(getSocketPath(), () => { if (data) c.write(data); c.destroy(); });
          c.on('error', () => undefined);
          c.on('close', () => resolve());
        });
      }
    }
    await new Promise((r) => setTimeout(r, 100));
    credentialDelete('sock_gone');
    await stillServes();
  });

  it.each([
    ['not JSON', 'hello\n', 'Invalid JSON'],
    ['null', 'null\n', 'Invalid message'],
    ['another type', '{"type":"other"}\n', 'Invalid message'],
    ['an empty value', session('sock_empty', ''), 'Invalid message'],
    ['a value that is no text', '{"type":"session","name":"sock_num","value":5}\n', 'Invalid message'],
    ['a bad name', session('a b', 'v'), 'Invalid secret name'],
  ])('%s gets one clear answer and the connection closes', async (_what, data, error) => {
    const { reply } = await send(data);
    expect(reply).toMatchObject({ ok: false });
    expect(reply!.error).toContain(error);
    await stillServes();
  });

  // A Windows named pipe has no half-closed state: its client is then gone altogether.
  it.skipIf(process.platform === 'win32')('a client that closes its side without a line end is answered too', async () => {
    const { reply } = await send('{"type":"session"', { half: true });
    expect(reply).toMatchObject({ ok: false, error: 'Invalid message' });
  });

  it('a value split inside a character arrives whole', async () => {
    const bytes = Buffer.from(session('sock_utf8', 'p\u00e4ss\u20acword'), 'utf8');
    const cut = bytes.indexOf(0xc3) + 1;
    await new Promise<void>((resolve) => {
      const c = net.connect(getSocketPath(), () => {
        c.write(bytes.subarray(0, cut));
        setTimeout(() => c.write(bytes.subarray(cut)), 50);
      });
      c.on('data', () => undefined);
      c.on('close', () => resolve());
    });
    expect(credentialResolve('sock_utf8')).toMatchObject({ plaintext: 'p\u00e4ss\u20acword' });
    credentialDelete('sock_utf8');
  });
});

describe('storing', () => {
  it('tells the listeners that a secret was stored, by name only', async () => {
    const seen: unknown[] = [];
    const on = (e: unknown) => seen.push(e);
    fleetEvents.on('credential:stored', on);
    try {
      await send(session('sock_event', 'event-value'));
    } finally { fleetEvents.off('credential:stored', on); }
    expect(seen).toEqual([{ name: 'sock_event' }]);
    credentialDelete('sock_event');
  });

  it('refuses a name that has a persistent record, which stays as it is', async () => {
    credentialSet('sock_kept', 'on-disk', true, 'deny');
    const { reply } = await send(session('sock_kept', 'in-memory'));
    expect(reply).toMatchObject({ ok: false });
    expect(credentialResolve('sock_kept')).toMatchObject({ plaintext: 'on-disk' });
    credentialDelete('sock_kept');
  });
});

describe('a command older than the server', () => {
  it('is told in one line that it must be updated, in the form it understands', async () => {
    const { reply } = await send(`${JSON.stringify({ type: 'auth', member_name: 'OLD_KEY', password: 'old-value', persist: false })}\n`);
    // It prints an error that starts like this, and on no_pending stores a persistent secret itself.
    expect(reply).toMatchObject({ ok: false, reason: 'no_pending' });
    expect(reply!.error).toMatch(/^No pending auth for OLD_KEY: .*older than the running fleet server; update it/);
    expect(reply!.error).not.toContain('\n');
    expect(reply!.error).not.toContain('old-value');
    expect(credentialResolve('OLD_KEY')).toBeNull();
  });
});

describe('one socket per server', () => {
  it('starting twice, also at the same time, opens one', async () => {
    await cleanupAuthSocket();
    await Promise.all([ensureAuthSocket(), ensureAuthSocket()]);
    await ensureAuthSocket();
    await stillServes();
  });

  it('a start that is cleaned up at once can be followed by a start that works', async () => {
    await cleanupAuthSocket();
    const first = ensureAuthSocket();
    await cleanupAuthSocket();
    await first;
    await ensureAuthSocket();
    await stillServes();
  });

  it('two data folders have two addresses, and one folder has one', async () => {
    const dirs = ['a', 'b'].map((d) => fs.mkdtempSync(path.join(os.tmpdir(), `sock-${d}-`)));
    const saved = process.env.APRA_FLEET_DATA_DIR;
    const addressOf = async (dir: string) => {
      process.env.APRA_FLEET_DATA_DIR = dir;
      vi.resetModules();
      return (await import('../src/services/auth-socket.js')).getSocketPath();
    };
    try {
      const [a, b, again] = [await addressOf(dirs[0]), await addressOf(dirs[1]), await addressOf(dirs[0])];
      expect(a).not.toBe(b);
      expect(again).toBe(a);
    } finally {
      process.env.APRA_FLEET_DATA_DIR = saved;
      vi.resetModules();
      for (const d of dirs) fs.rmSync(d, { recursive: true, force: true });
    }
  });
});
