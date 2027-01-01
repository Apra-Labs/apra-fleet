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
import { createHash, createHmac } from 'node:crypto';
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
import { BEADS_COMMANDS, beadsMemberRunner, createCloudBeadsSync, readBeadsState, writeBeadsState, type CloudBeadsSync } from '../src/services/cloud-beads-sync.js';
import { removeSpillFiles } from '../src/services/spill-files.js';
import { createHeartbeatChannel, type ChangeChannel } from '../src/services/cloud-change-channel.js';
import { beadsSecretValues, startCloudSecretSync } from '../src/services/cloud-secret-sync.js';
import { setSecretStoredListener } from '../src/utils/secret-stored.js';
import { deviceSecrets, type DeviceSecretSources } from '../src/services/cloud-texts-secrets.js';
import { CloudSecretStore, setActiveCloudSecretStore } from '../src/services/cloud-secret-store.js';
import { credentialDelete, credentialSet, localSecretsForRedaction, localSecretValuesForRedaction } from '../src/services/credential-store.js';
import { encryptPassword } from '../src/utils/crypto.js';
import type { DeviceCredentials } from '../src/services/cloud-device.js';
import { createCloneUseCheck, readCommandLine, LEFT_BEHIND_MS, RESERVATION_ALONE_MS, type CloneUseDeps } from '../src/services/cloud-clone-use.js';
import type { SupervisorLiveness } from '../src/cli/supervisor-liveness.js';
import type { Agent } from '../src/types.js';
import { getStrategy } from '../src/services/strategy.js';
import { createLedger } from '../packages/apra-fleet-se/src/supervisor/ledger.mjs';
import { createSprintController, registerSprintRoutes } from '../packages/apra-fleet-se/src/supervisor/api.mjs';
import { createHistory } from '../packages/apra-fleet-se/src/supervisor/history.mjs';
import { createSupervisor } from '../packages/apra-fleet-se/src/supervisor/server.mjs';
import { acquireSprintLock } from '../packages/apra-fleet-se/fleet-sprint/sprint-lock.mjs';
import { listSprintLocks } from '../src/cli/fleet-se-guard.js';

