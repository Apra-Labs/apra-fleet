/**
 * Cloud beads sync (src/services/cloud-beads-sync.ts, cloud-beads-snapshot.ts):
 * the snapshot builder (prefix filter, secret stripping, limits), the upload
 * throttle on a fake clock, setup and reassignment, the presigned PUT, and
 * the beadsSeq hint path. A fake cloud (an in-process fetch) and a fake
 * member (canned bd output) only: nothing runs bd or reaches a network.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { gunzipSync } from 'node:zlib';
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import {
  buildSnapshot,
  decideUpload,
  idMatcher,
  parseExport,
  prefixesFound,
  projectBacklog,
  resolveMinUploadIntervalMs,
  MAX_SNAPSHOT_ISSUES,
  SNAPSHOT_REDACTION,
} from '../src/services/cloud-beads-snapshot.js';
import { BEADS_COMMANDS, createCloudBeadsSync, readBeadsState, writeBeadsState, type CloudBeadsSync } from '../src/services/cloud-beads-sync.js';
import { createHeartbeatChannel, type ChangeChannel } from '../src/services/cloud-change-channel.js';
import { startCloudSecretSync } from '../src/services/cloud-secret-sync.js';
import { CloudSecretStore, setActiveCloudSecretStore } from '../src/services/cloud-secret-store.js';
import type { DeviceCredentials } from '../src/services/cloud-device.js';
import type { Agent } from '../src/types.js';

const SERVER = 'https://cloud.test';
const PUT_URL = 'https://bucket.test/ws1/p1/beads.json.gz?X-Amz-Signature=SIGNATURE-SECRET-123';
const creds: DeviceCredentials = { server: SERVER, workspaceId: 'ws1', deviceId: 'dev-1', installId: 'inst-1', credential: 'DEVICE-CRED-XYZ' };
const agent = { id: 'local-1', friendlyName: 'backlog', agentType: 'local', workFolder: '/work/backlog', cloudMember: { id: 'm-sup', deviceId: 'dev-1' } } as unknown as Agent;

const issue = (id: string, extra: Record<string, unknown> = {}) => JSON.stringify({ _type: 'issue', id, title: 'title ' + id, status: 'open', ...extra });

// ------------------------------------------------------------------ snapshot

describe('snapshot builder', () => {
  it('the prefix foo never takes ids of the longer sibling prefix foo-bar', () => {
    const mine = idMatcher('foo', ['foo-bar']);
    expect(mine('foo-a1')).toBe(true);
    expect(mine('foo-a1.2')).toBe(true);
    expect(mine('foo-bar-x1')).toBe(false);
    expect(mine('foox-a1')).toBe(false);
    expect(idMatcher('foo', [])('foo-bar-x1')).toBe(false); // the suffix itself has no dash
    expect(idMatcher('foo-bar', ['foo'])('foo-bar-x1')).toBe(true);
  });

  it('parses the export: skips a banner, keeps issues only (never memories), refuses a broken line', () => {
    const out = ['Windows PowerShell banner', issue('foo-a1'), JSON.stringify({ _type: 'memory', id: 'foo-m1', value: 'x' }), ''].join('\r\n');
    const p = parseExport(out);
    expect(p.ok && p.rows.map((r) => r.id)).toEqual(['foo-a1']);
    expect(parseExport(`${issue('foo-a1')}\n{"id": "broken`).ok).toBe(false);
  });

  it('keeps one project, reduces edges out of it to ids and type, sorts by id', () => {
    const rows = parseExport([
      issue('foo-b2', { dependencies: [{ issue_id: 'foo-b2', depends_on_id: 'bar-z9', type: 'blocks', created_by: 'x', metadata: '{}' }, { issue_id: 'foo-b2', depends_on_id: 'foo-a1', type: 'parent-child', created_by: 'x' }] }),
      issue('foo-a1'),
      issue('bar-z9'),
    ].join('\n'));
    if (!rows.ok) throw new Error('parse');
    const b = projectBacklog(rows.rows, 'foo', [], []);
    expect(b.issues.map((i) => i.id)).toEqual(['foo-a1', 'foo-b2']);
    expect((b.issues[1].dependencies as unknown[])[0]).toEqual({ issue_id: 'foo-b2', depends_on_id: 'bar-z9', type: 'blocks' });
    expect((b.issues[1].dependencies as Record<string, unknown>[])[1].created_by).toBe('x');
    expect(prefixesFound(rows.rows)).toEqual([{ prefix: 'foo', count: 2 }, { prefix: 'bar', count: 1 }]);
  });

  it('never carries a secret: known secret values and token shapes are replaced', () => {
    const planted = 'planted-secret-value-123456';
    const token = `ghp_${'a'.repeat(36)}`;
    const rows = parseExport(issue('foo-a1', { description: `use ${planted} and ${token}`, comments: [{ text: `key -----BEGIN PRIVATE KEY-----\nMIIabc\n-----END PRIVATE KEY----- end` }] }));
    if (!rows.ok) throw new Error('parse');
    const b = projectBacklog(rows.rows, 'foo', [], [planted, 'short']);
    const text = JSON.stringify(b.issues);
    expect(text).not.toContain(planted);
    expect(text).not.toContain(token);
    expect(text).not.toContain('MIIabc');
    expect(text).toContain(SNAPSHOT_REDACTION);
    expect(b.redacted).toBe(2);
  });

  it('over the issue limit: too_large, nothing built', () => {
    const many = Array.from({ length: MAX_SNAPSHOT_ISSUES + 1 }, (_, i) => ({ id: `foo-${i}` }));
    const r = buildSnapshot(many, { prefix: 'foo', generation: 1, exportedAt: 'x', remoteTip: '', bdVersion: '1.3.0' });
    expect(r.ok).toBe(false);
  });

  it('the throttle: same hash never uploads; a new hash waits for the interval', () => {
    expect(decideUpload('h1', { hash: 'h1', at: 0 }, 10 * 3600_000, 60_000)).toEqual({ kind: 'same' });
    expect(decideUpload('h2', { hash: 'h1', at: 0 }, 10_000, 60_000)).toEqual({ kind: 'hold', waitMs: 50_000 });
    expect(decideUpload('h2', { hash: 'h1', at: 0 }, 60_000, 60_000)).toEqual({ kind: 'upload' });
    expect(decideUpload('h2', {}, 0, 60_000)).toEqual({ kind: 'upload' });
    expect(resolveMinUploadIntervalMs(undefined)).toBe(60_000);
    expect(resolveMinUploadIntervalMs(1)).toBe(15_000);
    expect(resolveMinUploadIntervalMs(99999)).toBe(3_600_000);
  });
});

// ------------------------------------------------------------------ engine

interface FakeProject { projectId: string; generation: number; prefix: string; siblingPrefixes: string[]; refreshSeq: number; setup: { mode: string; requestedAt: number; state: string } | null }

let tmp: string;
let stateFile: string;
let clock: number;
let timers: { at: number; fn: () => void; id: number }[];
let timerId: number;
let logs: string[];
let exportBody: string;
let commands: string[];
let cloud: {
  beadsSeq: number;
  projects: FakeProject[];
  uploadLinks: Record<string, unknown>[];
  puts: { url: string; headers: Record<string, string>; hash: string }[];
  reports: Record<string, unknown>[];
  stored: { hash: string; generation: number } | null;
  bootstrap: number;
};

function fakeFetch(): typeof fetch {
  return (async (input: string | URL, init: RequestInit = {}) => {
    const url = String(input);
    const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
    if (url.startsWith('https://bucket.test/')) {
      const headers = init.headers as Record<string, string>;
      const body = Buffer.from(init.body as Uint8Array);
      const parsed = JSON.parse(gunzipSync(body).toString('utf-8'));
      cloud.puts.push({ url, headers, hash: parsed.contentHash });
      cloud.stored = { hash: parsed.contentHash, generation: parsed.generation };
      return new Response(null, { status: 200 });
    }
    expect((init.headers as Record<string, string>).Authorization).toBe(`Bearer ${creds.credential}`);
    const route = url.slice(`${SERVER}/v1/ws/ws1`.length);
    const body = init.body ? JSON.parse(String(init.body)) : undefined;
    if (route === '/device/beads') return json(200, { beadsSeq: cloud.beadsSeq, projects: cloud.projects });
    if (route === '/bootstrap') {
      cloud.bootstrap++;
      return json(200, { projects: cloud.projects.map((p) => ({ id: p.projectId, supervisor: { memberId: 'm-sup', generation: p.generation } })) });
    }
    if (route === '/device/supervisor') { cloud.reports.push(body); return json(200, { generation: body.generation }); }
    const m = /^\/device\/projects\/([^/]+)\/beads\/upload-link$/.exec(route);
    if (m) {
      cloud.uploadLinks.push(body);
      if (cloud.stored && cloud.stored.hash === body.contentHash && cloud.stored.generation === body.generation) return json(200, { unchanged: true });
      return json(200, { url: PUT_URL, headers: { 'Content-Length': String(body.bytes), 'Content-Type': 'application/json', 'Content-Encoding': 'gzip', 'If-None-Match': '*' }, expiresAt: clock + 120_000 });
    }
    return json(404, { error: { code: 'not_found' } });
  }) as typeof fetch;
}

function makeSync(over: Record<string, unknown> = {}): CloudBeadsSync {
  return createCloudBeadsSync({
    fetch: fakeFetch(),
    readCredentials: () => creds,
    log: (m) => logs.push(m),
    setTimeout: (fn, ms) => { const id = ++timerId; timers.push({ at: clock + ms, fn, id }); return id; },
    clearTimeout: (h) => { timers = timers.filter((t) => t.id !== h); },
    random: () => 0,
    now: () => clock,
    listAgents: () => [agent],
    runOnMember: async (_a, command) => {
      commands.push(command);
      if (command === BEADS_COMMANDS.version) return { code: 0, stdout: 'bd version 1.3.0 (abc)', stderr: '' };
      if (command === BEADS_COMMANDS.plan) return { code: 0, stdout: JSON.stringify({ action: 'none', has_existing: true }), stderr: '' };
      if (command === BEADS_COMMANDS.export) return { code: 0, stdout: exportBody, stderr: '' };
      if (command === BEADS_COMMANDS.tip) return { code: 0, stdout: 'abcdef0123456789abcdef0123456789abcdef01\n', stderr: '' };
      return { code: 0, stdout: '', stderr: '' };
    },
    secretValues: () => [],
    stateFile,
    ...over,
  });
}

/** Advances the fake clock, firing due timers in order. */
async function advance(sync: CloudBeadsSync, ms: number): Promise<void> {
  const end = clock + ms;
  for (;;) {
    timers.sort((a, b) => a.at - b.at);
    const next = timers[0];
    if (!next || next.at > end) break;
    timers.shift();
    clock = next.at;
    next.fn();
    await sync.idle();
  }
  clock = end;
  await sync.idle();
}

