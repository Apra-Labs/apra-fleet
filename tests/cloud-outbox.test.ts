/**
 * The cloud outbox (src/services/cloud-outbox.ts), the shared hand-off from
 * the supervisor to the fleet server: the switch on and off, the watch with
 * its debounce, the fallback look at a normal pass, the backlog kind's reader,
 * and the names both sides must agree on. Temp folders only.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import {
  CLOUD_OUTBOX_DIR,
  CLOUD_OUTBOX_SWITCH_FILE,
  BACKLOG_EXPORT_HEADER_TYPE,
  BACKLOG_EXPORT_SCHEMA,
  BACKLOG_EXPORT_REFRESH_ROUTE,
  cloudOutboxPaths,
  createOutboxWatcher,
  createSupervisedBacklog,
  outboxFiles,
  readBacklogExport,
  normalizeProjectFolder,
  sameFolder,
  turnOutboxOff,
  turnOutboxOn,
  STALE_EXPORT_MS,
} from '../src/services/cloud-outbox.js';
import { withOutbox } from '../src/services/cloud-secret-sync.js';
import type { CloudBeadsSync } from '../src/services/cloud-beads-sync.js';
import type { Agent } from '../src/types.js';
import * as seOutbox from '../packages/apra-fleet-se/src/supervisor/cloud-outbox.mjs';
import * as seExport from '../packages/apra-fleet-se/src/supervisor/backlog-export.mjs';
import { ROUTE_POLICY } from '../packages/apra-fleet-se/src/supervisor/auth.mjs';
import * as seMember from '../packages/apra-fleet-se/src/supervisor/backlog-member.mjs';

const ended = vi.hoisted(() => ({ value: null as null | 'left' | 'off' }));
vi.mock('../src/services/cloud-joined.js', async (orig) => ({ ...(await orig<typeof import('../src/services/cloud-joined.js')>()), cloudSyncEnded: () => ended.value }));
const { startCloudServices } = await import('../src/services/cloud-startup.js');

let dataDir: string;
const workFolder = '/work/backlog';
const agent = { id: 'local-1', friendlyName: 'backlog', agentType: 'local', workFolder } as unknown as Agent;

beforeEach(() => { dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cloud-outbox-')); ended.value = null; });
afterEach(() => { fs.rmSync(dataDir, { recursive: true, force: true }); });

const p = () => cloudOutboxPaths(dataDir);
function writeExport(name = seExport.backlogExportName(workFolder), over: Record<string, unknown> = {}, body = '{"id":"foo-1"}') {
  const file = path.join(p().kindDir('backlog'), name);
  fs.writeFileSync(file, `${JSON.stringify({ _type: BACKLOG_EXPORT_HEADER_TYPE, schema: BACKLOG_EXPORT_SCHEMA, workFolder, member: 'backlog', exportedAt: new Date().toISOString(), checkedAt: null, remoteTip: 'abc', bdVersion: '1.3.4', issuePrefix: 'foo', ...over })}\n${body}\n`);
  return file;
}

describe('the names both sides agree on', () => {
  it('the switch, folder, kind, header and route match the supervisor', () => {
    expect(seOutbox.CLOUD_OUTBOX_SWITCH_FILE).toBe(CLOUD_OUTBOX_SWITCH_FILE);
    expect(seOutbox.CLOUD_OUTBOX_DIR).toBe(CLOUD_OUTBOX_DIR);
    expect(seExport.BACKLOG_EXPORT_KIND).toBe('backlog');
    expect(seExport.BACKLOG_EXPORT_HEADER_TYPE).toBe(BACKLOG_EXPORT_HEADER_TYPE);
    expect(seExport.BACKLOG_EXPORT_SCHEMA).toBe(BACKLOG_EXPORT_SCHEMA);
    expect(ROUTE_POLICY.some((r: { method: string; path: string }) => r.method === 'POST' && r.path === BACKLOG_EXPORT_REFRESH_ROUTE)).toBe(true);
    expect(seOutbox.cloudOutboxPaths(dataDir).switchFile).toBe(p().switchFile);
  });
});

describe('the switch', () => {
  it('on: the switch and the owner-only folders; off: the switch, then all files', () => {
    turnOutboxOn(() => {}, dataDir);
    expect(fs.existsSync(p().switchFile)).toBe(true);
    expect(fs.statSync(p().kindDir('backlog')).isDirectory()).toBe(true);
    if (process.platform !== 'win32') expect(fs.statSync(p().dir).mode & 0o777).toBe(0o700);
    writeExport();
    turnOutboxOff(dataDir);
    expect(fs.existsSync(p().switchFile)).toBe(false);
    expect(fs.existsSync(p().dir)).toBe(false);
  });

  it('off where nothing was ever on creates nothing', () => {
    turnOutboxOff(dataDir);
    expect(fs.readdirSync(dataDir)).toEqual([]);
  });

  it('startup: device sync ended (left or off) clears the outbox; a device that never joined loads nothing', async () => {
    const importOutbox = vi.fn(async () => ({ turnOutboxOff: () => turnOutboxOff(dataDir) }));
    const deps = {
      importDevice: async () => ({ realHeartbeatDeps: () => ({}), startDeviceHeartbeat: () => ({ stop() {} }) }),
      importSync: async () => ({ startCloudSecretSyncIfEnabled: () => null }),
      usesCloud: () => false,
      importOutbox,
    } as any;
    (await startCloudServices(() => {}, deps)).stop();
    expect(importOutbox).not.toHaveBeenCalled();
    turnOutboxOn(() => {}, dataDir);
    ended.value = 'off';
    (await startCloudServices(() => {}, deps)).stop();
    expect(importOutbox).toHaveBeenCalledTimes(1);
    expect(fs.existsSync(p().switchFile)).toBe(false);
  });
});

describe('the watcher', () => {
  function timers() {
    const list: { fn: () => void; ms: number }[] = [];
    return {
      list,
      setTimeout: (fn: () => void, ms: number) => { const h = { fn, ms }; list.push(h); return h; },
      clearTimeout: (h: unknown) => { const i = list.indexOf(h as never); if (i >= 0) list.splice(i, 1); },
      fire: () => { for (const h of list.splice(0)) h.fn(); },
    };
  }

  it('a change seen by the watch triggers the handler once after the debounce; a burst is merged', async () => {
    turnOutboxOn(() => {}, dataDir);
    const t = timers();
    let fireWatch: () => void = () => {};
    const backlog = vi.fn(async () => {});
    const w = createOutboxWatcher({ dataDir, handlers: { backlog }, log: () => {}, debounceMs: 3000, ...t, watch: (_d, on) => { fireWatch = on; return () => {}; } });
    writeExport();
    fireWatch(); fireWatch(); fireWatch();
    expect(t.list).toHaveLength(1);
    expect(t.list[0].ms).toBe(3000);
    t.fire();
    await w.idle();
    expect(backlog).toHaveBeenCalledTimes(1);
    // The same file again: not handled twice.
    fireWatch();
    t.fire();
    await w.idle();
    expect(backlog).toHaveBeenCalledTimes(1);
    w.stop();
  });

  it('a watch that could not be opened is tried again at the next check, and logged once', async () => {
    turnOutboxOn(() => {}, dataDir);
    const t = timers();
    const logs: string[] = [];
    let opens = 0;
    let works = false;
    const w = createOutboxWatcher({ dataDir, handlers: { backlog: async () => {} }, log: (m) => logs.push(m), ...t, watch: () => { opens += 1; return works ? () => {} : null; } });
    await w.check();
    await w.check();
    expect(opens).toBe(3);
    expect(logs.filter((l) => l.includes('can not be watched'))).toHaveLength(1);
    works = true;
    await w.check();
    await w.check();
    // Open now: not opened again.
    expect(opens).toBe(4);
    w.stop();
  });

  it('the fallback look at a normal pass picks up a file the watch missed', async () => {
    turnOutboxOn(() => {}, dataDir);
    const backlog = vi.fn(async () => {});
    const w = createOutboxWatcher({ dataDir, handlers: { backlog }, log: () => {}, ...timers(), watch: () => () => {} });
    writeExport();
    await w.check();
    expect(backlog).toHaveBeenCalledTimes(1);
    w.stop();
  });

  it('without the switch: no watch is opened and nothing is handled', async () => {
    const backlog = vi.fn(async () => {});
    const watch = vi.fn(() => () => {});
    fs.mkdirSync(p().kindDir('backlog'), { recursive: true });
    writeExport();
    const w = createOutboxWatcher({ dataDir, handlers: { backlog }, log: () => {}, ...timers(), watch });
    await w.check();
    expect(watch).not.toHaveBeenCalled();
    expect(backlog).not.toHaveBeenCalled();
    w.stop();
  });

  it('temporary files are never handed over', () => {
    turnOutboxOn(() => {}, dataDir);
    fs.writeFileSync(path.join(p().kindDir('backlog'), '.x.jsonl.12.tmp'), 'partial');
    expect(outboxFiles('backlog', dataDir)).toEqual([]);
  });

  it('a watch event leads to an upload pass (the watcher drives the sync)', async () => {
    turnOutboxOn(() => {}, dataDir);
    const t = timers();
    let fireWatch: () => void = () => {};
    const sync = { hint: vi.fn(), detect: vi.fn(), exportFile: vi.fn(async () => {}), stop: vi.fn(), idle: async () => {} } as unknown as CloudBeadsSync;
    let watcher: ReturnType<typeof createOutboxWatcher> | null = null;
    const wrapped = withOutbox(sync, (handlers) => (watcher = createOutboxWatcher({ dataDir, handlers, log: () => {}, ...t, watch: (_d, on) => { fireWatch = on; return () => {}; } })));
    writeExport();
    fireWatch();
    t.fire();
    await wrapped.idle();
    expect(sync.exportFile).toHaveBeenCalledTimes(1);
    // The periodic detection also looks at the outbox (and runs the normal pass).
    const later = new Date(Date.now() + 5000);
    fs.utimesSync(writeExport('second.jsonl'), later, later);
    wrapped.detect();
    await watcher!.idle();
    expect(sync.detect).toHaveBeenCalledTimes(1);
    expect(sync.exportFile).toHaveBeenCalledTimes(2);
    wrapped.stop();
    expect(sync.stop).toHaveBeenCalledTimes(1);
  });
});

describe('leave and join again while the server runs', () => {
  it('the switch comes back at the next hint or pass of a joined device, and not while it is away', async () => {
    turnOutboxOn(() => {}, dataDir);
    let joined = true;
    const sync = { hint: vi.fn(), detect: vi.fn(), exportFile: vi.fn(async () => {}), stop: vi.fn(), idle: async () => {} } as unknown as CloudBeadsSync;
    const wrapped = withOutbox(sync, (handlers) => createOutboxWatcher({ dataDir, handlers, log: () => {}, setTimeout, clearTimeout, watch: () => () => {} }),
      () => { if (joined && !fs.existsSync(p().switchFile)) turnOutboxOn(() => {}, dataDir); });
    // Left: the switch and the outbox are removed; a pass meanwhile does not bring them back.
    joined = false;
    turnOutboxOff(dataDir);
    wrapped.detect();
    expect(fs.existsSync(p().switchFile)).toBe(false);
    // Joined again: the next hint turns the switch on.
    joined = true;
    wrapped.hint(7);
    expect(fs.existsSync(p().switchFile)).toBe(true);
    expect(sync.hint).toHaveBeenCalledWith(7);
    wrapped.stop();
  });
});

describe('the real watch', () => {
  const waitFor = async (ok: () => boolean, ms = 10_000) => {
    for (const end = Date.now() + ms; Date.now() < end; await new Promise((r) => setTimeout(r, 25))) if (ok()) return true;
    return ok();
  };

  it('a file written by temp name and rename is handed over; switching off while watched removes the folder without a crash; on again watches again', async () => {
    turnOutboxOn(() => {}, dataDir);
    const backlog = vi.fn(async () => {});
    const logs: string[] = [];
    const w = createOutboxWatcher({ dataDir, handlers: { backlog }, log: (m) => logs.push(m), debounceMs: 50, setTimeout, clearTimeout });
    const write = async (name: string) => {
      const out = await seOutbox.createCloudOutbox({ dataDir }).write('backlog', name, async (tmp: string) => { fs.writeFileSync(tmp, `${JSON.stringify({ _type: BACKLOG_EXPORT_HEADER_TYPE, schema: 1, workFolder })}\n`); return { ok: true }; });
      expect(out.ok).toBe(true);
    };
    await write('a.jsonl');
    expect(await waitFor(() => backlog.mock.calls.length === 1)).toBe(true);
    turnOutboxOff(dataDir);
    expect(fs.existsSync(p().dir)).toBe(false);
    await w.check();
    await new Promise((r) => setTimeout(r, 200));
    turnOutboxOn(() => {}, dataDir);
    await w.check();
    await write('b.jsonl');
    expect(await waitFor(() => backlog.mock.calls.length === 2)).toBe(true);
    w.stop();
    expect(logs.filter((l) => l.includes('can not be watched'))).toEqual([]);
  });
});

describe('the backlog kind', () => {
  const up = () => ({ state: 'up', file: 'x', pid: 1, port: 8787, updatedAt: 'x', ageMs: 1 }) as const;

  it('reads the export of the member\'s clone, after asking the supervisor for a round', async () => {
    turnOutboxOn(() => {}, dataDir);
    writeExport();
    const calls: string[] = [];
    const fetchFn = (async (url: string, init: RequestInit) => { calls.push(`${init.method} ${url}`); return new Response(JSON.stringify({ written: true, workFolder, checkedAt: new Date().toISOString() }), { status: 200 }); }) as unknown as typeof fetch;
    const read = createSupervisedBacklog({ dataDir, liveness: up, fetch: fetchFn, log: () => {} });
    const exp = await read(agent, { refresh: true });
    expect(calls).toEqual([`POST http://127.0.0.1:8787${BACKLOG_EXPORT_REFRESH_ROUTE}`]);
    expect(exp?.header.issuePrefix).toBe('foo');
    expect(exp?.text).toContain('"foo-1"');
    expect(await read(agent, { refresh: false })).not.toBeNull();
    expect(calls).toHaveLength(1);
  });

  it('an unchanged backlog: the time the supervisor confirmed it replaces the older time in the file', async () => {
    const T0 = Date.parse('2026-12-01T10:00:00.000Z');
    let clock = T0 + 5 * 60_000;
    turnOutboxOn(() => {}, dataDir);
    writeExport(undefined, { checkedAt: '2026-12-01T10:00:00.000Z' });
    let answer: Record<string, unknown> = { written: false, reason: 'unchanged', workFolder, checkedAt: '2026-12-01T10:04:00.000Z' };
    const fetchFn = (async () => new Response(JSON.stringify(answer), { status: 200 })) as unknown as typeof fetch;
    const read = createSupervisedBacklog({ dataDir, liveness: up, fetch: fetchFn, log: () => {}, now: () => clock });
    expect((await read(agent, { refresh: true }))?.header.checkedAt).toBe('2026-12-01T10:04:00.000Z');
    // Only a refresh asked now counts, and never an older time.
    expect((await read(agent, { refresh: false }))?.header.checkedAt).toBe('2026-12-01T10:00:00.000Z');
    answer = { written: false, reason: 'unchanged', workFolder, checkedAt: '2026-12-01T09:00:00.000Z' };
    expect((await read(agent, { refresh: true }))?.header.checkedAt).toBe('2026-12-01T10:00:00.000Z');
    answer = { written: false, reason: 'the beads view skipped its refresh', workFolder, checkedAt: '2026-12-01T10:04:30.000Z' };
    expect((await read(agent, { refresh: true }))?.header.checkedAt).toBe('2026-12-01T10:00:00.000Z');
    // Kept fresh by confirmations, the file serves well past the bound.
    clock = T0 + 60 * 60_000;
    answer = { written: false, reason: 'unchanged', workFolder, checkedAt: new Date(clock - 1000).toISOString() };
    expect((await read(agent, { refresh: true }))?.header.checkedAt).toBe(new Date(clock - 1000).toISOString());
  });

  it('the refresh request passes the supervisor\'s request guard (real HTTP, real fetch); a refused request is logged and read with bd', async () => {
    const http = await import('node:http');
    const { checkMutatingRequest } = await import('../packages/apra-fleet-workflow/src/viewer/request-guard.mjs');
    turnOutboxOn(() => {}, dataDir);
    writeExport();
    let refuseWith = 0;
    const server = http.createServer((req, res) => {
      const refused = checkMutatingRequest(req, { bindHost: '127.0.0.1' });
      const status = refused ? refused.status : refuseWith || 200;
      res.writeHead(status, { 'content-type': 'application/json' });
      res.end(JSON.stringify(status === 200 ? { written: true, workFolder, checkedAt: new Date().toISOString() } : { error: refused?.error ?? 'refused' }));
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
    const port = (server.address() as { port: number }).port;
    try {
      const logs: string[] = [];
      const live = () => ({ state: 'up', file: 'x', pid: 1, port, updatedAt: 'x', ageMs: 1 }) as const;
      const read = createSupervisedBacklog({ dataDir, liveness: live, fetch: (...a) => globalThis.fetch(...a), log: (m) => logs.push(m) });
      expect(await read(agent, { refresh: true })).not.toBeNull();
      expect(logs).toEqual([]);
      refuseWith = 503;
      expect(await read(agent, { refresh: true })).toBeNull();
      expect(logs.some((l) => l.includes('HTTP 503'))).toBe(true);
    } finally {
      await new Promise((r) => server.close(r));
    }
  });

  it('a stale export is not used: the backlog is read with bd, and why is logged once', async () => {
    const T0 = Date.parse('2026-12-01T10:00:00.000Z');
    let clock = T0;
    turnOutboxOn(() => {}, dataDir);
    writeExport(undefined, { checkedAt: new Date(T0).toISOString() });
    let answer: Record<string, unknown> | null = { written: false, reason: 'the beads view could not refresh', workFolder, status: { viewCheckedAt: new Date(T0).toISOString() } };
    let status = 200;
    const fetchFn = (async () => (answer === null ? Promise.reject(new Error('refused')) : new Response(JSON.stringify(answer), { status }))) as unknown as typeof fetch;
    const logs: string[] = [];
    const read = createSupervisedBacklog({ dataDir, liveness: up, fetch: fetchFn, log: (m) => logs.push(m), now: () => clock });
    // Not confirmed in this pass but recent: used.
    expect(await read(agent, { refresh: true })).not.toBeNull();
    // 1. Not confirmed for longer than the bound (the supervisor's view is stuck): bd.
    clock = T0 + STALE_EXPORT_MS + 1;
    expect(await read(agent, { refresh: true })).toBeNull();
    expect(await read(agent, { refresh: true })).toBeNull();
    expect(await read(agent, { refresh: false })).toBeNull();
    expect(logs.filter((l) => l.includes('too long ago'))).toHaveLength(1);
    // 2. The supervisor's view confirmed a much newer state than the file: bd.
    clock = T0 + 60_000;
    answer = { written: false, reason: 'the beads view skipped its refresh', workFolder, status: { viewCheckedAt: new Date(T0 + STALE_EXPORT_MS + 1).toISOString() } };
    expect(await read(agent, { refresh: true })).toBeNull();
    // 3. The supervisor now works in another clone: bd, the file is not used.
    answer = { written: false, reason: 'unchanged', workFolder: '/work/other', checkedAt: new Date(clock).toISOString() };
    expect(await read(agent, { refresh: true })).toBeNull();
    expect(logs.filter((l) => l.includes('another clone'))).toHaveLength(1);
    // 4. No answer at all, or an older supervisor (404): bd.
    answer = null;
    expect(await read(agent, { refresh: true })).toBeNull();
    answer = {};
    status = 404;
    expect(await read(agent, { refresh: true })).toBeNull();
    expect(logs.some((l) => l.includes('did not answer'))).toBe(true);
    expect(logs.some((l) => l.includes('older version'))).toBe(true);
  });

  it('no export (today\'s path): no switch, supervisor not up, a remote member, or another clone', async () => {
    const fetchFn = (async () => new Response('{}')) as unknown as typeof fetch;
    fs.mkdirSync(p().kindDir('backlog'), { recursive: true });
    writeExport();
    expect(await createSupervisedBacklog({ dataDir, liveness: up, fetch: fetchFn, log: () => {} })(agent, { refresh: false })).toBeNull();
    turnOutboxOn(() => {}, dataDir);
    expect(await createSupervisedBacklog({ dataDir, liveness: () => ({ state: 'stopped', file: 'x', stoppedAt: 'x' }), fetch: fetchFn, log: () => {} })(agent, { refresh: false })).toBeNull();
    const read = createSupervisedBacklog({ dataDir, liveness: up, fetch: fetchFn, log: () => {} });
    expect(await read({ ...agent, agentType: 'remote' } as Agent, { refresh: false })).toBeNull();
    expect(await read({ ...agent, workFolder: '/work/other' } as Agent, { refresh: false })).toBeNull();
    expect(await read(agent, { refresh: false })).not.toBeNull();
  });

  it('a busy supervisor (its real refresh answer): a recent export is used, and the true reason is logged', async () => {
    turnOutboxOn(() => {}, dataDir);
    const view = {
      rows: [{ id: 'foo-1', title: 'one' }], asOf: Date.now(), lastSkip: null as null | { reason: string; at: number }, lastError: null, refreshing: false,
      skipNext: false,
      snapshot() { return { rows: view.rows, asOf: view.asOf, lastSkip: view.lastSkip, lastError: view.lastError, refreshing: false }; },
      async refresh() { if (view.skipNext) view.lastSkip = { reason: 'lock busy', at: Date.now() + 1 }; else view.asOf = Date.now(); return view.snapshot(); },
    };
    const runners = {
      async runExport({ file, headerLine }: { file: string; headerLine: string }) { fs.writeFileSync(file, `${headerLine}\n{"id":"foo-1"}\n`); return { code: 0, stderr: '', timedOut: false }; },
      async readPrefix() { return 'foo'; }, async readVersion() { return '1.3.4'; }, async readTip() { return 'abc'; },
    };
    const be = seExport.createBacklogExport({ dataDir, repoRoot: workFolder, beadsView: view, runners, logger: { log() {}, warn() {} }, setTimeout: () => null, clearTimeout: () => {} });
    const routes: Record<string, (req: unknown, res: { code?: number; body?: unknown }) => Promise<void>> = {};
    seExport.registerBacklogExportRoutes({ route: (m: string, pth: string, h: never) => { routes[`${m} ${pth}`] = h; } }, be, { sendJson: (res: { code?: number; body?: unknown }, code: number, body: unknown) => { res.code = code; res.body = body; } });
    const fetchFn = (async () => { const res: { code?: number; body?: unknown } = {}; await routes[`POST ${BACKLOG_EXPORT_REFRESH_ROUTE}`]({}, res); return new Response(JSON.stringify(res.body), { status: res.code }); }) as unknown as typeof fetch;
    const logs: string[] = [];
    const read = createSupervisedBacklog({ dataDir, liveness: up, fetch: fetchFn, log: (m) => logs.push(m) });
    expect((await read(agent, { refresh: true }))?.text).toContain('"foo-1"');
    view.skipNext = true;
    expect((await read(agent, { refresh: true }))?.text).toContain('"foo-1"');
    expect(logs.some((l) => l.includes('another clone'))).toBe(false);
    expect(logs.some((l) => l.includes('made no backlog export now') && l.includes('skipped'))).toBe(true);
    await be.stop();
  });

  it('another clone\'s file: only its header is read', () => {
    turnOutboxOn(() => {}, dataDir);
    const f = writeExport('other.jsonl', { workFolder: '/work/other' }, 'x'.repeat(200_000));
    const reads = vi.spyOn(fs, 'readSync');
    try {
      expect(readBacklogExport(f, undefined, workFolder)).toBeNull();
      expect(reads).toHaveBeenCalledTimes(1);
      expect(readBacklogExport(f, undefined, '/work/other')?.text).toContain('xxx');
    } finally {
      reads.mockRestore();
    }
  });

  it('folders match as the supervisor matches them (.beads, .., trailing slash, /c/ and case on Windows)', () => {
    const forms: Record<string, string[]> = {
      win32: ['C:\\Work\\Repo', 'c:/work/repo/', '/c/Work/Repo/.beads', 'C:\\Work\\x\\..\\Repo\\', 'C:\\Work\\Other'],
      linux: ['/work/repo', '/work/repo/', '/work/repo/.beads', '/work/x/../repo', '/Work/Repo'],
    };
    for (const [platform, list] of Object.entries(forms)) {
      for (const a of list) {
        expect(normalizeProjectFolder(a, platform as NodeJS.Platform)).toBe(seMember.normalizeProjectFolder(a, platform));
        for (const b of list) expect([a, b, sameFolder(a, b, platform as NodeJS.Platform)]).toEqual([a, b, seMember.sameProjectFolder(a, b, platform)]);
      }
      expect(sameFolder(list[0], list[2], platform as NodeJS.Platform)).toBe(true);
      expect(sameFolder(list[0], list[4], platform as NodeJS.Platform)).toBe(false);
    }
  });

  it('a file over the size limit keeps its header but no text; a bad header is no export', () => {
    turnOutboxOn(() => {}, dataDir);
    const f = writeExport(undefined, {}, 'x'.repeat(5000));
    expect(readBacklogExport(f, 1000)).toMatchObject({ text: null, header: { workFolder } });
    fs.writeFileSync(f, '{"id":"foo-1"}\n');
    expect(readBacklogExport(f)).toBeNull();
  });
});