const SERVER = 'https://cloud.test';
const PUT_URL = 'https://bucket.test/ws1/p1/beads.json.gz?sig=SIGNATURE-SECRET-123';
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

  it('keeps one project, reduces edges out of it to ids and type, sorts by id', async () => {
    const rows = parseExport([
      issue('foo-b2', { dependencies: [{ issue_id: 'foo-b2', depends_on_id: 'bar-z9', type: 'blocks', created_by: 'x', metadata: '{}' }, { issue_id: 'foo-b2', depends_on_id: 'foo-a1', type: 'parent-child', created_by: 'x' }] }),
      issue('foo-a1'),
      issue('bar-z9'),
    ].join('\n'));
    if (!rows.ok) throw new Error('parse');
    const b = await projectBacklog(rows.rows, 'foo', [], []);
    expect(b.issues.map((i) => i.id)).toEqual(['foo-a1', 'foo-b2']);
    expect((b.issues[1].dependencies as unknown[])[0]).toEqual({ issue_id: 'foo-b2', depends_on_id: 'bar-z9', type: 'blocks' });
    expect((b.issues[1].dependencies as Record<string, unknown>[])[1].created_by).toBe('x');
    expect(prefixesFound(rows.rows)).toEqual([{ prefix: 'foo', count: 2 }, { prefix: 'bar', count: 1 }]);
  });

  it('never carries a secret: known secret values and token shapes are replaced', async () => {
    const planted = 'planted-secret-value-123456';
    const token = `ghp_${'a'.repeat(36)}`;
    const rows = parseExport(issue('foo-a1', { description: `use ${planted} and ${token}`, comments: [{ text: `key -----BEGIN PRIVATE KEY-----\nMIIabc\n-----END PRIVATE KEY----- end` }] }));
    if (!rows.ok) throw new Error('parse');
    const b = await projectBacklog(rows.rows, 'foo', [], [planted, 'short']);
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

interface FakeProject { supervisorMemberId?: string; projectId: string; generation: number; prefix: string | null; siblingPrefixes: string[]; refreshSeq: number; setup: { mode: string; requestedAt: number; state: string } | null }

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
  puts: { url: string; headers: Record<string, string>; hash: string; text: string }[];
  /** Status the next PUT answers (default 200). */
  putStatus: number;
  reports: Record<string, unknown>[];
  stored: { hash: string; generation: number } | null;
  bootstrap: number;
  /** GET device/beads calls. */
  beadsReads: number;
  /** What the cloud does with a prefix a device sends for a project without one. */
  onPrefix: 'store' | 'taken' | 'stale_request';
  /** The 409 code the next upload-link answers, once. */
  linkConflict: string | null;
};
let bdPrefix: string;

function fakeFetch(): typeof fetch {
  return (async (input: string | URL, init: RequestInit = {}) => {
    const url = String(input);
    const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
    if (url.startsWith('https://bucket.test/')) {
      const headers = init.headers as Record<string, string>;
      const body = Buffer.from(init.body as Uint8Array);
      const parsed = JSON.parse(gunzipSync(body).toString('utf-8'));
      const text = gunzipSync(body).toString('utf-8');
      cloud.puts.push({ url, headers, hash: parsed.contentHash, text });
      if (cloud.putStatus !== 200) return new Response('<Error/>', { status: cloud.putStatus });
      cloud.stored = { hash: parsed.contentHash, generation: parsed.generation };
      return new Response(null, { status: 200 });
    }
    expect((init.headers as Record<string, string>).Authorization).toBe(`Bearer ${creds.credential}`);
    const route = url.slice(`${SERVER}/v1/ws/ws1`.length);
    const body = init.body ? JSON.parse(String(init.body)) : undefined;
    if (route === '/device/beads') { cloud.beadsReads++; return json(200, { beadsSeq: cloud.beadsSeq, projects: cloud.projects }); }
    if (route === '/bootstrap') {
      cloud.bootstrap++;
      return json(200, { projects: cloud.projects.map((p) => ({ id: p.projectId, supervisor: { memberId: 'm-sup', generation: p.generation } })) });
    }
    if (route === '/device/supervisor') { 
      cloud.reports.push(body);
      if (body.beads?.prefix === undefined) return json(200, { generation: body.generation });
      const p = cloud.projects.find((x) => x.projectId === body.projectId)!;
      if (p.prefix === null && cloud.onPrefix === 'store') { p.prefix = body.beads.prefix; cloud.beadsSeq++; }
      return json(200, { generation: body.generation, beadsPrefix: p.prefix, ...(p.prefix === null ? { beadsPrefixReason: cloud.onPrefix } : {}) });
    }
    const m = /^\/device\/projects\/([^/]+)\/beads\/upload-link$/.exec(route);
    if (m) {
      cloud.uploadLinks.push(body);
      if (cloud.linkConflict) { const code = cloud.linkConflict; cloud.linkConflict = null; return json(409, { error: { code } }); }
      if (cloud.stored && cloud.stored.hash === body.contentHash && cloud.stored.generation === body.generation) return json(200, { unchanged: true });
      return json(200, { url: PUT_URL, headers: { 'Content-Length': String(body.bytes), 'Content-Type': 'application/json', 'Content-Encoding': 'gzip', 'If-None-Match': '*' }, expiresAt: clock + 120_000 });
    }
    return json(404, { error: { code: 'not_found' } });
  }) as typeof fetch;
}

async function defaultRun(_a: Agent, command: string): Promise<{ code: number; stdout: string; stderr: string }> {
  commands.push(command);
  if (command === BEADS_COMMANDS.version) return { code: 0, stdout: 'bd version 1.3.0 (abc)', stderr: '' };
  if (command === BEADS_COMMANDS.plan) return { code: 0, stdout: JSON.stringify({ action: 'none', has_existing: true }), stderr: '' };
  if (command === BEADS_COMMANDS.export) return { code: 0, stdout: exportBody, stderr: '' };
  if (command === BEADS_COMMANDS.prefix) return { code: 0, stdout: JSON.stringify({ key: 'issue_prefix', value: bdPrefix }), stderr: '' };
  if (command === BEADS_COMMANDS.tip) return { code: 0, stdout: 'abcdef0123456789abcdef0123456789abcdef01\n', stderr: '' };
  return { code: 0, stdout: '', stderr: '' };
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
    runOnMember: defaultRun,
    cloneUse: async () => 'free',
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
  cloud = { beadsSeq: 1, projects: [project()], uploadLinks: [], puts: [], putStatus: 200, reports: [], stored: null, bootstrap: 0, beadsReads: 0, onPrefix: 'store', linkConflict: null };
  bdPrefix = '';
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

  it('setup ready and answered by this device: no checkout again; the routine pass pulls, then checkedAt moves', async () => {
    cloud.projects = [project({ setup: { mode: 'checkout', requestedAt: 2000, state: 'ready' } })];
    writeBeadsState(stateFile, { version: 1, binding: { deviceId: 'dev-1', workspaceId: 'ws1' }, projects: { p1: { generation: 1, setupDoneFor: 2000, seenRequestedAt: 2000, handledRefreshSeq: 0, state: 'ready', checkedAt: 5 } } });
    const sync = makeSync();
    sync.hint(1);
    await advance(sync, 10);
    expect(commands).not.toContain(BEADS_COMMANDS.plan);
    expect(commands.indexOf(BEADS_COMMANDS.pull)).toBeGreaterThanOrEqual(0);
    expect(commands.indexOf(BEADS_COMMANDS.pull)).toBeLessThan(commands.indexOf(BEADS_COMMANDS.export));
    expect(cloud.reports).toHaveLength(1);
    expect(cloud.reports[0].beads).toMatchObject({ requestedAt: 2000, state: 'ready', checkedAt: clock - 10 });
  });

  it('a routine pass whose pull fails keeps the old checkedAt (no false freshness)', async () => {
    cloud.projects = [project({ setup: { mode: 'checkout', requestedAt: 2000, state: 'ready' } })];
    writeBeadsState(stateFile, { version: 1, binding: { deviceId: 'dev-1', workspaceId: 'ws1' }, projects: { p1: { generation: 1, setupDoneFor: 2000, seenRequestedAt: 2000, handledRefreshSeq: 0, state: 'ready', checkedAt: 5 } } });
    const sync = makeSync({
      runOnMember: async (a: Agent, command: string) => {
        if (command === BEADS_COMMANDS.pull) { commands.push(command); return { code: 1, stdout: '', stderr: 'remote unreachable' }; }
        return defaultRun(a, command);
      },
    });
    sync.hint(1);
    await advance(sync, 10);
    expect(commands).toContain(BEADS_COMMANDS.pull);
    expect(cloud.reports[0].beads).toMatchObject({ state: 'ready', checkedAt: 5 });
    expect(JSON.stringify(cloud.reports)).not.toContain('remote unreachable');
  });

  it('bd off the pinned major.minor: tool_version_mismatch, nothing exported', async () => {
    const sync = makeSync({
      runOnMember: async (a: Agent, command: string) => (command === BEADS_COMMANDS.version ? (commands.push(command), { code: 0, stdout: 'bd version 1.4.0 (x)', stderr: '' }) : defaultRun(a, command)),
    });
    sync.hint(1);
    await advance(sync, 10);
    expect(cloud.reports.at(-1)!.beads).toMatchObject({ state: 'tool_version_mismatch', requestedAt: 1000 });
    expect(commands).not.toContain(BEADS_COMMANDS.export);
    expect(cloud.uploadLinks).toHaveLength(0);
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

  it('a seed request is not run: reported once as unsupported, echoing requestedAt', async () => {
    cloud.projects = [project({ setup: { mode: 'seed', requestedAt: 1000, state: 'queued' } })];
    const sync = makeSync();
    sync.hint(1);
    await advance(sync, 10);
    expect(cloud.reports).toHaveLength(1);
    expect(cloud.reports[0].beads).toMatchObject({ state: 'unsupported', requestedAt: 1000 });
    expect(commands).toHaveLength(0);
    cloud.projects = [project({ setup: { mode: 'seed', requestedAt: 1000, state: 'unsupported' } })];
    sync.hint(2);
    await advance(sync, 10);
    expect(cloud.reports).toHaveLength(1);
    expect(commands).toHaveLength(0);
  });

  it('maps by the supervisor cloud member id on this device only: never by name, folder or another device', async () => {
    const decoyName = { ...agent, id: 'local-2', cloudMember: { id: 'm-other', deviceId: 'dev-1' } } as unknown as Agent;
    const decoyDevice = { ...agent, id: 'local-3', friendlyName: 'other', workFolder: '/work/other', cloudMember: { id: 'm-sup', deviceId: 'dev-9' } } as unknown as Agent;
    const real = { ...agent, id: 'local-4', friendlyName: 'real', workFolder: '/work/real', cloudMember: { id: 'm-sup', deviceId: 'dev-1' } } as unknown as Agent;
    const used = new Set<string>();
    const sync = makeSync({ listAgents: () => [decoyName, decoyDevice, real], runOnMember: async (a: Agent, command: string) => { used.add(a.id); return defaultRun(a, command); } });
    sync.hint(1);
    await advance(sync, 10);
    expect([...used]).toEqual(['local-4']);
    expect(cloud.puts).toHaveLength(1);
  });

  it('no local member holds the supervisor id: nothing runs, nothing is uploaded', async () => {
    const other = { ...agent, cloudMember: { id: 'm-sup', deviceId: 'dev-9' } } as unknown as Agent;
    const sync = makeSync({ listAgents: () => [other] });
    sync.hint(1);
    await advance(sync, 10);
    expect(commands).toHaveLength(0);
    expect(cloud.reports).toHaveLength(0);
  });

  it('supervisorMemberId from device/beads is used without a bootstrap read', async () => {
    cloud.projects = [{ ...project(), supervisorMemberId: 'm-sup' } as FakeProject];
    const sync = makeSync();
    sync.hint(1);
    await advance(sync, 10);
    expect(cloud.bootstrap).toBe(0);
    expect(cloud.puts).toHaveLength(1);
  });

  it('without supervisorMemberId the bootstrap is read once to map the project', async () => {
    const sync = makeSync();
    sync.hint(1);
    await advance(sync, 10);
    expect(cloud.bootstrap).toBe(1);
  });

  it('a planted secret never reaches the PUT body or the hash', async () => {
    const planted = 'cloud-only-value-9f8e7d6c5b';
    exportBody = issue('foo-a1', { description: `token ${planted} here`, notes: `db://admin:hunter2pass@db.internal/x` });
    const sync = makeSync({ secretValues: () => [planted] });
    sync.hint(1);
    await advance(sync, 10);
    expect(cloud.puts).toHaveLength(1);
    expect(cloud.puts[0].text).not.toContain(planted);
    expect(cloud.puts[0].text).not.toContain('hunter2pass');
    const issues = JSON.parse(cloud.puts[0].text).issues;
    expect(cloud.puts[0].hash).toBe(createHash('sha256').update(JSON.stringify(issues)).digest('hex'));
  });

  it('a refused PUT logs no URL or signature', async () => {
    cloud.putStatus = 403;
    const sync = makeSync();
    sync.hint(1);
    await advance(sync, 10);
    expect(cloud.puts).toHaveLength(1);
    expect(cloud.reports.at(-1)!.beads).toMatchObject({ state: 'upload_failed', error: 'HTTP 403' });
    const all = logs.join('\n') + JSON.stringify(cloud.reports);
    expect(all).not.toContain('SIGNATURE-SECRET-123');
    expect(all).not.toContain('bucket.test');
  });

  it('a non-https upload URL is refused: no request goes to it', async () => {
    const urls: string[] = [];
    const sync = makeSync({ fetch: (async (u: string, i: RequestInit) => {
      urls.push(String(u));
      if (String(u).endsWith('/upload-link')) return new Response(JSON.stringify({ url: 'http://bucket.test/x?sig=1', headers: { 'Content-Type': 'application/json' } }), { status: 200 });
      return fakeFetch()(u, i);
    }) as typeof fetch });
    sync.hint(1);
    await advance(sync, 10);
    expect(urls.some((u) => u.endsWith('/upload-link'))).toBe(true);
    expect(urls.filter((u) => u.startsWith('http://'))).toEqual([]);
    expect(cloud.reports.at(-1)!.beads).toMatchObject({ state: 'upload_failed' });
  });

  it('secrets going incomplete mid-pass: the export is not used, nothing is uploaded or reported after it', async () => {
    let ready = true;
    const sync = makeSync({
      secretsReady: () => ready,
      runOnMember: async (a: Agent, command: string) => { const r = await defaultRun(a, command); if (command === BEADS_COMMANDS.export) ready = false; return r; },
    });
    sync.hint(1);
    await advance(sync, 10);
    expect(commands).toContain(BEADS_COMMANDS.export);
    expect(cloud.uploadLinks).toHaveLength(0);
    expect(cloud.reports.map((r) => (r.beads as Record<string, unknown>).state)).toEqual(['checking-tools', 'pulling']);
  });

  it('a project no longer listed is pruned from the state and its held upload is dropped', async () => {
    const sync = makeSync();
    sync.hint(1);
    await advance(sync, 10);
    exportBody = [issue('foo-a1'), issue('foo-a2')].join('\n');
    cloud.beadsSeq = 2; sync.hint(2);
    await advance(sync, 10_000);
    expect(cloud.uploadLinks).toHaveLength(1);
    cloud.projects = [];
    cloud.beadsSeq = 3; sync.hint(3);
    await advance(sync, 10);
    expect(readBeadsState(stateFile, creds).projects.p1).toBeUndefined();
    await advance(sync, 120_000);
    expect(cloud.uploadLinks).toHaveLength(1);
  });

  it('fail closed: no pass at all until the cloud secret values are complete', async () => {
    let ready = false;
    const sync = makeSync({ secretsReady: () => ready });
    sync.hint(1);
    await advance(sync, 10);
    expect(commands).toHaveLength(0);
    expect(cloud.reports).toHaveLength(0);
    expect(cloud.uploadLinks).toHaveLength(0);
    ready = true;
    sync.detect();
    await advance(sync, 10);
    expect(cloud.puts).toHaveLength(1);
  });
});

describe('the prefix of the backlog', () => {
  const states = () => cloud.reports.map((r) => (r.beads as Record<string, unknown>).state);
  const sentPrefixes = () => cloud.reports.map((r) => (r.beads as Record<string, unknown>).prefix).filter((x) => x !== undefined);
  const pass = async (sync: CloudBeadsSync) => { cloud.beadsSeq++; sync.hint(cloud.beadsSeq); await advance(sync, 10); };

  it('a project without a prefix: read with bd after the pull, sent with pulling, then uploaded in the same pass', async () => {
    cloud.projects = [project({ prefix: null })];
    bdPrefix = 'foo';
    const sync = makeSync();
    sync.hint(1);
    await advance(sync, 10);
    expect(commands.indexOf(BEADS_COMMANDS.prefix)).toBeGreaterThan(commands.indexOf(BEADS_COMMANDS.pull));
    expect(states()).toEqual(['checking-tools', 'pulling', 'pulling', 'uploading', 'ready']);
    expect(sentPrefixes()).toEqual(['foo']);
    expect(cloud.beadsReads).toBe(2);
    expect(cloud.uploadLinks[0]).toMatchObject({ prefix: 'foo', issueCount: 1 });
    expect(commands.filter((x) => x === BEADS_COMMANDS.pull)).toHaveLength(1);
  });

  it.each([['empty', ''], ['not a prefix', 'my prefix: hidden/text'], ['too long', 'x'.repeat(33)]])('bd has no usable prefix (%s): no_prefix, its text is never sent; read again on the next pass', async (_n, value) => {
    cloud.projects = [project({ prefix: null })];
    bdPrefix = value;
    const sync = makeSync();
    sync.hint(1);
    await advance(sync, 10);
    expect(states()).toEqual(['checking-tools', 'pulling', 'no_prefix']);
    expect(sentPrefixes()).toEqual([]);
    if (value) expect(JSON.stringify(cloud.reports) + logs.join()).not.toContain(value);
    expect(cloud.uploadLinks).toHaveLength(0);
    bdPrefix = 'foo';
    await pass(sync);
    expect(states().at(-1)).toBe('ready');
  });

  it('taken by another project: nothing more this pass, sent again on a later one; never uploading, ready or prefix_empty', async () => {
    cloud.projects = [project({ prefix: null })];
    cloud.onPrefix = 'taken';
    bdPrefix = 'foo';
    const sync = makeSync();
    sync.hint(1);
    await advance(sync, 10);
    await pass(sync);
    expect(sentPrefixes()).toEqual(['foo', 'foo']);
    expect(states()).toEqual(['checking-tools', 'pulling', 'pulling', 'pulling']);
    expect(cloud.uploadLinks).toHaveLength(0);
    expect(logs.filter((l) => l.includes('belongs to another project'))).toHaveLength(1);
    cloud.onPrefix = 'store';
    await pass(sync);
    expect(cloud.puts).toHaveLength(1);
  });

  it('stale_request: device/beads is read again once per pass, never in a loop', async () => {
    cloud.projects = [project({ prefix: null })];
    cloud.onPrefix = 'stale_request';
    bdPrefix = 'foo';
    const sync = makeSync();
    sync.hint(1);
    await advance(sync, 10);
    expect(cloud.beadsReads).toBe(2);
    expect(sentPrefixes()).toHaveLength(2);
  });

  it('an invalid prefix in the listing is still dropped', async () => {
    cloud.projects = [project({ prefix: 'not a prefix' })];
    const sync = makeSync();
    sync.hint(1);
    await advance(sync, 10);
    expect(commands).toHaveLength(0);
  });

  it.each(['stale_prefix', 'prefix_unknown'])('409 %s on the upload link: device/beads is read again and the snapshot is built for the new prefix', async (code) => {
    cloud.linkConflict = code;
    // The prefix changes in the cloud between the listing and the upload.
    const run = async (a: Agent, command: string) => { const x = await defaultRun(a, command); if (command === BEADS_COMMANDS.export) cloud.projects = [project({ prefix: 'bar' })]; return x; };
    const sync = makeSync({ runOnMember: run });
    sync.hint(1);
    await advance(sync, 10);
    expect(cloud.uploadLinks.map((u) => u.prefix)).toEqual(['foo', 'bar']);
    expect(cloud.beadsReads).toBe(2);
    expect(states().at(-1)).toBe('ready');
    expect(states()).not.toContain('upload_failed');
    expect(cloud.puts[0].text).not.toContain('foo-a1');
  });

  it.each([
    ['the prefix turns null', () => project({ prefix: null, setup: { mode: 'checkout', requestedAt: 1000, state: 'ready' } })],
    ['a new setup request', () => project({ prefix: null, setup: { mode: 'checkout', requestedAt: 5000, state: 'queued' } })],
  ])('a held upload is dropped when %s', async (_n, next) => {
    const sync = makeSync();
    sync.hint(1);
    await advance(sync, 10);
    exportBody = [issue('foo-a1'), issue('foo-a2')].join('\n');
    await pass(sync);
    expect(cloud.uploadLinks).toHaveLength(1);
    cloud.onPrefix = 'taken';
    bdPrefix = 'foo';
    cloud.projects = [next()];
    await pass(sync);
    await advance(sync, 120_000);
    expect(cloud.uploadLinks).toHaveLength(1);
  });

  it('a held upload refused with stale_prefix is dropped, and a new pass reads the project again', async () => {
    const sync = makeSync();
    sync.hint(1);
    await advance(sync, 10);
    exportBody = [issue('foo-a1'), issue('foo-a2'), issue('bar-z1')].join('\n');
    await pass(sync);
    cloud.linkConflict = 'stale_prefix';
    cloud.projects = [project({ prefix: 'bar', setup: { mode: 'checkout', requestedAt: 1000, state: 'ready' } })];
    await advance(sync, 180_000);
    expect(cloud.uploadLinks.map((u) => u.prefix)).toEqual(['foo', 'foo', 'bar']);
    expect(states()).not.toContain('upload_failed');
  });

  it('an empty backlog whose bd prefix is exactly the project prefix: the empty snapshot goes up, ready', async () => {
    exportBody = '';
    bdPrefix = 'foo';
    const sync = makeSync();
    sync.hint(1);
    await advance(sync, 10);
    expect(cloud.uploadLinks[0]).toMatchObject({ issueCount: 0, prefix: 'foo' });
    expect(states().at(-1)).toBe('ready');
  });

  it.each(['Foo', 'foo-x'])('bd prefix %s is not foo: prefix_empty, nothing uploaded; ready on a later pass once it matches', async (own) => {
    exportBody = issue('bar-z1');
    bdPrefix = own;
    const sync = makeSync();
    sync.hint(1);
    await advance(sync, 10);
    expect(cloud.reports.at(-1)!.beads).toMatchObject({ state: 'prefix_empty', prefixesFound: [{ prefix: 'bar', count: 1 }] });
    expect(cloud.uploadLinks).toHaveLength(0);
    bdPrefix = 'foo';
    await pass(sync);
    expect(states().at(-1)).toBe('ready');
    expect(cloud.uploadLinks).toHaveLength(1);
  });

  it('two prefixes with an empty backlog have one hash: a prefix change still uploads', async () => {
    exportBody = '';
    bdPrefix = 'foo';
    const sync = makeSync();
    sync.hint(1);
    await advance(sync, 10);
    cloud.stored = null; // The cloud deletes the snapshot when the prefix changes.
    bdPrefix = 'bar';
    cloud.projects = [project({ prefix: 'bar', setup: { mode: 'checkout', requestedAt: 1000, state: 'ready' } })];
    await pass(sync);
    await advance(sync, 120_000);
    expect(cloud.uploadLinks.map((u) => u.prefix)).toEqual(['foo', 'bar']);
    expect(cloud.uploadLinks[1].contentHash).toBe(cloud.uploadLinks[0].contentHash);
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

  it('a new setup request forgets the last hash: the same content is offered to the cloud again', async () => {
    const sync = await readyAt0();
    cloud.projects = [project({ setup: { mode: 'checkout', requestedAt: 5000, state: 'queued' } })];
    cloud.beadsSeq = 2; sync.hint(2);
    await advance(sync, 120_000);
    expect(cloud.uploadLinks).toHaveLength(2);
    expect(cloud.uploadLinks[1].contentHash).toBe(cloud.uploadLinks[0].contentHash);
    expect(cloud.reports.at(-1)!.beads).toMatchObject({ requestedAt: 5000, state: 'ready' });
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

describe('the real member runner and secret set', () => {
  it('the member runner deletes a spilled output file even when the command reports it', async () => {
    const spill = path.join(os.tmpdir(), `fleet-local-stdout-${'ab12cd34'}-${Date.now().toString(16)}.txt`);
    fs.writeFileSync(spill, 'unredacted backlog');
    try {
      const run = beadsMemberRunner(() => async () => ({ code: 0, stdout: `[OUTPUT TRUNCATED -- full stdout saved to ${spill}]\n{}`, stderr: '' }));
      const r = await run(agent, BEADS_COMMANDS.export, 1000);
      expect(r.stdout).toContain('OUTPUT TRUNCATED');
      expect(fs.existsSync(spill)).toBe(false);
    } finally {
      fs.rmSync(spill, { force: true });
    }
  });

  it('the member runner wraps the fixed command in the member work folder', async () => {
    let seen = '';
    const run = beadsMemberRunner(() => async (cmd) => { seen = cmd; return { code: 0, stdout: '', stderr: '' }; });
    await run(agent, BEADS_COMMANDS.export, 1000);
    expect(seen).toContain('/work/backlog');
    expect(seen).toContain('bd export');
  });

  it('the values of real session and persistent secrets are both replaced in the snapshot', async () => {
    credentialSet('BEADS_SESSION', 'fake-session-value-123', false, 'allow');
    credentialSet('BEADS_PERSISTENT', 'fake-persistent-value-456', true, 'allow');
    try {
      const store = new CloudSecretStore({ detachFile: path.join(tmp, 'd4.json') });
      const values = beadsSecretValues(store, () => null, localSecretValuesForRedaction);
      const b = await projectBacklog([{ id: 'foo-a1', description: 'x fake-session-value-123 y fake-persistent-value-456' }], 'foo', [], values);
      expect(b.issues[0].description).toBe(`x ${SNAPSHOT_REDACTION} y ${SNAPSHOT_REDACTION}`);
    } finally {
      credentialDelete('BEADS_SESSION');
      credentialDelete('BEADS_PERSISTENT');
    }
  });

  it('the snapshot secret set includes the device credential, local values and held cloud values', () => {
    const store = new CloudSecretStore({ detachFile: path.join(tmp, 'd3.json') });
    const vals = beadsSecretValues(store, () => creds, () => ['local-value-1234']);
    expect(vals).toContain(creds.credential);
    expect(vals).toContain('local-value-1234');
    expect(beadsSecretValues(store, () => creds, () => { throw new Error('locked'); })).toEqual([creds.credential]);
    // With all that this install keeps, but no short word; as before when that cannot be read.
    const more = () => [{ value: 'ssh-password-1' }, { value: 'test' }, { value: creds.credential }];
    expect(beadsSecretValues(store, () => creds, () => ['pin-1'], more)).toEqual(['pin-1', creds.credential, 'ssh-password-1']);
    expect(beadsSecretValues(store, () => creds, () => ['pin-1'], () => { throw new Error('locked'); })).toEqual(['pin-1', creds.credential]);
  });

  /** The list with only what a test names; files are looked for in an empty folder. */
  const secretsOf = (store: CloudSecretStore, over: Partial<DeviceSecretSources> = {}) => {
    const dataDir = path.join(tmp, 'secret-files');
    const hub = path.join(tmp, 'hub.json');
    fs.writeFileSync(hub, '{}');
    return deviceSecrets({ store, readCredentials: () => creds, local: () => [], live: () => [], agents: () => [], env: {}, dataDir, fleetKeyPath: path.join(dataDir, 'fleet.key'), envDir: path.join(dataDir, 'env'), hubCredentialsPath: hub, ...over });
  };

  it('the secret set of sprint texts has every place this install keeps one, each with its own mark', () => {
    const store = new CloudSecretStore({ detachFile: path.join(tmp, 'd8.json') });
    const dataDir = path.join(tmp, 'all-files');
    const put = (f: string, v: string) => { fs.mkdirSync(path.dirname(path.join(dataDir, f)), { recursive: true }); fs.writeFileSync(path.join(dataDir, f), v); };
    put('member-access.key', 'access-key-of-install\n');
    put('fleet.key', 'signing-key-of-install');
    put('salt', 'encryption-key-of-install');
    put('github-app.pem', 'app-key-of-install\n');
    put('keys/m1_rsa', 'ssh-key-of-member\n');
    put('keys/m1_rsa.pub', 'public-half-of-it');
    put('knowledge/config.json', JSON.stringify({ token_encrypted: encryptPassword('kb-client-token') }));
    put('knowledge/kb-server.token', encryptPassword('kb-server-token'));
    put('env/SOME_API_KEY', 'export SOME_API_KEY="stored-\\$key\\\\1" # apra-fleet\n');
    // A folder there holds no value and stops nothing.
    fs.mkdirSync(path.join(dataDir, 'env', 'old'), { recursive: true });
    // Nor does a link to nothing ('junction': also on Windows without rights for links).
    fs.symlinkSync(path.join(dataDir, 'gone'), path.join(dataDir, 'env', 'dead'), 'junction');
    const env = { MAX_OUTPUT_TOKENS: '32000', TOKENIZERS_PARALLELISM: 'false', SOME_API_KEY: 'env-api-key-1', STORED_API_KEY: 'stored-$key\\1', DEVICE_TOKEN: creds.credential, PATH: 'not-a-secret-name', KEY_FILE_TOKEN: path.join(dataDir, 'salt') };
    const over = { dataDir, envDir: path.join(dataDir, 'env'), fleetKeyPath: path.join(dataDir, 'fleet.key'), env, live: () => [{ value: 'live-token-1', mark: 'live@x@1' }] };
    const got = secretsOf(store, over);
    expect(got.map((s) => s.value).sort()).toEqual(['access-key-of-install', 'signing-key-of-install', 'encryption-key-of-install', 'app-key-of-install', 'ssh-key-of-member', 'kb-client-token', 'kb-server-token', 'env-api-key-1', 'stored-$key\\1', 'live-token-1', creds.credential].sort());
    expect(new Set(got.map((s) => s.mark)).size).toBe(got.length);
    // Stored and in the environment: only the mark that is the same after a restart.
    expect(got.find((s) => s.value === 'stored-$key\\1')!.mark).toMatch(/^SOME_API_KEY@\d/);
    for (const g of got) for (const o of got) expect(g.mark).not.toContain(o.value);
    // There but unreadable is not the same as missing.
    fs.rmSync(path.join(dataDir, 'member-access.key'));
    expect(secretsOf(store, over)).toHaveLength(got.length - 1);
    fs.mkdirSync(path.join(dataDir, 'member-access.key'));
    expect(() => secretsOf(store, over)).toThrow();
    fs.rmdirSync(path.join(dataDir, 'member-access.key'));
    put('knowledge/config.json', '{');
    expect(() => secretsOf(store, over)).toThrow();
  });

  it('an environment value has the same mark as long as it and the key are the same, and the mark does not show it', () => {
    const store = new CloudSecretStore({ detachFile: path.join(tmp, 'd9.json') });
    const look = (env: Record<string, string>) => secretsOf(store, { env }).filter((s) => s.value !== creds.credential).map((s) => s.mark);
    const salt = path.join(process.env.APRA_FLEET_DATA_DIR!, 'salt');
    encryptPassword('makes the key');
    const old = fs.readFileSync(salt);
    const [a, b] = look({ FORGE_TOKEN: 'forge-token-1', OTHER_API_KEY: 'forge-token-1' });
    expect(a).toMatch(/^env@FORGE_TOKEN@[0-9a-f]{32}$/);
    expect(b.split('@')[2]).not.toBe(a.split('@')[2]);
    expect(look({ FORGE_TOKEN: 'forge-token-1' })).toEqual([a]);
    expect(look({ FORGE_TOKEN: 'forge-token-2' })).not.toEqual([a]);
    // Neither the bare hash nor one with the raw key.
    const text = JSON.stringify(['FORGE_TOKEN', 'forge-token-1']);
    expect(a).not.toContain(createHmac('sha256', Buffer.from(old.toString().trim(), 'hex')).update(text).digest('hex').slice(0, 32));
    try {
      fs.writeFileSync(salt, 'partial');
      expect(() => look({ FORGE_TOKEN: 'forge-token-1' })).toThrow('key');
      fs.rmSync(salt);
      // No key yet: good for this process only, and none is made.
      expect(look({ FORGE_TOKEN: 'forge-token-1' })).toEqual([expect.stringMatching(/^env@FORGE_TOKEN@[0-9]{13}$/)]);
      expect(fs.existsSync(salt)).toBe(false);
      fs.writeFileSync(salt, 'ab'.repeat(32));
      expect(look({ FORGE_TOKEN: 'forge-token-1' })).not.toEqual([a]);
    } finally { fs.writeFileSync(salt, old); }
    expect(look({ FORGE_TOKEN: 'forge-token-1' })).toEqual([a]);
  });

  it('every source file that encrypts a value to store it is known: a new one belongs in cloud-texts-secrets.ts too', () => {
    const src = path.resolve(__dirname, '../src');
    const users = (fs.readdirSync(src, { recursive: true }) as string[]).map((f) => f.replaceAll('\\', '/'))
      .filter((f) => f.endsWith('.ts') && f !== 'utils/crypto.ts' && /encryptPassword\(/.test(fs.readFileSync(path.join(src, f), 'utf-8'))).sort();
    // services/live-vcs-renewal.ts: not in cloud-texts-secrets.ts, it encrypts a SHA-256 digest of a token, which is not a usable secret.
    expect(users).toEqual(['cli/auth.ts', 'commands/kb-server.ts', 'services/cloud-secret-store.ts', 'services/credential-store.ts', 'services/live-vcs-renewal.ts', 'services/member-fleet-install.ts', 'smoke-test.ts', 'tools/kb-setup.ts', 'tools/provision-auth.ts', 'tools/provision-vcs-auth.ts', 'tools/register-member.ts', 'tools/update-member.ts']);
  });

  it('the secret set of sprint texts also has what the member registry holds, and throws when a store cannot be read', () => {
    const store = new CloudSecretStore({ detachFile: path.join(tmp, 'd5.json') });
    const agent = { encryptedPassword: encryptPassword('ssh-password-1'), encryptedEnvVars: { SOME_KEY: encryptPassword('provider-key-2') }, encryptedMemberMcpSecret: encryptPassword('access-secret-3') };
    const got = secretsOf(store, { local: () => [{ value: 'local-value-1234', mark: 'a' }], agents: () => [agent] });
    expect(got.at(-1)).toEqual({ value: creds.credential, mark: expect.stringMatching(/^device@\d/) });
    expect(got.map((s) => s.value)).toEqual(['local-value-1234', 'ssh-password-1', 'access-secret-3', 'provider-key-2', creds.credential]);
    expect(new Set(got.map((s) => s.mark)).size).toBe(5);
    expect(() => secretsOf(store, { local: () => { throw new Error('locked'); } })).toThrow('locked');
    expect(() => secretsOf(store, { agents: () => { throw new Error('registry'); } })).toThrow('registry');
  });

  it.each([['stored secrets', () => credentialSet('TEXTS_KEY', 'local-value-1234', true, 'allow'), []], ['the member registry', () => {}, [1]]] as const)('the encryption key cannot be read (%s): sprint texts get no list, at once; a snapshot goes on as before', (_n, prepare, agents) => {
    prepare();
    const list = agents.map(() => ({ encryptedPassword: encryptPassword('ssh-password-1') }));
    const store = new CloudSecretStore({ detachFile: path.join(tmp, 'd6.json') });
    const get = () => secretsOf(store, { local: localSecretsForRedaction, agents: () => list });
    const salt = path.join(process.env.APRA_FLEET_DATA_DIR!, 'salt');
    const old = fs.readFileSync(salt);
    try {
      expect(get().length).toBe(2);
      fs.writeFileSync(salt, 'partial');
      const t0 = Date.now();
      expect(get).toThrow('key');
      fs.rmSync(salt);
      expect(get).toThrow();
      // Looking makes no new key.
      expect(fs.existsSync(salt)).toBe(false);
      expect(Date.now() - t0).toBeLessThan(400);
      fs.writeFileSync(salt, 'partial');
      if (agents.length === 0) expect(beadsSecretValues(store, () => creds, localSecretValuesForRedaction)).toEqual([creds.credential]);
    } finally {
      fs.writeFileSync(salt, old);
      credentialDelete('TEXTS_KEY');
    }
    expect(get().map((s) => s.value)).toContain(creds.credential);
  });

  it('one damaged record is skipped, the others are still in the list', () => {
    const store = new CloudSecretStore({ detachFile: path.join(tmp, 'd7.json') });
    const list = [{ encryptedPassword: '00:00:00' }, { encryptedPassword: encryptPassword('ssh-password-1') }];
    expect(secretsOf(store, { agents: () => list }).map((s) => s.value)).toEqual(['ssh-password-1', creds.credential]);
  });

  it('a stored secret is told at once, and its mark changes with its value and names no part of it', () => {
    const seen: string[][] = [];
    setSecretStoredListener(() => { seen.push(localSecretsForRedaction().map((s) => s.value)); });
    try {
      credentialSet('TEXTS_SHORT', 'short-lived-value-1', false, 'allow');
      const a = localSecretsForRedaction().find((s) => s.value === 'short-lived-value-1')!;
      credentialSet('TEXTS_SHORT', 'short-lived-value-1', true, 'allow');
      const b = localSecretsForRedaction().find((s) => s.value === 'short-lived-value-1')!;
      expect(seen).toEqual([expect.arrayContaining(['short-lived-value-1']), expect.arrayContaining(['short-lived-value-1'])]);
      expect(a.mark).toMatch(/^[0-9a-f]{32}$/);
      expect(b.mark).not.toBe(a.mark);
      expect(localSecretsForRedaction().find((s) => s.value === 'short-lived-value-1')!.mark).toBe(b.mark);
    } finally {
      setSecretStoredListener(null);
      credentialDelete('TEXTS_SHORT');
    }
  });
});

describe('spill files of a truncated export', () => {
  it('deletes the exec spill file named in the marker, and nothing else', () => {
    const spill = path.join(tmp, 'fleet-local-stdout-0123abcd-0000-4000-8000-000000000000.txt');
    const other = path.join(tmp, 'keep.txt');
    fs.writeFileSync(spill, 'backlog text');
    fs.writeFileSync(other, 'x');
    removeSpillFiles([`[OUTPUT TRUNCATED -- full stdout saved to ${spill}]\n{...}`, `[OUTPUT TRUNCATED -- full stdout saved to ${other}]\n`], tmp);
    expect(fs.existsSync(spill)).toBe(false);
    expect(fs.existsSync(other)).toBe(true);
    removeSpillFiles([`[OUTPUT TRUNCATED -- full stdout saved to ${path.join(os.homedir(), 'fleet-stdout-0123abcd.txt')}]`], tmp);
  });

  it('a command stopped at its limit leaves no spill file: the error names it', async () => {
    const script = path.join(tmp, 'big.cjs');
    fs.writeFileSync(script, "process.stdout.write('x'.repeat(11 * 1024 * 1024)); setTimeout(() => {}, 60000);");
    const local = { ...agent, workFolder: os.tmpdir(), os: process.platform === 'win32' ? 'windows' : process.platform === 'darwin' ? 'macos' : 'linux' } as Agent;
    let spilled = '';
    const run = beadsMemberRunner((a) => async (...args) => {
      try { return await getStrategy(a).execCommand(...args); } catch (err: any) { spilled = err.spillFile; throw err; }
    });
    await expect(run(local, `node "${script}"`, 30_000, 8_000)).rejects.toThrow('max total time');
    expect(spilled).toContain('stdout');
    await new Promise((r) => setTimeout(r, 2_500));
    expect(fs.existsSync(spilled)).toBe(false);
  }, 30_000);

  it('a truncated export is too_large and uploads nothing', async () => {
    exportBody = `[OUTPUT TRUNCATED -- full stdout saved to ${path.join(tmp, 'fleet-stdout-0123abcd.txt')}]\n${issue('foo-a1')}`;
    const sync = makeSync();
    sync.hint(1);
    await advance(sync, 10);
    expect(cloud.reports.at(-1)!.beads).toMatchObject({ state: 'too_large' });
    expect(cloud.uploadLinks).toHaveLength(0);
  });
});

describe('beadsSeq hint path', () => {
  function startWith(fetchImpl: typeof fetch, beads: { hints: unknown[]; detects: number }, complete: boolean[]) {
    const store = new CloudSecretStore({ detachFile: path.join(tmp, 'detached.json') });
    return startCloudSecretSync({
      fetch: fetchImpl,
      openSocket: () => { throw new Error('no socket'); },
      readCredentials: () => creds,
      store,
      log: () => {},
      setTimeout: (fn, ms) => setTimeout(fn, ms),
      clearTimeout: (h) => clearTimeout(h as ReturnType<typeof setTimeout>),
      setInterval: (fn, ms) => setInterval(fn, ms),
      clearInterval: (h) => clearInterval(h as ReturnType<typeof setInterval>),
      random: () => 0,
      channels: [],
      beads: { hint: (s) => beads.hints.push(s), detect: () => { beads.detects++; }, stop: () => {}, idle: async () => {} },
      onSecretsComplete: (v) => complete.push(v),
    });
  }

  it('a credential change makes the secrets incomplete before the new pull answers', async () => {
    const beads = { hints: [] as unknown[], detects: 0 };
    const complete: boolean[] = [];
    let cred = creds.credential;
    let release: (() => void) | null = null;
    const store = new CloudSecretStore({ detachFile: path.join(tmp, 'detached2.json') });
    const handle = startCloudSecretSync({
      fetch: (async (_u: string, init: RequestInit) => {
        const auth = (init.headers as Record<string, string>).Authorization;
        if (auth !== `Bearer ${creds.credential}`) await new Promise<void>((r) => { release = r; });
        return new Response(JSON.stringify({ changeSeq: 1, secrets: [] }), { status: 200 });
      }) as typeof fetch,
      openSocket: () => { throw new Error('no socket'); },
      readCredentials: () => ({ ...creds, credential: cred }),
      store,
      log: () => {},
      setTimeout: (fn, ms) => setTimeout(fn, ms),
      clearTimeout: (h) => clearTimeout(h as ReturnType<typeof setTimeout>),
      setInterval: (fn, ms) => setInterval(fn, ms),
      clearInterval: (h) => clearInterval(h as ReturnType<typeof setInterval>),
      random: () => 0,
      channels: [],
      beads: { hint: () => {}, detect: () => { beads.detects++; }, stop: () => {}, idle: async () => {} },
      onSecretsComplete: (v) => complete.push(v),
    });
    try {
      await handle.firstPull;
      expect(complete.at(-1)).toBe(true);
      cred = 'NEW-CRED';
      const p = handle.pull();
      for (let i = 0; i < 50 && !release; i++) await new Promise((r) => setTimeout(r, 5));
      expect(release).not.toBeNull();
      expect(complete.at(-1)).toBe(false);
      release!();
      await p;
      expect(complete.at(-1)).toBe(true);
    } finally {
      handle.stop();
      setActiveCloudSecretStore(null);
    }
  });

  it('a pull that fails on the network keeps complete values complete (nothing changed)', async () => {
    const beads = { hints: [] as unknown[], detects: 0 };
    const complete: boolean[] = [];
    let fail = false;
    const handle = startWith((async () => {
      if (fail) throw new Error('network');
      return new Response(JSON.stringify({ changeSeq: 1, secrets: [] }), { status: 200 });
    }) as typeof fetch, beads, complete);
    try {
      await handle.firstPull;
      fail = true;
      await handle.pull();
      expect(complete).toEqual([true, true]);
    } finally {
      handle.stop();
      setActiveCloudSecretStore(null);
    }
  });

  it('fail closed: a cloud value that cannot be fetched keeps the secrets incomplete and runs no beads detection', async () => {
    const beads = { hints: [] as unknown[], detects: 0 };
    const complete: boolean[] = [];
    const manifest = { changeSeq: 1, secrets: [{ id: 's1', name: 'X', kind: 'static', valueVersion: 1, expiresAt: null, updatedAt: 1, networkPolicy: 'allow', deviceLinked: true }] };
    const handle = startWith((async (u: string) => (String(u).endsWith('/value') ? new Response('{}', { status: 500 }) : new Response(JSON.stringify(manifest), { status: 200 }))) as typeof fetch, beads, complete);
    try {
      await handle.firstPull;
      expect(complete).toEqual([false]);
      expect(beads.detects).toBe(0);
    } finally {
      handle.stop();
      setActiveCloudSecretStore(null);
    }
  });

  it('fail closed: complete values go incomplete when a pull adds an entry whose value cannot be fetched', async () => {
    const beads = { hints: [] as unknown[], detects: 0 };
    const complete: boolean[] = [];
    const entry = { id: 's2', name: 'Y', kind: 'static', valueVersion: 1, expiresAt: null, updatedAt: 2, networkPolicy: 'allow', deviceLinked: true };
    let manifest: { changeSeq: number; secrets: unknown[] } = { changeSeq: 1, secrets: [] };
    const handle = startWith((async (u: string) => (String(u).endsWith('/value') ? new Response('{}', { status: 500 }) : new Response(JSON.stringify(manifest), { status: 200 }))) as typeof fetch, beads, complete);
    try {
      await handle.firstPull;
      expect(complete).toEqual([true]);
      const detectsBefore = beads.detects;
      manifest = { changeSeq: 2, secrets: [entry] };
      await handle.pull();
      expect(complete.at(-1)).toBe(false);
      expect(beads.detects).toBe(detectsBefore);
    } finally {
      handle.stop();
      setActiveCloudSecretStore(null);
    }
  });

  it('the first detection runs only after every cloud value arrived', async () => {
    const beads = { hints: [] as unknown[], detects: 0 };
    const complete: boolean[] = [];
    let valueFetched = false;
    let detectAfterValue: boolean | null = null;
    const manifest = { changeSeq: 1, secrets: [{ id: 's1', name: 'X', kind: 'static', valueVersion: 1, expiresAt: null, updatedAt: 1, networkPolicy: 'allow', deviceLinked: true }] };
    const handle = startWith((async (u: string) => {
      if (String(u).endsWith('/value')) { valueFetched = true; return new Response(JSON.stringify({ kind: 'static', value: 'v-123456789', valueVersion: 1 }), { status: 200 }); }
      return new Response(JSON.stringify(manifest), { status: 200 });
    }) as typeof fetch, { hints: beads.hints, get detects() { return beads.detects; }, set detects(n) { if (detectAfterValue === null) detectAfterValue = valueFetched; beads.detects = n; } }, complete);
    try {
      await handle.firstPull;
      expect(complete).toEqual([true]);
      expect(beads.detects).toBe(1);
      expect(detectAfterValue).toBe(true);
    } finally {
      handle.stop();
      setActiveCloudSecretStore(null);
    }
  });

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

// ------------------------------------------------------------------ sprints

/** The real check over a temp lock folder, a fake supervisor and a fake registry. */
function sprints(members: Agent[] = [agent]) {
  const lockDir = path.join(tmp, 'locks');
  const state = { members, up: null as null | { sprintId?: string; live: boolean; status?: string | null; childPid?: number | null; members?: string[] }[], down: false, liveness: null as SupervisorLiveness | null, alive: new Set([4242]), booted: 0, commandLine: 'node bin/cli.mjs' as string | null, probes: 0 };
  const deps: CloneUseDeps = {
    listAgents: () => state.members, lockDir: () => lockDir, isPidAlive: (pid) => state.alive.has(pid), bootedAt: () => state.booted, now: () => Date.now(),
    commandLine: async () => { state.probes++; return state.commandLine; },
    supervisor: () => state.liveness ?? (state.up ? { state: 'up', file: 'x', pid: 1, port: 8787, updatedAt: '', ageMs: 0 } : { state: 'never-started', file: 'x' }),
    fetch: (async () => { if (state.down) throw new Error('ECONNREFUSED'); return new Response(JSON.stringify({ sprints: state.up })); }) as typeof fetch,
  };
  const lock = (name: string, pid = 4242) => { fs.mkdirSync(lockDir, { recursive: true }); fs.writeFileSync(path.join(lockDir, name), String(pid)); return path.join(lockDir, name); };
  return { state, deps, lock, lockDir, check: createCloneUseCheck(deps) };
}
const age = (file: string, ms: number) => fs.utimesSync(file, new Date(Date.now() - ms), new Date(Date.now() - ms));
const exports_ = () => commands.filter((c) => c === BEADS_COMMANDS.export).length;
const answered = () => {
  cloud.projects = [project({ setup: { mode: 'checkout', requestedAt: 2000, state: 'ready' } })];
  writeBeadsState(stateFile, { version: 1, binding: { deviceId: 'dev-1', workspaceId: 'ws1' }, projects: { p1: { generation: 1, setupDoneFor: 2000, seenRequestedAt: 2000, handledRefreshSeq: 0, state: 'ready' } } });
};

describe('a clone that a sprint uses', () => {
  const LOCK = 'feat_x__backlog+oak.lock';

  it.each<[string, (s: CloudBeadsSync) => void]>([
    ['the periodic pull, a stale_generation answer (detect)', (s) => s.detect()],
    ['a beads marker (hint)', (s) => { cloud.beadsSeq = 9; s.hint(9); }],
  ])('%s: no bd command, no report', async (_n, trigger) => {
    answered();
    const u = sprints();
    u.lock(LOCK);
    const sync = makeSync({ cloneUse: u.check });
    trigger(sync);
    await advance(sync, 10 * 60_000);
    expect(commands).toEqual([]);
    expect(cloud.reports).toEqual([]);
    expect(logs.filter((l) => l.includes('a sprint uses the backlog clone'))).toHaveLength(1);
    sync.stop();
  });

  it('a queued setup held by a sprint is not made up for: it runs from its start at the next pull', async () => {
    const u = sprints();
    const file = u.lock(LOCK);
    const sync = makeSync({ cloneUse: u.check });
    sync.detect();
    await advance(sync, 5 * 60_000);
    expect([commands, cloud.reports]).toEqual([[], []]);
    fs.rmSync(file);
    await advance(sync, 20 * 60_000);
    expect([commands, cloud.reports]).toEqual([[], []]);
    sync.detect();
    await advance(sync, 10);
    expect(cloud.reports.map((r) => (r.beads as Record<string, unknown>).state)).toEqual(['checking-tools', 'pulling', 'uploading', 'ready']);
    sync.stop();
  });

  it('a sprint that starts between two commands stops the next one', async () => {
    answered();
    const u = sprints();
    const sync = makeSync({
      cloneUse: u.check,
      runOnMember: async (a: Agent, command: string) => { const r = await defaultRun(a, command); if (command === BEADS_COMMANDS.pull) u.lock(LOCK); return r; },
    });
    sync.detect();
    await advance(sync, 10);
    expect(commands).toEqual([BEADS_COMMANDS.version, BEADS_COMMANDS.pull]);
    sync.stop();
  });

  it('of two clones only the one in use waits', async () => {
    const other = { ...agent, id: 'local-2', friendlyName: 'second', workFolder: '/work/second', cloudMember: { id: 'm-two', deviceId: 'dev-1' } } as Agent;
    cloud.projects = [project(), project({ projectId: 'p2', supervisorMemberId: 'm-two' })];
    const u = sprints([agent, other]);
    // The supervisor lists the sprint whose process holds the lock: only its members' clones wait.
    u.lock(LOCK);
    u.state.up = [{ sprintId: 's1', live: true, childPid: 4242, members: ['backlog', 'oak'] }];
    const ran: string[] = [];
    const sync = makeSync({ cloneUse: u.check, listAgents: () => [agent, other], runOnMember: async (a: Agent, command: string) => { ran.push(a.id); return defaultRun(a, command); } });
    sync.detect();
    await advance(sync, 10);
    expect([...new Set(ran)]).toEqual(['local-2']);
    sync.stop();
  });
});

describe('after a sprint', () => {
  it('nothing is made up for: no command until the next periodic pull, which pulls and exports', async () => {
    answered();
    const u = sprints();
    const file = u.lock('feat_x__backlog+oak.lock');
    const sync = makeSync({ cloneUse: u.check });
    sync.detect();
    await advance(sync, 5 * 60_000);
    fs.rmSync(file);
    await advance(sync, 24 * 60 * 60_000);
    expect(commands).toEqual([]);
    expect(timers).toEqual([]);
    sync.detect();
    await advance(sync, 10);
    expect(commands).toEqual([BEADS_COMMANDS.version, BEADS_COMMANDS.pull, BEADS_COMMANDS.export, BEADS_COMMANDS.tip]);
    sync.stop();
  });
});

describe('the time limit of an export', () => {
  it('is a total limit of 60 seconds for the export only; a pull is never cut short', async () => {
    answered();
    const limits = new Map<string, number | undefined>();
    const sync = makeSync({ runOnMember: async (a: Agent, command: string, _t: number, max?: number) => { limits.set(command, max); return defaultRun(a, command); } });
    sync.detect();
    await advance(sync, 10);
    expect(limits.get(BEADS_COMMANDS.export)).toBe(60_000);
    expect(limits.get(BEADS_COMMANDS.pull)).toBeUndefined();
    const passed: unknown[][] = [];
    const run = beadsMemberRunner(() => async (...args: unknown[]) => { passed.push(args.slice(1)); return { code: 0, stdout: '', stderr: '' }; });
    await run(agent, 'bd export', 1000, 60_000);
    await run(agent, 'bd dolt pull', 1000);
    expect(passed).toEqual([[1000, 60_000], [1000]]);
    // The command says its process id, so that the limit can end it over SSH too.
    const sent: string[] = [];
    const wrapped = beadsMemberRunner(() => async (command: string) => { sent.push(command); return { code: 0, stdout: '', stderr: '' }; });
    await wrapped(agent, 'bd export', 1000, 60_000);
    await wrapped(agent, 'bd dolt pull', 1000);
    expect([sent[0].includes('FLEET_PID:'), sent[1].includes('FLEET_PID:')]).toEqual([true, false]);
  });

  it('the line with the process id is not part of the export', async () => {
    const local = { ...agent, workFolder: tmp, os: process.platform === 'win32' ? 'windows' : process.platform === 'darwin' ? 'macos' : 'linux' } as Agent;
    const run = beadsMemberRunner((a) => getStrategy(a).execCommand.bind(getStrategy(a)));
    const r = await run(local, 'echo exported', 30_000, 30_000);
    expect([r.code, r.stdout.trim()]).toEqual([0, 'exported']);
  });
});

describe('whether a sprint uses a clone', () => {
  it('a lock of a live sprint that names any member of the same folder', async () => {
    const same = { ...agent, id: 'local-9', friendlyName: 'doer one', workFolder: '/work/backlog/' } as Agent;
    for (const name of ['feat__a__doer_one.lock', 'b__x+local-9.lock', 'b__backlog.lock']) {
      const u = sprints([agent, same]);
      fs.rmSync(u.lockDir, { recursive: true, force: true });
      expect(await u.check(agent)).toBe('free');
      u.lock(name);
      expect(await u.check(agent), name).toBe('in-use');
    }
    const u = sprints();
    fs.rmSync(u.lockDir, { recursive: true, force: true });
    u.lock('b__oak.lock');
    u.lock('backlog__elm.lock');
    u.state.up = [{ sprintId: 's1', live: true, childPid: 4242, members: ['oak'] }];
    expect(await u.check(agent)).toBe('free');
    // A sprint the supervisor does not list (command line) may name this member in its role map only.
    u.state.up = [];
    expect(await u.check(agent)).toBe('in-use');
  });

  it('an entry of a lock directory counts as a lock does', async () => {
    const u = sprints();
    fs.mkdirSync(path.join(u.lockDir, 'feat__a__backlog+oak.lock.d'), { recursive: true });
    expect(await u.check(agent)).toBe('free');
    const dead = u.lock(path.join('feat__a__backlog+oak.lock.d', '1-999'), 999);
    expect(await u.check(agent)).toBe('free');
    u.lock(path.join('feat__a__backlog+oak.lock.d', '2-4242'));
    expect(await u.check(agent)).toBe('in-use');
    fs.rmSync(dead);
    // Listed by the supervisor: only the clones of its members are in use.
    u.state.up = [{ sprintId: 's1', live: true, childPid: 4242, members: ['oak'] }];
    expect(await u.check(agent)).toBe('in-use');
    fs.renameSync(path.join(u.lockDir, 'feat__a__backlog+oak.lock.d'), path.join(u.lockDir, 'feat__a__oak.lock.d'));
    expect(await u.check(agent)).toBe('free');
  });

  it('the readers understand what the engine writes', () => {
    const u = sprints();
    const lock = acquireSprintLock({ branch: 'feat/a', members: ['oak'], pid: 4242, lockDir: u.lockDir });
    const found = listSprintLocks(u.lockDir, (d) => fs.readdirSync(d), (err) => { throw err; });
    expect(found).toEqual([
      { key: 'feat_a__oak', lockFile: path.join(u.lockDir, 'feat_a__oak.lock'), pid: null },
      { key: 'feat_a__oak', lockFile: lock.path, pid: 4242 },
    ]);
    lock.release();
  });

  it('the two lock files of one engine: its process is asked about once', async () => {
    const u = sprints();
    const lock = acquireSprintLock({ branch: 'feat/x', members: ['backlog'], pid: 4242, lockDir: u.lockDir });
    expect(await u.check(agent)).toBe('in-use');
    expect(u.state.probes).toBe(1);
    lock.release();

    const reused = sprints();
    acquireSprintLock({ branch: 'feat/x', members: ['backlog'], pid: 4242, lockDir: reused.lockDir });
    reused.state.commandLine = 'C:/Windows/notepad.exe';
    expect(await reused.check(agent)).toBe('free');
    expect(reused.state.probes).toBe(1);
  });

  it('a lock directory that is gone when it is listed: free', async () => {
    const u = sprints();
    fs.mkdirSync(u.lockDir, { recursive: true });
    fs.symlinkSync(path.join(u.lockDir, 'gone'), path.join(u.lockDir, 'b__backlog.lock.d'), 'junction');
    expect(await u.check(agent)).toBe('free');
  });

  it('a lock directory that cannot be listed: unknown', async () => {
    const u = sprints();
    u.lock('b__backlog.lock.d');
    expect(await u.check(agent)).toBe('unknown');
  });

  it('left behind locks do not count: a dead process, one from before the start of the computer, an old empty file', async () => {
    const u = sprints();
    const file = u.lock('b__backlog.lock', 999);
    expect(await u.check(agent)).toBe('free');
    u.lock('b__backlog.lock');
    u.state.booted = Date.now() + 60_000;
    expect(await u.check(agent)).toBe('free');
    u.state.booted = 0;
    fs.writeFileSync(file, '');
    expect(await u.check(agent)).toBe('unknown');
    age(file, 2 * LEFT_BEHIND_MS);
    expect(await u.check(agent)).toBe('free');
  });

  it('the supervisor: a live sprint with the member; not running is no sprint; unreadable is unknown', async () => {
    const u = sprints();
    u.state.up = [{ live: false, status: 'succeeded', members: ['backlog'] }, { live: true, members: ['oak'] }];
    expect(await u.check(agent)).toBe('free');
    u.state.up.push({ live: true, members: ['backlog'] });
    expect(await u.check(agent)).toBe('in-use');
    u.state.up = [{ live: true }];
    expect(await u.check(agent)).toBe('unknown');
    u.state.down = true;
    expect(await u.check(agent)).toBe('unknown');
    u.state.liveness = { state: 'down', file: 'x', pid: 1, updatedAt: '', ageMs: 0, reason: 'pid-dead' };
    expect(await u.check(agent)).toBe('free');
    const record = path.join(tmp, 'supervisor.json');
    fs.writeFileSync(record, '{');
    u.state.liveness = { state: 'unreadable', file: record, reason: 'x' };
    expect(await u.check(agent)).toBe('unknown');
    age(record, 2 * LEFT_BEHIND_MS);
    expect(await u.check(agent)).toBe('free');
  });

  it('the rows of the real supervisor: no port yet, ended, live, a dead process', async () => {
    const ledger = createLedger({ filePath: path.join(tmp, 'ledger.json') });
    await ledger.start();
    let port: number | undefined;
    let terminal: object | null = null;
    const api = createSprintController({
      ledger, history: { forSprint: () => [] }, spawner: { spawnSprint: () => { throw new Error('not here'); } }, listMembers: () => ({}), getBacklog: () => ({}),
      resolvePort: () => port, hasTerminalState: () => terminal,
    });
    const u = sprints();
    const check = createCloneUseCheck({ ...u.deps, fetch: (async () => new Response(JSON.stringify(await api.listSprints()))) as typeof fetch });
    u.state.up = [];
    await ledger.claim('b', { members: ['backlog'], issueRoots: ['foo-1'], childPid: 4242 });
    // After a restart of the supervisor: running, listed as not live and without a status.
    expect((await api.listSprints()).sprints[0]).toMatchObject({ live: false, status: null, childPid: 4242 });
    expect(await check(agent)).toBe('in-use');
    port = 9100;
    expect((await api.listSprints()).sprints[0]).toMatchObject({ live: true });
    expect(await check(agent)).toBe('in-use');
    terminal = { status: 'succeeded' };
    expect(await check(agent)).toBe('free');
    terminal = null;
    port = undefined;
    u.state.alive.clear();
    expect(await check(agent)).toBe('free');
    await ledger.release('b');
    let later = 0;
    const bounded = createCloneUseCheck({ ...u.deps, now: () => Date.now() + later, fetch: (async () => new Response(JSON.stringify(await api.listSprints()))) as typeof fetch });
    await ledger.claim('c', { members: ['backlog'], issueRoots: ['foo-2'] });
    expect(await bounded(agent)).toBe('in-use');
    later = RESERVATION_ALONE_MS + 1;
    expect(await bounded(agent)).toBe('free');
  });

  it('unreadable lock folder or registry: unknown, and nothing runs until it can be told', async () => {
    answered();
    const u = sprints();
    fs.writeFileSync(u.lockDir, 'not a folder');
    expect(await u.check(agent)).toBe('unknown');
    const sync = makeSync({ cloneUse: u.check });
    sync.detect();
    await advance(sync, 60 * 60_000);
    expect(commands).toEqual([]);
    fs.rmSync(u.lockDir);
    sync.detect();
    await advance(sync, 5 * 60_000);
    expect(exports_()).toBe(1);
    expect(await createCloneUseCheck({ ...u.deps, listAgents: () => { throw new Error('x'); } })(agent)).toBe('unknown');
  });

  it.each<[string | null, string]>([
    ['node bin/cli.mjs --members backlog', 'in-use'],
    ['apra-fleet workflow fleet-sprint', 'in-use'],
    [null, 'in-use'],
    ['C:/Windows/notepad.exe', 'free'],
  ])('a lock whose live process runs %s: %s', async (commandLine, expected) => {
    const u = sprints();
    u.lock('b__backlog.lock');
    u.state.commandLine = commandLine;
    expect(await u.check(agent)).toBe(expected);
  });

  it('the process of a sprint that the supervisor lists is not looked at', async () => {
    const u = sprints();
    u.lock('b__backlog.lock');
    u.state.up = [{ sprintId: 's1', live: true, childPid: 4242, members: ['backlog'] }];
    u.state.commandLine = 'C:/Windows/notepad.exe';
    expect(await u.check(agent)).toBe('in-use');
    expect(u.state.probes).toBe(0);
  });

  it('the process of another lock is looked at once in half an hour, and again after it died', async () => {
    const u = sprints();
    u.lock('b__backlog.lock');
    let later = 0;
    const check = createCloneUseCheck({ ...u.deps, now: () => Date.now() + later });
    for (let i = 0; i < 29; i++) { later = i * 60_000; expect(await check(agent)).toBe('in-use'); }
    expect(u.state.probes).toBe(1);
    later = 31 * 60_000;
    await check(agent);
    expect(u.state.probes).toBe(2);
    u.state.alive.clear();
    expect(await check(agent)).toBe('free');
    u.state.alive.add(4242);
    await check(agent);
    expect(u.state.probes).toBe(3);
  });

  it('the real command line reader: this process, and null for a dead or invalid pid', async () => {
    expect((await readCommandLine(process.pid))!.toLowerCase()).toContain('node');
    expect(await readCommandLine(2147483646)).toBeNull();
    expect(await readCommandLine(-1)).toBeNull();
  }, 40_000);

  it('one network share in two spellings is one clone', async () => {
    const one = { ...agent, id: 'l1', friendlyName: 'one', workFolder: '\\\\Nas\\Work\\Shop' } as Agent;
    const two = { ...agent, id: 'l2', friendlyName: 'two', workFolder: '//nas/work/shop/' } as Agent;
    const u = sprints([one, two]);
    u.lock('b__two.lock');
    expect(await u.check(one)).toBe('in-use');
  });

  it('a reservation counts, for a day at most when nothing else shows the sprint', async () => {
    const member = { ...agent, reservedBy: 'run-1' } as Agent;
    const u = sprints([member]);
    let later = 0;
    const check = createCloneUseCheck({ ...u.deps, now: () => Date.now() + later });
    expect(await check(member)).toBe('in-use');
    later = RESERVATION_ALONE_MS + 1;
    expect(await check(member)).toBe('free');
    member.reservedBy = 'run-2';
    expect(await check(member)).toBe('in-use');
  });
});

describe('a reservation that the supervisor does not list', () => {
  const oak = { ...agent, id: 'local-oak', friendlyName: 'oak', workFolder: '/work/oak', reservedBy: 'run-1' } as Agent;
  const other = { ...agent, id: 'local-elm', friendlyName: 'elm', workFolder: '/work/elm', unreservable: true } as Agent;
  const backlog = { ...agent, unreservable: true } as Agent;

  it('holds its member and the backlog clone, no other', async () => {
    const u = sprints([backlog, oak, other]);
    u.state.up = [];
    const check = createCloneUseCheck({ ...u.deps, fetch: (async (url: string) => new Response(JSON.stringify(url.endsWith('/api/health') ? { backlogMember: { name: 'backlog' } } : { sprints: [] }))) as unknown as typeof fetch });
    expect(await check(oak)).toBe('in-use');
    expect(await check(backlog)).toBe('in-use');
    expect(await check(other)).toBe('free');
  });
});

describe('the backlog member of the supervisor, which no sprint names', () => {
  /** The real launch, ledger, routes and engine lock; only the spawned process and bd are fakes. */
  async function supervised(unreservable: boolean) {
    const oak = { ...agent, id: 'local-oak', friendlyName: 'oak', workFolder: '/work/oak', cloudMember: undefined } as Agent;
    const u = sprints([{ ...agent, unreservable } as Agent, oak]);
    const ledger = createLedger({ filePath: path.join(tmp, 'ledger.json') });
    await ledger.start();
    const history = createHistory({ filePath: path.join(tmp, 'history.jsonl') });
    await history.start();
    const backlogMember = { get: () => ({ status: 'ready', reason: null, member: { name: 'backlog' } }) };
    const ended = new Set<string>();
    const spawned: { pid: number; branch: string; members: string; roleMap: Record<string, string[]> }[] = [];
    let pid = 5000;
    const api = createSprintController({
      ledger, history, backlogMember, getBacklog: () => ({}),
      listMembers: () => ({ members: [{ name: 'backlog', unreservable: true }, { name: 'oak' }, { name: 'elm' }] }),
      spawner: {
        spawnSprint: async (o: any) => { spawned.push({ ...o, pid: ++pid }); return { pid, logPath: 'x' }; },
        getLiveEntry: () => ({ port: 9100 }),
      },
      hasTerminalState: (id: string) => (ended.has(id) ? { status: 'succeeded' } : null),
    });
    const supervisor = createSupervisor({ backlogMember, logger: { log() {}, warn() {}, error() {} } });
    registerSprintRoutes(supervisor, api);
    u.state.up = [];
    const fetchImpl = (async (url: string) => {
      const res = { statusCode: 0, body: '', headersSent: false, writeHead(st: number) { this.statusCode = st; this.headersSent = true; }, setHeader() {}, end(b: string) { this.body = b; } };
      await supervisor.handleRequest({ method: 'GET', url: new URL(url).pathname, headers: { host: '127.0.0.1:8787' }, on() { return this; } }, res);
      return new Response(res.body, { status: res.statusCode });
    }) as unknown as typeof fetch;
    const check = createCloneUseCheck({ ...u.deps, fetch: fetchImpl });
    const launch = async (member: string, issue: string) => {
      const r = await api.launch({ issue, members: [member], branch: `feat/${issue}`, base: 'main' });
      const child = spawned.at(-1)!;
      u.state.alive.add(child.pid);
      const lock = acquireSprintLock({ branch: child.branch, members: child.members.split(','), pid: child.pid, lockDir: u.lockDir });
      return {
        child,
        end: async () => { lock.release(); ended.add(r.sprintId); u.state.alive.delete(child.pid); await ledger.release(r.sprintId); },
      };
    };
    return { check, launch };
  }

  it.each([true, false])('sprint live: no bd command in its clone for any trigger; one ends while another runs: none; the last ends: the next pull (flag %s)', async (unreservable) => {
    answered();
    const { check, launch } = await supervised(unreservable);
    const a = await launch('oak', 'foo-1');
    // As the engine gets it: the backlog member in the role map, not in --members.
    expect([a.child.roleMap.backlog, a.child.members]).toEqual([['backlog'], 'oak']);
    const sync = makeSync({ cloneUse: check });
    sync.detect();
    await advance(sync, 5 * 60_000);
    cloud.beadsSeq = 9;
    sync.hint(9);
    await advance(sync, 5 * 60_000);
    expect(commands).toEqual([]);
    const b = await launch('elm', 'foo-2');
    await a.end();
    sync.detect();
    await advance(sync, 30 * 60_000);
    expect(commands).toEqual([]);
    await b.end();
    await advance(sync, 30 * 60_000);
    expect(commands).toEqual([]);
    sync.detect();
    await advance(sync, 10);
    expect(exports_()).toBe(1);
    expect(timers).toEqual([]);
    sync.stop();
  });

});

describe('the supervisor\'s health answer, for a sprint that does not name the clone', () => {
  it.each<[string, () => Response, string]>([
    ['can not be read', () => new Response('x', { status: 500 }), 'in-use'],
    ['names no backlog member yet', () => new Response(JSON.stringify({ backlogMember: { name: null } })), 'in-use'],
    ['names this clone', () => new Response(JSON.stringify({ backlogMember: { name: 'backlog' } })), 'in-use'],
    ['names another', () => new Response(JSON.stringify({ backlogMember: { name: 'oak' } })), 'free'],
    ['has no backlog member field', () => new Response('{}'), 'free'],
  ])('%s: %s', async (_n, health, expected) => {
    const u = sprints();
    u.lock('b__elm.lock');
    u.state.up = [];
    const rows = [{ sprintId: 's1', live: true, childPid: 4242, members: ['elm'] }];
    const check = createCloneUseCheck({ ...u.deps, fetch: (async (url: string) => (url.endsWith('/api/health') ? health() : new Response(JSON.stringify({ sprints: rows })))) as unknown as typeof fetch });
    expect(await check(agent)).toBe(expected);
  });
});

describe('an export stopped at its limit', () => {
  it('is recognised from what the real runner says when it stops a command', async () => {
    answered();
    const local = { ...agent, workFolder: os.tmpdir(), os: process.platform === 'win32' ? 'windows' : process.platform === 'darwin' ? 'macos' : 'linux' } as Agent;
    const run = beadsMemberRunner((a) => getStrategy(a).execCommand.bind(getStrategy(a)));
    const sync = makeSync({
      // A real command that outlasts a real limit stands in for the export.
      runOnMember: async (a: Agent, command: string) => (command === BEADS_COMMANDS.export ? run(local, 'sleep 20', 30_000, 1_000) : defaultRun(a, command)),
    });
    sync.detect();
    await advance(sync, 10);
    expect(logs.filter((l) => l.includes('did not finish within 60 seconds and was stopped'))).toHaveLength(1);
    sync.stop();
  }, 30_000);


  it('is logged once a time and tried again after pauses that double, not every minute', async () => {
    answered();
    const stoppedAt: number[] = [];
    let slow = true;
    const sync = makeSync({
      runOnMember: async (a: Agent, command: string) => {
        if (command === BEADS_COMMANDS.export && slow) { commands.push(command); stoppedAt.push(clock); throw new Error('Command exceeded max total time of 60000ms'); }
        return defaultRun(a, command);
      },
    });
    // Asked every minute: no timer of its own tries again.
    const periodic = async (minutes: number) => { for (let m = 0; m < minutes; m += 1) { sync.detect(); await advance(sync, 60_000); } };
    await periodic(120);
    expect(stoppedAt.map((t, i) => (i ? Math.round((t - stoppedAt[i - 1]) / 60_000) : 0)).slice(1, 4)).toEqual([5, 10, 20]);
    expect(stoppedAt.length).toBeLessThan(8);
    expect(logs.filter((l) => l.includes('did not finish within 60 seconds and was stopped'))).toHaveLength(stoppedAt.length);
    expect(cloud.reports.at(-1)!.beads).toMatchObject({ state: 'upload_failed' });
    slow = false;
    await periodic(6 * 60);
    expect(cloud.reports.at(-1)!.beads).toMatchObject({ state: 'ready' });
    sync.stop();
  });
});

// ------------------------------------------------------------------ supervisor export

describe("the supervisor's backlog export (cloud outbox)", () => {
  const header = (over: Record<string, unknown> = {}) => ({ workFolder: '/work/backlog', member: 'backlog', exportedAt: '2026-12-01T10:00:00.000Z', checkedAt: '2026-12-01T09:59:58.000Z', remoteTip: 'feedfacefeedfacefeedfacefeedfacefeedface', bdVersion: '1.3.4', issuePrefix: 'foo', ...over });
  const fileText = () => [JSON.stringify({ _type: 'fleet-backlog-export', schema: 1, ...header() }), issue('foo-f1'), issue('bar-z1')].join('\n');

  it('a supervised project is read from the export: no bd command, no clone-use check, header values uploaded', async () => {
    const asked: boolean[] = [];
    let cloneChecks = 0;
    const sync = makeSync({
      supervisedBacklog: async (_a: Agent, o: { refresh: boolean }) => { asked.push(o.refresh); return { header: header(), text: fileText() }; },
      cloneUse: async () => { cloneChecks++; return 'in-use'; },
    });
    sync.hint(1);
    await advance(sync, 10);
    expect(commands).toEqual([]);
    expect(cloneChecks).toBe(0);
    expect(asked).toEqual([true]);
    expect(cloud.reports.map((r) => (r.beads as Record<string, unknown>).state)).toEqual(['checking-tools', 'pulling', 'uploading', 'ready']);
    expect(cloud.uploadLinks[0]).toMatchObject({ remoteTip: header().remoteTip, exportedAt: header().exportedAt, bdVersion: '1.3.4', prefix: 'foo', issueCount: 1 });
    expect(cloud.reports.at(-1)!.beads).toMatchObject({ checkedAt: Date.parse(header().checkedAt) });
    expect(JSON.parse(cloud.puts[0].text).issues.map((i: { id: string }) => i.id)).toEqual(['foo-f1']);
  });

  it('a project without a supervisor export: today\'s path (bd in the clone, held back while a sprint uses it)', async () => {
    const sync = makeSync({ supervisedBacklog: async () => null, cloneUse: async () => 'in-use' });
    sync.hint(1);
    await advance(sync, 10);
    expect(cloud.uploadLinks).toHaveLength(0);
    expect(logs.some((l) => l.includes('a sprint uses the backlog clone'))).toBe(true);
    const free = makeSync({ supervisedBacklog: async () => null });
    free.hint(2);
    await advance(free, 10);
    expect(commands).toContain(BEADS_COMMANDS.export);
  });

  it('a prefix unknown to the cloud is read from the header and sent', async () => {
    cloud.projects = [project({ prefix: null })];
    const sync = makeSync({ supervisedBacklog: async () => ({ header: header(), text: fileText() }) });
    sync.hint(1);
    await advance(sync, 10);
    expect(commands).toEqual([]);
    expect(cloud.reports.some((r) => (r.beads as Record<string, unknown>).prefix === 'foo')).toBe(true);
    expect(cloud.puts).toHaveLength(1);
  });

  it('an export holding nothing of the project\'s prefix is not used: today\'s bd path, logged once', async () => {
    cloud.projects = [project({ prefix: 'baz' })];
    const otherText = [JSON.stringify({ _type: 'fleet-backlog-export', schema: 1, ...header() }), issue('foo-f1')].join('\n');
    const sync = makeSync({ supervisedBacklog: async () => ({ header: header(), text: otherText }) });
    sync.hint(1);
    await advance(sync, 10);
    expect(commands).toContain(BEADS_COMMANDS.export);
    expect(logs.filter((l) => l.includes('holds no issue with the project\'s prefix'))).toHaveLength(1);
  });

  it('an export whose bd prefix differs but that holds the project\'s issues is used', async () => {
    cloud.projects = [project({ prefix: 'bar' })];
    const sync = makeSync({ supervisedBacklog: async () => ({ header: header(), text: fileText() }) });
    sync.hint(1);
    await advance(sync, 10);
    expect(commands).toEqual([]);
    expect(JSON.parse(cloud.puts[0].text).issues.map((i: { id: string }) => i.id)).toEqual(['bar-z1']);
  });

  it('a bd version off the pin in the header is a tool_version_mismatch', async () => {
    const sync = makeSync({ supervisedBacklog: async () => ({ header: header({ bdVersion: '1.2.0' }), text: fileText() }) });
    sync.hint(1);
    await advance(sync, 10);
    expect((cloud.reports.at(-1)!.beads as Record<string, unknown>).state).toBe('tool_version_mismatch');
    expect(cloud.puts).toHaveLength(0);
  });

  it('a new export file starts a pass for the supervised project only, without asking the supervisor or reading the list', async () => {
    cloud.projects = [project({ setup: { mode: 'checkout', requestedAt: 2000, state: 'ready' } })];
    writeBeadsState(stateFile, { version: 1, binding: { deviceId: 'dev-1', workspaceId: 'ws1' }, projects: { p1: { generation: 1, setupDoneFor: 2000, seenRequestedAt: 2000, handledRefreshSeq: 0, state: 'ready' } } });
    let text = fileText();
    const asked: boolean[] = [];
    const sync = makeSync({ supervisedBacklog: async (_a: Agent, o: { refresh: boolean }) => { asked.push(o.refresh); return { header: header(), text }; } });
    sync.hint(1);
    await advance(sync, 10);
    expect(cloud.puts).toHaveLength(1);
    const reads = cloud.beadsReads;
    text = [JSON.stringify({ _type: 'fleet-backlog-export', schema: 1, ...header() }), issue('foo-f1'), issue('foo-f2')].join('\n');
    await advance(sync, 120_000);
    await sync.exportFile();
    await sync.idle();
    expect(cloud.beadsReads).toBe(reads);
    expect(asked).toEqual([true, false]);
    expect(cloud.puts).toHaveLength(2);
    expect(commands).toEqual([]);
  });

  it('a new export file inside the upload interval is held and sent when it ends, with no further pass', async () => {
    cloud.projects = [project({ setup: { mode: 'checkout', requestedAt: 2000, state: 'ready' } })];
    writeBeadsState(stateFile, { version: 1, binding: { deviceId: 'dev-1', workspaceId: 'ws1' }, projects: { p1: { generation: 1, setupDoneFor: 2000, seenRequestedAt: 2000, handledRefreshSeq: 0, state: 'ready' } } });
    let text = fileText();
    const sync = makeSync({ supervisedBacklog: async () => ({ header: header(), text }) });
    sync.hint(1);
    await advance(sync, 10);
    expect(cloud.puts).toHaveLength(1);
    text = [JSON.stringify({ _type: 'fleet-backlog-export', schema: 1, ...header() }), issue('foo-f1'), issue('foo-f3')].join('\n');
    await advance(sync, 10_000);
    await sync.exportFile();
    await sync.idle();
    expect(cloud.puts).toHaveLength(1);
    await advance(sync, 60_000);
    expect(cloud.puts).toHaveLength(2);
    expect(JSON.parse(cloud.puts[1].text).issues.map((i: { id: string }) => i.id)).toEqual(['foo-f1', 'foo-f3']);
  });

  it('a new export file does not run a setup again that this device answered since the last list', async () => {
    // The list shows the default setup request as queued, and keeps showing it so.
    let text = fileText();
    const sync = makeSync({ supervisedBacklog: async () => ({ header: header(), text }) });
    sync.hint(1);
    await advance(sync, 10);
    const steps = () => cloud.reports.filter((r) => (r.beads as Record<string, unknown>).state === 'checking-tools').length;
    expect(steps()).toBe(1);
    expect(cloud.puts).toHaveLength(1);
    text = [JSON.stringify({ _type: 'fleet-backlog-export', schema: 1, ...header() }), issue('foo-f1'), issue('foo-f4')].join('\n');
    await advance(sync, 120_000);
    await sync.exportFile();
    await sync.idle();
    expect(steps()).toBe(1);
    expect(cloud.puts).toHaveLength(2);
  });

  it('a new export file before any list: a normal pass runs instead', async () => {
    const sync = makeSync({ supervisedBacklog: async () => ({ header: header(), text: fileText() }) });
    await sync.exportFile();
    await advance(sync, 10);
    expect(cloud.beadsReads).toBe(1);
    expect(cloud.puts).toHaveLength(1);
  });

  it('a new export file never runs bd for a project read with bd', async () => {
    cloud.projects = [project({ setup: { mode: 'checkout', requestedAt: 2000, state: 'ready' } })];
    writeBeadsState(stateFile, { version: 1, binding: { deviceId: 'dev-1', workspaceId: 'ws1' }, projects: { p1: { generation: 1, setupDoneFor: 2000, seenRequestedAt: 2000, handledRefreshSeq: 0, state: 'ready' } } });
    const sync = makeSync({ supervisedBacklog: async () => null });
    sync.hint(1);
    await advance(sync, 10);
    commands = [];
    await sync.exportFile();
    await sync.idle();
    expect(commands).toEqual([]);
  });
});