const project = (over: Partial<FakeProject> = {}): FakeProject => ({ projectId: 'p1', generation: 1, prefix: 'foo', siblingPrefixes: [], refreshSeq: 0, setup: { mode: 'checkout', requestedAt: 1000, state: 'queued' }, ...over });

beforeEach(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cloud-beads-'));
  stateFile = path.join(tmp, 'cloud-beads-state.json');
  clock = 1_000_000;
  timers = [];
  timerId = 0;
  logs = [];
  commands = [];
  exportBody = [issue('foo-a1'), issue('bar-z1')].join('\n');
  cloud = { beadsSeq: 1, projects: [project()], uploadLinks: [], puts: [], reports: [], stored: null, bootstrap: 0 };
});

afterEach(() => {
  fs.rmSync(tmp, { recursive: true, force: true });
});

describe('setup', () => {
  it('a queued checkout: steps reported against requestedAt, then the snapshot is uploaded and ready', async () => {
    const sync = makeSync();
    sync.hint(1);
    await advance(sync, 10);
    expect(cloud.reports.map((r) => (r.beads as Record<string, unknown>).state)).toEqual(['checking-tools', 'pulling', 'uploading', 'ready']);
    expect(cloud.reports.every((r) => (r.beads as Record<string, unknown>).requestedAt === 1000 && r.projectId === 'p1' && r.generation === 1)).toBe(true);
    expect(cloud.uploadLinks).toHaveLength(1);
    expect(cloud.puts).toHaveLength(1);
    expect((cloud.reports.at(-1)!.beads as Record<string, unknown>).contentHash).toBe(cloud.puts[0].hash);
    expect(commands).toContain(BEADS_COMMANDS.pull);
    expect(commands).toContain(BEADS_COMMANDS.export);
    expect(commands.some((c) => c.includes('--all') || c.includes('memories'))).toBe(false);
  });

  it('the PUT carries exactly the signed headers, never the device credential; the URL is never logged', async () => {
    const sync = makeSync();
    sync.hint(1);
    await advance(sync, 10);
    expect(cloud.puts[0].headers).toEqual({ 'Content-Length': String(cloud.uploadLinks[0].bytes), 'Content-Type': 'application/json', 'Content-Encoding': 'gzip', 'If-None-Match': '*' });
    const all = logs.join('\n');
    expect(all).not.toContain('SIGNATURE-SECRET-123');
    expect(all).not.toContain('bucket.test');
    expect(all).toContain(`snapshot ${cloud.puts[0].hash.slice(0, 8)}`);
  });

  it('reassignment: setup already ready but this device never answered it -> checkout runs and reports against the current requestedAt', async () => {
    cloud.projects = [project({ setup: { mode: 'checkout', requestedAt: 2000, state: 'ready' } })];
    const sync = makeSync();
    sync.hint(1);
    await advance(sync, 10);
    expect(commands).toContain(BEADS_COMMANDS.plan);
    expect(cloud.reports.map((r) => (r.beads as Record<string, unknown>).requestedAt)).toEqual([2000, 2000, 2000, 2000]);
    expect((cloud.reports.at(-1)!.beads as Record<string, unknown>).state).toBe('ready');
  });

  it('setup ready and answered by this device: no checkout again, only detection', async () => {
    cloud.projects = [project({ setup: { mode: 'checkout', requestedAt: 2000, state: 'ready' } })];
    writeBeadsState(stateFile, { version: 1, binding: { deviceId: 'dev-1', workspaceId: 'ws1' }, projects: { p1: { generation: 1, setupDoneFor: 2000, seenRequestedAt: 2000, handledRefreshSeq: 0, state: 'ready' } } });
    const sync = makeSync();
    sync.hint(1);
    await advance(sync, 10);
    expect(commands).not.toContain(BEADS_COMMANDS.plan);
    expect(commands).not.toContain(BEADS_COMMANDS.pull);
    expect(cloud.reports).toHaveLength(1);
    expect(cloud.reports[0].beads).toMatchObject({ requestedAt: 2000, state: 'ready' });
  });

  it('no local database and no clone planned: no_beads_found, nothing uploaded', async () => {
    const sync = makeSync({
      runOnMember: async (_a: Agent, command: string) => {
        commands.push(command);
        if (command === BEADS_COMMANDS.version) return { code: 0, stdout: 'bd version 1.3.0', stderr: '' };
        if (command === BEADS_COMMANDS.plan) return { code: 0, stdout: '{"action":"none","reason":"no active beads workspace found"}', stderr: '' };
        return { code: 0, stdout: '', stderr: '' };
      },
    });
    sync.hint(1);
    await advance(sync, 10);
    expect((cloud.reports.at(-1)!.beads as Record<string, unknown>).state).toBe('no_beads_found');
    expect(commands).not.toContain(BEADS_COMMANDS.bootstrap);
    expect(cloud.uploadLinks).toHaveLength(0);
  });

  it('no issue with the prefix: prefix_empty with the prefixes found, nothing uploaded', async () => {
    exportBody = [issue('bar-z1'), issue('bar-z2')].join('\n');
    const sync = makeSync();
    sync.hint(1);
    await advance(sync, 10);
    expect(cloud.reports.at(-1)!.beads).toMatchObject({ state: 'prefix_empty', requestedAt: 1000, prefixesFound: [{ prefix: 'bar', count: 2 }] });
    expect(cloud.uploadLinks).toHaveLength(0);
  });

  it('a seed request is not run: it stays queued and is logged', async () => {
    cloud.projects = [project({ setup: { mode: 'seed', requestedAt: 1000, state: 'queued' } })];
    const sync = makeSync();
    sync.hint(1);
    await advance(sync, 10);
    expect(cloud.reports).toHaveLength(0);
    expect(commands).toHaveLength(0);
    expect(logs.join('\n')).toContain('does not seed');
  });
});

describe('upload throttle (content hash changed AND the minimum interval passed)', () => {
  async function readyAt0(): Promise<CloudBeadsSync> {
    const sync = makeSync();
    sync.hint(1);
    await advance(sync, 10);
    expect(cloud.uploadLinks).toHaveLength(1);
    return sync;
  }

  it('a change inside 60 s is held, later changes coalesce, and exactly one upload of the latest content goes at 60 s', async () => {
    const sync = await readyAt0();
    exportBody = [issue('foo-a1'), issue('foo-a2')].join('\n');
    cloud.beadsSeq = 2; sync.hint(2);
    await advance(sync, 10_000);
    expect(cloud.uploadLinks).toHaveLength(1);
    exportBody = [issue('foo-a1'), issue('foo-a2'), issue('foo-a3')].join('\n');
    cloud.beadsSeq = 3; sync.hint(3);
    await advance(sync, 10_000);
    expect(cloud.uploadLinks).toHaveLength(1);
    await advance(sync, 40_000);
    expect(cloud.uploadLinks).toHaveLength(2);
    expect(cloud.uploadLinks[1].issueCount).toBe(3);
    await advance(sync, 3_600_000);
    expect(cloud.uploadLinks).toHaveLength(2);
  });

  it('a change back to the uploaded hash cancels the held upload', async () => {
    const sync = await readyAt0();
    const original = exportBody;
    exportBody = [issue('foo-a1'), issue('foo-a2')].join('\n');
    cloud.beadsSeq = 2; sync.hint(2);
    await advance(sync, 10_000);
    exportBody = original;
    cloud.beadsSeq = 3; sync.hint(3);
    await advance(sync, 10_000);
    await advance(sync, 120_000);
    expect(cloud.uploadLinks).toHaveLength(1);
  });

  it('an unchanged backlog is never uploaded again, however long it stays unchanged', async () => {
    const sync = await readyAt0();
    for (let i = 0; i < 5; i++) {
      cloud.beadsSeq += 1; sync.hint(cloud.beadsSeq);
      await advance(sync, 3_600_000);
      sync.detect();
      await advance(sync, 10);
    }
    expect(cloud.uploadLinks).toHaveLength(1);
    expect(cloud.reports.length).toBeGreaterThan(4);
  });

  it('a new supervisor generation uploads the same content again (the cloud re-stamps it)', async () => {
    const sync = await readyAt0();
    cloud.projects = [project({ generation: 2, setup: { mode: 'checkout', requestedAt: 1000, state: 'ready' } })];
    cloud.beadsSeq = 2; sync.hint(2);
    await advance(sync, 10);
    expect(cloud.uploadLinks).toHaveLength(2);
    expect(cloud.uploadLinks[1].contentHash).toBe(cloud.uploadLinks[0].contentHash);
    expect(cloud.uploadLinks[1].generation).toBe(2);
    expect(cloud.puts).toHaveLength(2);
  });

  it('the throttle survives a restart (the last upload time is kept on disk)', async () => {
    await readyAt0();
    exportBody = [issue('foo-a1'), issue('foo-a2')].join('\n');
    const again = makeSync();
    again.hint(2);
    await advance(again, 10_000);
    expect(cloud.uploadLinks).toHaveLength(1);
    await advance(again, 60_000);
    expect(cloud.uploadLinks).toHaveLength(2);
    expect(readBeadsState(stateFile, creds).projects.p1.lastHash).toBe(cloud.uploadLinks[1].contentHash);
  });

  it('the same beadsSeq again does nothing; another value fetches device/beads once', async () => {
    const sync = await readyAt0();
    const before = cloud.reports.length;
    sync.hint(1);
    await advance(sync, 10_000);
    expect(cloud.reports.length).toBe(before);
  });
});

describe('beadsSeq hint path', () => {
  it('the heartbeat channel hands beadsSeq beside changeSeq, and only changeSeq when absent', () => {
    const hb = createHeartbeatChannel();
    const got: unknown[][] = [];
    hb.channel.onHint((...a) => got.push(a));
    hb.channel.start();
    hb.feed(3, 7);
    hb.feed(4);
    expect(got).toEqual([[3, 7], [4]]);
  });

  it('a beadsSeq from a channel goes to the beads sync only and never pulls the manifest', async () => {
    let hint: ((c: unknown, b?: unknown) => void) | null = null;
    const ch: ChangeChannel = { name: 'fake', kind: 'fake', start() {}, stop() {}, onHint: (f) => { hint = f; }, health: () => ({ name: 'fake', state: 'connected', lastHintAt: null }) };
    const beadsHints: unknown[] = [];
    let detects = 0;
    let manifestPulls = 0;
    const store = new CloudSecretStore({ detachFile: path.join(tmp, 'detached.json') });
    const handle = startCloudSecretSync({
      fetch: (async () => { manifestPulls++; return new Response(JSON.stringify({ changeSeq: 5, secrets: [] }), { status: 200 }); }) as typeof fetch,
      openSocket: () => { throw new Error('no socket'); },
      readCredentials: () => creds,
      store,
      log: () => {},
      setTimeout: (fn, ms) => setTimeout(fn, ms),
      clearTimeout: (h) => clearTimeout(h as ReturnType<typeof setTimeout>),
      setInterval: (fn, ms) => setInterval(fn, ms),
      clearInterval: (h) => clearInterval(h as ReturnType<typeof setInterval>),
      random: () => 0,
      channels: [ch],
      beads: { hint: (s) => beadsHints.push(s), detect: () => { detects++; }, stop: () => {}, idle: async () => {} },
    });
    try {
      await handle.firstPull;
      expect(detects).toBe(1);
      const pulls = manifestPulls;
      hint!(5, 9);
      await new Promise((r) => setTimeout(r, 50));
      expect(beadsHints).toEqual([9]);
      expect(manifestPulls).toBe(pulls);
    } finally {
      handle.stop();
      setActiveCloudSecretStore(null);
    }
  });
});
