/**
 * The sender of the sprint views (src/services/cloud-sprint-sync.ts): which
 * sprints it takes, order and pace, every answer of the cloud, the end of a
 * sprint, and that a failure stays inside it. A fake supervisor, sprint
 * process, cloud and bucket (one in-process fetch) on a fake clock.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { gunzipSync } from 'node:zlib';
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { createCloudSprintSync, readEndRecord, remoteKey, type CloudSprintSync, type CloudSprintSyncDeps } from '../src/services/cloud-sprint-sync.js';
import { withSprintViews } from '../src/services/cloud-secret-sync.js';
import type { CloudBeadsSync } from '../src/services/cloud-beads-sync.js';
import type { DeviceCredentials } from '../src/services/cloud-device.js';
import { at, listRow, PRIVATE, REPLIES, sampleRun, START } from './helpers/sprint-run.js';

type Obj = Record<string, any>;
const ID = 'shop-1-abc123';
const SECRET_URL = 'https://bucket.test/run.json.gz?sig=SIGNATURE-1';
const creds: DeviceCredentials = { server: 'https://cloud.test', workspaceId: 'ws1', deviceId: 'dev-1', installId: 'i', credential: 'DEVICE-CRED' };
const SHOP = { projectId: 'proj-shop', generation: 3, prefix: 'shop', beadsRepositoryId: 'repo-shop' };

let dir: string;
let stateFile: string;
let clock: number;
let timers: { at: number; fn: () => void; id: number }[];
let nextId: number;
let logs: string[];
/** Every request in order: 'GET local /api/sprints', 'PUT row', 'POST link', 'PUT bucket'. */
let calls: { at: number; what: string; url: string; headers: Obj; body: any }[];
let local: { up: boolean; rows: Obj[]; runs: Record<string, Obj>  };
/** Answers taken in turn before the normal ones. */
let answers: { row: [number, Obj?][]; link: [number, Obj?][]; bucket: number[] };
let stored: { rows: Obj[]; hash: string | null; files: Obj[] };
let ends: Record<string, Obj>;
let online: boolean;
let repositories: Obj[] | null;

const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status });

const fakeFetch = (async (input: string | URL, init: RequestInit = {}) => {
  const url = String(input);
  const method = String(init.method);
  const headers = (init.headers ?? {}) as Obj;
  const note = (what: string, body?: unknown) => calls.push({ at: clock, what, url, headers, body });
  if (url.startsWith('http://127.0.0.1:')) {
    const u = new URL(url);
    note(`${method} local ${u.pathname}`);
    if (!local.up) throw new Error('ECONNREFUSED');
    if (u.port === '45001') {
      const id = /^\/activities\/(.+)\/output$/.exec(u.pathname)?.[1] ?? '';
      return REPLIES[id] ? json(200, { id, output: REPLIES[id] }) : json(404, { error: 'x' });
    }
    if (u.pathname === '/api/sprints') return json(200, { sprints: local.rows });
    const run = local.runs[decodeURIComponent(u.pathname.slice('/api/sprints/'.length))];
    return run ? json(200, run) : json(404, { error: 'x' });
  }
  if (!online) { note('offline'); throw new Error('ENOTFOUND'); }
  if (url.startsWith('https://bucket.test/')) {
    const status = answers.bucket.shift() ?? 200;
    const file = JSON.parse(gunzipSync(Buffer.from(init.body as Uint8Array)).toString());
    note('PUT bucket', file);
    if (status === 200) stored.files.push(file); else stored.hash = null;
    return new Response(null, { status });
  }
  if (url === 'https://cloud.test/v1/ws/ws1/bootstrap') { note('GET bootstrap'); return repositories ? json(200, { repositories }) : json(503, {}); }
  const body = JSON.parse(String(init.body));
  if (url.endsWith('/upload-link')) {
    note('POST link', body);
    const [status, reply] = answers.link.shift() ?? [200];
    if (status !== 200) return json(status, reply ?? {});
    if (stored.hash === body.contentHash) return json(200, { unchanged: true });
    stored.hash = body.contentHash;
    return json(200, { url: SECRET_URL, headers: { 'Content-Type': 'application/json', 'If-None-Match': '*' }, expiresAt: 1 });
  }
  note(`${method} row`, body);
  const [status, reply] = answers.row.shift() ?? [200];
  if (status !== 200) return json(status, reply ?? {});
  stored.rows.push(body);
  return json(200, { seq: body.seq, texts: false, ...(reply ?? {}) });
}) as typeof fetch;

const make = (over: Partial<CloudSprintSyncDeps> = {}): CloudSprintSync => createCloudSprintSync({
  fetch: fakeFetch, readCredentials: () => creds, log: (m) => logs.push(m),
  setTimeout: (fn, ms) => { const id = ++nextId; timers.push({ at: clock + ms, fn, id }); return id; },
  clearTimeout: (h) => { timers = timers.filter((t) => t.id !== h); },
  random: () => 1, now: () => clock, supervisorPort: () => 8787, secretValues: () => ['DEVICE-CRED'], userName: () => 'jdoe',
  endRecord: (id) => ends[id] ?? null, stateFile, ...over,
});

async function advance(sync: CloudSprintSync, ms: number): Promise<void> {
  const end = clock + ms;
  for (;;) {
    timers.sort((a, b) => a.at - b.at);
    if (!timers[0] || timers[0].at > end) break;
    const t = timers.shift()!;
    clock = Math.max(clock, t.at);
    t.fn();
    await sync.idle();
  }
  clock = end;
}

const cloudCalls = () => calls.filter((c) => !c.what.includes('local') && c.what !== 'GET bootstrap').map((c) => c.what);
const localCalls = (p: string) => calls.filter((c) => c.what === `GET local ${p}`).length;
/** The supervisor lists the sprint as running with this state. */
function runs(run: Obj = sampleRun(), row: Obj = {}): Obj {
  local.rows = [listRow({ pause: run.pause, ...row })];
  local.runs[ID] = { sprintId: ID, live: true, state: run };
  return run;
}
/** The sprint ended with an end record and is still listed. */
function ended(status: string): void {
  const run = sampleRun();
  Object.assign(run, { status, endedAt: at(40), result: { verdict: 'PASS' } });
  local.rows = [listRow({ live: false, status, port: null })];
  local.runs[ID] = { sprintId: ID, live: false, terminal: true, state: run };
  ends[ID] = run;
}
async function begun(over: Partial<CloudSprintSyncDeps> = {}): Promise<CloudSprintSync> {
  runs();
  const sync = make(over);
  sync.projects([SHOP], 1);
  await advance(sync, 0);
  expect(cloudCalls()).toEqual(['POST link', 'PUT bucket', 'PUT row']);
  calls = [];
  return sync;
}

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cloud-sprints-'));
  stateFile = path.join(dir, 'cloud-sprint-views.json');
  clock = Date.parse(at(30)); timers = []; nextId = 0; logs = []; calls = [];
  local = { up: true, rows: [], runs: {} };
  answers = { row: [], link: [], bucket: [] };
  stored = { rows: [], hash: null, files: [] };
  ends = {};
  online = true;
  repositories = [{ id: 'repo-shop', url: 'git@git.example:Acme/Shop-Beads.git' }, { id: 'repo-app', url: 'https://git.example/acme/shop' }];
});
afterEach(() => { fs.rmSync(dir, { recursive: true, force: true }); });

describe('which sprints', () => {
  it('nothing is polled or written while no project has a prefix', async () => {
    runs();
    const sync = make();
    sync.projects([], 1);
    sync.projects([{ projectId: 'p', generation: 1, prefix: null }], 2);
    await advance(sync, 3_600_000);
    expect(calls).toEqual([]);
    expect(timers).toEqual([]);
    expect(fs.existsSync(stateFile)).toBe(false);
  });

  it('first the run file, then the row that names its hash; credential only to the cloud, exactly the signed headers to the bucket', async () => {
    runs();
    const sync = make();
    sync.projects([{ projectId: 'other', generation: 1, prefix: 'other' }, SHOP], 1);
    await advance(sync, 0);
    expect(cloudCalls()).toEqual(['POST link', 'PUT bucket', 'PUT row']);
    const [link, put, row] = calls.filter((c) => !c.what.includes('local') && c.what !== 'GET bootstrap');
    expect(link.body).toMatchObject({ generation: 3, piece: 'run' });
    expect(put.headers).toEqual({ 'Content-Type': 'application/json', 'If-None-Match': '*' });
    expect(row.url).toMatch(new RegExp(`^https://cloud\\.test/v1/ws/ws1/device/projects/proj-shop/sprints/${Date.parse(START)}-[0-9a-f]{24}$`));
    expect(row.body).toMatchObject({ generation: 3, seq: 1, runId: ID, name: 'A small shop', state: 'running', run: { contentHash: link.body.contentHash, bytes: link.body.bytes } });
    expect(put.body).toMatchObject({ schema: 'fleet-sprint-view/1', seq: 1 });
    expect(row.body.cloudRunId).toBeNull();
    // The replies were read and reduced.
    expect(put.body.activity[3].outcome).toBe('sent_back');
    for (const c of calls) if (c.what.includes('local') || c.what === 'PUT bucket') expect(JSON.stringify(c.headers)).not.toContain('DEVICE-CRED');
    expect(JSON.stringify(calls)).not.toContain(PRIVATE);
    expect(calls.filter((c) => c.what.includes('local')).every((c) => c.what.startsWith('GET '))).toBe(true);
    expect(logs.join()).not.toMatch(/SIGNATURE|bucket\.test/);
  });

  it.each([['none', []], ['two', [SHOP, { ...SHOP, projectId: 'second' }]]])('%s of the projects has the prefix: nothing is sent, one log line', async (_n, more) => {
    runs();
    const sync = make();
    sync.projects([{ projectId: 'other', generation: 1, prefix: 'Shop' }, ...more], 1);
    await advance(sync, 600_000);
    expect(cloudCalls()).toEqual([]);
    expect(logs).toHaveLength(1);
    expect(logs[0]).toContain('is not shown in the cloud');
  });

  it('the replies of a sprint that is not shown are not read', async () => {
    runs();
    const sync = make();
    sync.projects([{ projectId: 'other', generation: 1, prefix: 'other' }], 1);
    await advance(sync, 60_000);
    expect(calls.filter((c) => c.what.includes('/activities/'))).toEqual([]);
  });

  // A prefix alone is no identity: a fork or a private copy can have the same.
  const from = (syncRemote: string, repoRemote = '') => { const run = runs(); Object.assign(run.extensions.beadsIdentity.expected, { syncRemote, repoRemote }); };
  it.each([
    ['another repository', () => from('git@git.example:jo/private-beads.git', 'https://git.example/acme/shop-beads'), 'has another backlog repository'],
    ['the same path on another host', () => from('https://other.example/acme/shop-beads'), 'has another backlog repository'],
    ['only the checkout is known, of another repository', () => from('', 'https://git.example/jo/shop-beads'), 'has another backlog repository'],
    ['no remote is known', () => from(''), 'is not known'],
    ['a remote that is no host (a folder)', () => from('file:///srv/shop-beads.git'), 'is not known'],
    ['the cloud does not tell the repository', () => { runs(); repositories = []; }, 'could not be read from the cloud'],
    ['the cloud does not answer', () => { runs(); repositories = null; }, 'could not be read from the cloud'],
  ])('the prefix is right, but %s: nothing is sent, one log line', async (_n, setup, why) => {
    setup();
    const sync = make();
    sync.projects([SHOP], 1);
    await advance(sync, 14 * 60_000);
    expect(cloudCalls()).toEqual([]);
    expect(logs).toHaveLength(1);
    expect(logs[0]).toContain(why);
    expect(calls.filter((c) => c.what === 'GET bootstrap').length).toBeLessThanOrEqual(3);
    expect(fs.existsSync(stateFile)).toBe(false);
  });

  it('a project without its repository id (an older cloud) is not matched', async () => {
    runs();
    const sync = make();
    sync.projects([{ projectId: 'proj-shop', generation: 3, prefix: 'shop' }], 1);
    await advance(sync, 60_000);
    expect(calls.filter((c) => !c.what.includes('local'))).toEqual([]);
  });

  it('of two projects with the prefix the one with the repository is taken; the bootstrap is read once', async () => {
    runs();
    const sync = make();
    sync.projects([{ ...SHOP, projectId: 'fork', beadsRepositoryId: 'repo-app' }, SHOP], 1);
    await advance(sync, 600_000);
    expect(calls.filter((c) => c.what === 'PUT row').every((c) => c.url.includes('/proj-shop/'))).toBe(true);
    expect(stored.rows.length).toBeGreaterThan(0);
    expect(calls.filter((c) => c.what === 'GET bootstrap')).toHaveLength(1);
  });

  it('the repository could not be read at first: the sprint is shown once it can', async () => {
    runs();
    repositories = null;
    const sync = make();
    sync.projects([SHOP], 1);
    await advance(sync, 60_000);
    repositories = [{ id: 'repo-shop', url: 'https://git.example/acme/shop-beads' }];
    await advance(sync, 5 * 60_000);
    expect(stored.rows.at(-1)).toMatchObject({ state: 'running' });
  });

  it('one key for every spelling of a remote; none for a folder', () => {
    for (const u of ['https://git.example/Acme/Shop.git', 'git+https://jo:pw@git.example/acme/shop/', 'git@git.example:acme/shop.git', 'git.example:acme/shop', 'ssh://git@git.example/acme/shop.git', 'git+ssh://git@git.example:22/acme/shop', 'https://git.example:443/acme/shop']) expect([u, remoteKey(u)]).toEqual([u, 'git.example/acme/shop']);
    for (const u of ['', 'shop', '/srv/shop.git', 'C:\\srv\\shop', 'C:/srv/shop', 'file:///srv/shop.git', 'git+file:///C:/srv/shop.git']) expect([u, remoteKey(u)]).toEqual([u, null]);
    expect(remoteKey('ssh://git@git.example:2222/acme/shop')).toBe('git.example:2222/acme/shop');
  });

  it('a sprint whose beads check is not done yet is taken as soon as it is', async () => {
    const run = runs();
    const id = run.extensions.beadsIdentity;
    delete run.extensions.beadsIdentity;
    const sync = make();
    sync.projects([SHOP], 1);
    await advance(sync, 60_000);
    expect(cloudCalls()).toEqual([]);
    run.extensions.beadsIdentity = id;
    local.rows[0].cost = 3;
    await advance(sync, 60_000);
    expect(stored.rows[0]).toMatchObject({ state: 'running' });
  });

  it('no backfill: a sprint that had ended when it was first seen is not sent', async () => {
    ended('success');
    const sync = make();
    sync.projects([SHOP], 1);
    await advance(sync, 60_000);
    expect(cloudCalls()).toEqual([]);
  });

  it('a begun sprint keeps its project when that leaves the list', async () => {
    const sync = await begun();
    sync.projects([], 2);
    ended('success');
    await advance(sync, 15_000);
    expect(stored.rows.at(-1)).toMatchObject({ state: 'succeeded' });
    expect(calls.find((c) => c.what === 'PUT row')!.url).toContain('/proj-shop/');
    await advance(sync, 600_000);
    expect(timers).toEqual([]);
  });

  it('the secret values are not complete: nothing is built or sent', async () => {
    runs();
    const sync = make({ secretsReady: () => false });
    sync.projects([SHOP], 1);
    await advance(sync, 60_000);
    expect(calls).toEqual([]);
  });
});

describe('pace', () => {
  it('unchanged: the row again every 5 minutes, no run file, the full state read at most every 5 minutes', async () => {
    const sync = await begun();
    await advance(sync, 20 * 60_000);
    expect(cloudCalls()).toEqual(['PUT row', 'PUT row', 'PUT row', 'PUT row']);
    expect(localCalls(`/api/sprints/${ID}`)).toBeLessThanOrEqual(4);
    expect(stored.rows.map((r) => r.seq)).toEqual([1, 2, 3, 4, 5]);
  });

  it('changing all the time: at most 4 rows, 1 run file and 1 full read a minute', async () => {
    const sync = await begun();
    for (let i = 0; i < 40; i++) {
      const run = runs(sampleRun(), { cost: 3 + i });
      run.extensions.beads.sprintTasks[2].title = `Title ${i}`;
      await advance(sync, 15_000);
    }
    const n = (w: string) => cloudCalls().filter((c) => c === w).length;
    expect(n('PUT row')).toBeLessThanOrEqual(40);
    expect(n('PUT row')).toBeGreaterThan(30);
    expect(n('POST link')).toBeLessThanOrEqual(10);
    expect(n('POST link')).toBeGreaterThan(5);
    expect(localCalls(`/api/sprints/${ID}`)).toBeLessThanOrEqual(10);
  });

  it('the full state can not be read: asked again after 1, 2, 4 and then every 5 minutes, one log line', async () => {
    runs();
    const run = local.runs[ID];
    delete local.runs[ID];
    const sync = make();
    sync.projects([SHOP], 1);
    await advance(sync, 32 * 60_000);
    const when = calls.filter((c) => c.what === `GET local /api/sprints/${ID}`).map((c) => (c.at - Date.parse(at(30))) / 60_000);
    expect(when.slice(0, 6)).toEqual([0, 1, 3, 7, 12, 17]);
    expect(logs.filter((l) => l.includes('could not be read'))).toHaveLength(1);
    local.runs[ID] = run;
    await advance(sync, 5 * 60_000);
    expect(stored.rows.at(-1)).toMatchObject({ state: 'running' });
  });

  it('a read that fails later: the row goes on from the list', async () => {
    const sync = await begun();
    delete local.runs[ID];
    for (let i = 0; i < 32; i++) { local.rows[0].cost += 1; await advance(sync, 15_000); }
    expect(localCalls(`/api/sprints/${ID}`)).toBeLessThanOrEqual(4);
    expect(stored.rows.at(-1)).toMatchObject({ state: 'running', cost: { usd: 34.5 } });
  });

  it('nothing changed: the texts are not cleaned again', async () => {
    let cleaned = 0;
    const sync = await begun({ secretValues: () => { cleaned++; return []; } });
    await advance(sync, 4 * 60_000);
    expect(cleaned).toBe(1);
  });

  it('a secret that becomes known later is replaced in a title that was sent before', async () => {
    const values: string[] = [];
    const sync = await begun({ secretValues: () => values });
    expect(JSON.stringify(stored.files.at(-1))).toContain('Title of shop-a2');
    values.push('Title of shop-a2');
    await advance(sync, 6 * 60_000);
    expect(JSON.stringify(stored.files.at(-1))).not.toContain('Title of shop-a2');
  });

  it('each reply is read once', async () => {
    runs();
    const sync = make();
    sync.projects([SHOP], 1);
    await advance(sync, 20 * 60_000);
    expect(localCalls('/activities/r1/output')).toBe(1);
    expect(localCalls('/activities/p2/output')).toBe(1);
  });

  it('a pause is shown with the next poll, without reading the full state', async () => {
    const sync = await begun();
    local.rows[0].pause = { status: 'paused', reason: PRIVATE, since: at(30), resumeAt: at(90) };
    await advance(sync, 15_000);
    expect(stored.rows.at(-1)).toMatchObject({ state: 'paused', pause: { kind: 'usage_limit', since: at(30), resumeAt: at(90) } });
    expect(localCalls(`/api/sprints/${ID}`)).toBe(0);
  });
});

describe('the end', () => {
  it('the final review is in the run file only: not in a row, not on disk', async () => {
    const sync = await begun();
    ended('success');
    const run = local.runs[ID].state;
    run.tree[0].phases.push({ title: 'Final Review C1', phaseStartedAt: at(30), phaseEndedAt: at(35), events: [{ type: 'activity', id: 'f1', data: { id: 'f1', type: 'agent', label: 'Final Review', member: 'elm', startTime: Date.parse(at(30)), duration: 1000, success: true, output: JSON.stringify({ verdict: 'PASS', notes: 'REVIEW-NOTES-42' }) } }] });
    run.extensions.finalReview = { verdict: 'PASS', at: at(35) };
    await advance(sync, 15_000);
    expect(stored.files.at(-1)!.finalReview).toMatchObject({ result: 'approved', notes: 'REVIEW-NOTES-42' });
    expect(JSON.stringify(stored.rows)).not.toContain('REVIEW-NOTES-42');
    expect(fs.existsSync(stateFile) ? fs.readFileSync(stateFile, 'utf-8') : '').not.toContain('REVIEW-NOTES-42');
  });

  it.each([['success', 'succeeded'], ['failed', 'failed'], ['cancelled', 'stopped']])('%s while still listed: run file and final row at once, then nothing more', async (status, word) => {
    const sync = await begun();
    ended(status);
    await advance(sync, 15_000);
    expect(cloudCalls()).toEqual(['POST link', 'PUT bucket', 'PUT row']);
    expect(stored.rows.at(-1)).toMatchObject({ state: word, endedAt: at(40), now: null });
    await advance(sync, 3_600_000);
    expect(cloudCalls()).toHaveLength(3);
    expect(JSON.parse(fs.readFileSync(stateFile, 'utf-8')).sprints).toEqual({});
  });

  it('gone from the list with an end record: read from there', async () => {
    const sync = await begun();
    ended('success');
    local.rows = [];
    await advance(sync, 15_000);
    expect(stored.rows.at(-1)).toMatchObject({ state: 'succeeded', endedAt: at(40) });
  });

  // The events in the shape of the supervisor's history (history.mjs, watchdog.mjs).
  const fin = (over: Obj) => [{ event: 'finished', terminalReason: null, verdict: null, resultStatus: null, ...over }, { event: 'auto-released' }];
  it.each([
    ['nothing in the history', undefined, 30_000, 'crashed'],
    ['a crash', [{ event: 'child-exited' }, { event: 'auto-released' }], 30_000, 'crashed'],
    ['a forced stop', [{ event: 'force-released' }], 15_000, 'stopped'],
    ['finished with a result', fin({ resultStatus: 'success-with-warnings', terminalReason: 'success' }), 15_000, 'succeeded'],
    ['finished well without a result', fin({ terminalReason: 'success' }), 15_000, 'succeeded'],
    ['finished with an error', fin({ terminalReason: 'member oak is gone' }), 15_000, 'failed'],
    ['finished and cancelled', fin({ terminalReason: 'cancelled' }), 15_000, 'stopped'],
    ['finished by a signal', fin({ terminalReason: 'SIGTERM' }), 15_000, 'stopped'],
  ])('gone without a readable end record, %s', async (_n, history, after, word) => {
    const sync = await begun();
    local.rows = [];
    if (history) local.runs[ID] = { live: false, history }; else delete local.runs[ID];
    await advance(sync, after);
    expect(stored.rows.at(-1)).toMatchObject({ state: word, endedAt: null, now: null });
    expect(stored.files.at(-1)!.items.some((i: Obj) => i.state === 'given_out')).toBe(false);
  });

  it('the final row has the real cost and end, after the sprint process and both servers were gone', async () => {
    (await begun()).stop();
    ended('success');
    ends[ID].stats = { totalCost: 9.75, totalTokens: 5, unknownCostCount: 0 };
    local.rows = [];
    // The supervisor released it: only its history and the end record are left.
    local.runs[ID] = { live: false, status: 'auto-released', history: fin({ resultStatus: 'success' }) };
    const again = make();
    again.projects([SHOP], 2);
    await advance(again, 0);
    expect(stored.rows.at(-1)).toMatchObject({ state: 'succeeded', cost: { usd: 9.75, unknownPrompts: 0 }, endedAt: at(40), result: 'PASS' });
    expect(stored.files.at(-1)!.activity.map((a: Obj) => a.costUsd)).toContain(0.6);
  });

  it.each([['the server ran on', false], ['the server was restarted', true]])('the end record is not readable here: the cost that the supervisor tells, %s', async (_n, restart) => {
    let sync = await begun();
    if (restart) { sync.stop(); sync = make(); sync.projects([SHOP], 2); }
    local.rows = [];
    local.runs[ID] = { live: false, cost: 9.75, history: fin({ resultStatus: 'success' }) };
    await advance(sync, 15_000);
    expect(stored.rows.at(-1)).toMatchObject({ state: 'succeeded', cost: { usd: 9.75 } });
  });

  it('missing in one poll only (a supervisor that starts again) is not a crash', async () => {
    const sync = await begun();
    const rows = local.rows;
    local.rows = []; delete local.runs[ID];
    await advance(sync, 15_000);
    runs(); local.rows = rows;
    await advance(sync, 600_000);
    expect(new Set(stored.rows.map((r) => r.state))).toEqual(new Set(['running']));
  });

  it.each([['still listed', true], ['gone from the list', false]])('ended by a signal, %s: the end record still says running', async (_n, listed) => {
    const sync = await begun();
    ended('running');
    if (!listed) local.rows = [];
    await advance(sync, 15_000);
    expect(stored.rows.at(-1)).toMatchObject({ state: 'stopped', endedAt: at(40), now: null });
  });

  it.each([['the same server', false], ['a restarted server', true]])('no supervisor any more, %s: the final row that waits is still sent', async (_n, restart) => {
    let sync = await begun();
    online = false;
    ended('success');
    await advance(sync, 60_000);
    local.up = false;
    if (restart) { sync.stop(); sync = make({ supervisorPort: () => null }); sync.projects([], 9); }
    await advance(sync, 60_000);
    expect(stored.rows).toHaveLength(1);
    online = true;
    await advance(sync, 300_000);
    expect(stored.rows.at(-1)).toMatchObject({ seq: 2, state: 'succeeded', endedAt: at(40) });
    await advance(sync, 60_000);
    expect(JSON.parse(fs.readFileSync(stateFile, 'utf-8')).sprints).toEqual({});
  });

  it('it ended while no supervisor answers: the end record is enough', async () => {
    const sync = await begun();
    local.up = false;
    await advance(sync, 60_000);
    expect(cloudCalls()).toEqual([]);
    ended('failed');
    await advance(sync, 15_000);
    expect(stored.rows.at(-1)).toMatchObject({ state: 'failed', endedAt: at(40) });
  });

  it('the full state says success while the list still says running: succeeded', async () => {
    const sync = await begun();
    const run = sampleRun();
    Object.assign(run, { status: 'success', endedAt: at(40) });
    local.runs[ID] = { sprintId: ID, live: true, state: run };
    local.rows[0].cost = 3;
    await advance(sync, 60_000);
    expect(stored.rows.find((r) => r.endedAt)).toMatchObject({ state: 'succeeded' });
    expect(stored.rows.map((r) => r.state)).not.toContain('stopped');
  });

  it('another service has the port: it is looked up again', async () => {
    let at0 = 8787;
    const sync = await begun({ supervisorPort: () => at0, fetch: (async (u: string, i: RequestInit) => (at0 !== 8787 && String(u).includes(':8787/') ? json(200, { hello: 1 }) : fakeFetch(u, i))) as typeof fetch });
    at0 = 8788;
    local.rows[0].cost = 44;
    await advance(sync, 30_000);
    expect(stored.rows.at(-1)).toMatchObject({ cost: { usd: 44 } });
  });

  it('the supervisor does not answer: that is not a crash; the sprint goes on when it is back', async () => {
    const sync = await begun();
    local.up = false;
    await advance(sync, 30 * 60_000);
    expect(cloudCalls()).toEqual([]);
    expect(logs.filter((l) => l.includes('does not answer'))).toHaveLength(1);
    local.up = true;
    await advance(sync, 15_000);
    expect(stored.rows.at(-1)).toMatchObject({ state: 'running' });
  });

  it('a sprint that gives no summary twice in a row is unresponsive, once is not', async () => {
    const sync = await begun();
    Object.assign(local.rows[0], { status: null, phase: null });
    await advance(sync, 15_000);
    expect(stored.rows.at(-1)!.state).toBe('running');
    await advance(sync, 15_000);
    expect(stored.rows.at(-1)!.state).toBe('unresponsive');
    Object.assign(local.rows[0], { status: 'running' });
    await advance(sync, 15_000);
    expect(stored.rows.at(-1)!.state).toBe('running');
  });

  it('the final row survives an outage and a restart of the server, and is sent until it is answered 200', async () => {
    const sync = await begun();
    online = false;
    ended('success');
    await advance(sync, 60_000);
    sync.stop();
    local.rows = [];
    const again = make();
    again.projects([], 9);
    await advance(again, 60_000);
    expect(stored.rows).toHaveLength(1);
    online = true;
    await advance(again, 300_000);
    expect(stored.rows).toHaveLength(2);
    expect(stored.rows[1]).toMatchObject({ seq: 2, state: 'succeeded', endedAt: at(40) });
    await advance(again, 600_000);
    expect(timers).toEqual([]);
  });

  it('it ended while the server was down and left no record: the last known row ends as crashed', async () => {
    (await begun()).stop();
    local.rows = []; local.runs = {};
    const again = make();
    again.projects([SHOP], 2);
    await advance(again, 15_000);
    expect(stored.rows.at(-1)).toMatchObject({ seq: 2, state: 'crashed', name: 'A small shop', now: null, endedAt: null, run: { contentHash: stored.hash } });
  });

  it('the end record is the file the engine moved to old_runs, slashes in the id replaced', () => {
    fs.mkdirSync(path.join(dir, 'old_runs'));
    fs.writeFileSync(path.join(dir, 'old_runs', 'feat_x.json'), '{"status":"success"}');
    fs.writeFileSync(path.join(dir, 'old_runs', 'bad.json'), '{"sta');
    expect(readEndRecord('feat/x', dir)).toEqual({ status: 'success' });
    expect(readEndRecord('bad', dir)).toBeNull();
    expect(readEndRecord('none', dir)).toBeNull();
  });

  it('the live state file of a run is never opened', () => {
    const src = ['cloud-sprint-sync.ts', 'cloud-sprint-view.ts'].map((f) => fs.readFileSync(path.join(__dirname, '..', 'src', 'services', f), 'utf-8')).join('');
    expect(src).not.toMatch(/['"`/]running['"`]\s*[,)]\s*[`$]/);
    expect(src).not.toMatch(/getRunningRun/);
  });
});

describe('answers other than 200', () => {
  const change = () => { local.rows[0].cost += 1; };

  it('5xx and no network: 5 s doubling to 5 minutes, always with the newest row', async () => {
    const sync = await begun();
    online = false;
    change();
    await advance(sync, 40 * 60_000);
    const at0 = calls.filter((c) => c.what === 'offline').map((c) => c.at);
    const gaps = at0.slice(1).map((t, i) => t - at0[i]);
    expect(gaps.slice(0, 6)).toEqual([15_000, 15_000, 30_000, 45_000, 90_000, 165_000]);
    expect(Math.max(...gaps)).toBeLessThanOrEqual(315_000);
    local.rows[0].cost = 77;
    online = true;
    await advance(sync, 330_000);
    expect(stored.rows[1]).toMatchObject({ seq: 2, cost: { usd: 77 } });
  });

  it('429 waits retryAfterSec', async () => {
    const sync = await begun();
    change();
    answers.row = [[429, { error: { code: 'rate_limited' }, retryAfterSec: 100 }]];
    await advance(sync, 114_000);
    expect(cloudCalls()).toEqual(['PUT row']);
    await advance(sync, 15_000);
    expect(cloudCalls()).toHaveLength(2);
  });

  it('409 stale_seq goes on from the stored one, in the same pass', async () => {
    const sync = await begun();
    change();
    answers.row = [[409, { error: { code: 'stale_seq', seq: 41 } }]];
    await advance(sync, 15_000);
    expect(stored.rows.at(-1)!.seq).toBe(42);
  });

  it('409 stale_generation asks for the projects once and sends with the new one', async () => {
    let asked = 0;
    const sync = await begun({ refreshProjects: () => { asked++; } });
    change();
    answers.row = [[409, { error: { code: 'stale_generation' } }]];
    await advance(sync, 60_000);
    expect(asked).toBe(1);
    expect(stored.rows).toHaveLength(1);
    sync.projects([{ ...SHOP, generation: 4 }], 2);
    await advance(sync, 15_000);
    expect(stored.rows.at(-1)).toMatchObject({ generation: 4, seq: 2 });
  });

  it('409 stale_generation again after a read that brought the same one: stops until beadsSeq moves', async () => {
    let asked = 0;
    const sync = await begun({ refreshProjects: () => { asked++; } });
    answers.row = Array.from({ length: 50 }, () => [409, { error: { code: 'stale_generation' } }] as [number, Obj]);
    change();
    for (let i = 0; i < 20; i++) { await advance(sync, 60_000); sync.projects([SHOP], 1); }
    expect(asked).toBe(1);
    expect(cloudCalls()).toHaveLength(2);
  });

  it.each([[403, 'not_supervisor'], [404, 'not_found']])('%i %s stops this sprint until beadsSeq is another one, one log line', async (status, code) => {
    const sync = await begun();
    change();
    answers.row = [[status, { error: { code } }]];
    await advance(sync, 600_000);
    expect(cloudCalls()).toHaveLength(1);
    expect(logs.filter((l) => l.includes(code))).toHaveLength(1);
    sync.projects([SHOP], 1);
    await advance(sync, 60_000);
    expect(cloudCalls()).toHaveLength(1);
    sync.projects([SHOP], 2);
    await advance(sync, 60_000);
    expect(stored.rows.length).toBeGreaterThan(1);
  });

  it.each([['the link', 'link'], ['the row', 'row']] as const)('a 403 or 404 without a code of the cloud on %s of the end: tried again with growing pauses until it is taken', async (_n, where) => {
    const sync = await begun();
    ended('success');
    answers[where] = [[403, { message: 'Forbidden' }], [404, {}], [403, { message: 'Forbidden' }]];
    await advance(sync, 5 * 60_000);
    expect(answers[where]).toEqual([]);
    expect(stored.rows.at(-1)).toMatchObject({ state: 'succeeded' });
  });

  it('a 403 without a code that stays: at most one attempt every 5 minutes, never given up', async () => {
    const sync = await begun();
    ended('success');
    answers.link = Array.from({ length: 1000 }, () => [403, { message: 'Forbidden' }] as [number, Obj]);
    await advance(sync, 24 * 3_600_000);
    const n = cloudCalls().length;
    expect(n).toBeGreaterThan(200);
    expect(n).toBeLessThan(310);
    answers.link = [];
    await advance(sync, 315_000);
    expect(stored.rows.at(-1)).toMatchObject({ state: 'succeeded' });
  });

  it('400 names an optional field: it is left out, the final row too', async () => {
    const sync = await begun();
    ended('success');
    answers.row = [[400, { error: { code: 'invalid_request', field: 'cost.usd' } }]];
    await advance(sync, 15_000);
    expect(stored.rows.at(-1)).toMatchObject({ state: 'succeeded', cost: null });
    expect(logs.filter((l) => l.includes('field cost.usd'))).toHaveLength(1);
  });

  it('413 for the row shortens it; 413 or 400 for the run file still sends the row', async () => {
    const sync = await begun();
    ended('success');
    answers.row = [[413, { error: { code: 'too_large' } }]];
    answers.link = [[413, { error: { code: 'too_large' } }]];
    await advance(sync, 15_000);
    expect(stored.rows.at(-1)).toMatchObject({ state: 'succeeded', goal: null, reason: null });
  });

  it.each([412, 403])('%i from the bucket: a new link, for the newest file', async (status) => {
    runs();
    answers.bucket = [status];
    const sync = make();
    sync.projects([SHOP], 1);
    await advance(sync, 0);
    expect(cloudCalls()).toEqual(['POST link', 'PUT bucket', 'POST link', 'PUT bucket', 'PUT row']);
    expect(stored.rows).toHaveLength(1);
  });

  it('an upload link that is not https is not used', async () => {
    runs();
    const urls: string[] = [];
    const sync = make({ fetch: (async (u: string, i: RequestInit) => {
      urls.push(String(u));
      return String(u).endsWith('/upload-link') ? json(200, { url: 'http://bucket.test/x', headers: {} }) : fakeFetch(u, i);
    }) as typeof fetch });
    sync.projects([SHOP], 1);
    await advance(sync, 0);
    expect(urls.some((u) => u.startsWith('http://bucket'))).toBe(false);
  });
});

describe('a failure stays inside', () => {
  it('a part that throws costs one log line; the other sprints and the next pass go on', async () => {
    runs();
    let broken = true;
    const sync = make({ secretValues: () => { if (broken) throw Object.assign(new Error(PRIVATE), { code: 'EBROKEN' }); return []; } });
    sync.projects([SHOP], 1);
    await advance(sync, 120_000);
    expect(logs).toEqual([`cloud sprints: sprint ${ID} could not be sent (EBROKEN); tried again later`]);
    broken = false;
    await advance(sync, 15_000);
    expect(stored.rows).toHaveLength(1);
  });

  it('answers of any shape do not throw', async () => {
    for (const body of ['null', '[]', '{"sprints":[null,1,{"sprintId":5},{"sprintId":"x","live":true,"status":"running","port":"1"}]}', '{', '']) {
      const sync = make({ fetch: (async () => new Response(body, { status: 200 })) as typeof fetch });
      sync.projects([SHOP], 1);
      await advance(sync, 60_000);
      sync.stop();
    }
    expect(logs.filter((l) => l.includes('a pass failed'))).toEqual([]);
  });

  it('a state of another workspace is not used', async () => {
    (await begun()).stop();
    const other = make({ readCredentials: () => ({ ...creds, workspaceId: 'ws2' }) });
    local.rows = [];
    other.projects([SHOP], 1);
    await advance(other, 60_000);
    expect(cloudCalls()).toEqual([]);
  });

  it('stop: no timer is left and nothing more is sent', async () => {
    const sync = await begun();
    sync.stop();
    expect(timers).toEqual([]);
    sync.projects([SHOP], 5);
    expect(timers).toEqual([]);
  });

  describe('beside the backlog snapshots', () => {
    const beads = (got: string[]): CloudBeadsSync => ({ hint: () => got.push('hint'), detect: () => got.push('detect'), stop: () => got.push('stop'), idle: async () => {} });

    it('a module that does not load costs one line; hints, detection and stop of the snapshots go on', async () => {
      const got: string[] = [];
      const sync = await withSprintViews(async () => { throw new Error('no module'); }, (on) => { on([SHOP], 1); return beads(got); }, (m) => logs.push(m));
      sync.hint(1); sync.detect(); sync.stop();
      expect(got).toEqual(['hint', 'detect', 'stop']);
      expect(logs).toHaveLength(1);
      expect(logs[0]).toContain('Secrets and backlog snapshots are not affected');
    });

    it('a stop that throws does not keep the snapshots from stopping; a refresh is a detection', async () => {
      const got: string[] = [];
      let refresh = () => {};
      const sync = await withSprintViews(async (r) => { refresh = r; return { projects: () => {}, stop: () => { throw new Error('x'); }, idle: async () => {} }; }, () => beads(got), () => {});
      refresh();
      sync.stop();
      expect(got).toEqual(['detect', 'stop']);
    });
  });
});

describe('a sprint that an order of the cloud started', () => {
  it('its view names the run of the cloud', async () => {
    runs();
    const sync = make({ cloudRunOf: (id) => (id === ID ? 'run-1' : null) });
    sync.projects([SHOP], 1);
    await advance(sync, 0);
    expect(calls.find((c) => c.what === 'PUT row')!.body.cloudRunId).toBe('run-1');
  });
});

describe('sprint texts', () => {
  it('the texts hear of a new sprint before its first run file, that its row is taken only after the row, the row answer\'s switch, and their log parts go into the run file', async () => {
    const heard: Obj[] = [];
    const said: boolean[] = [];
    const texts = {
      sprint: (t: Obj) => heard.push({ rowTaken: t.rowTaken, viewId: t.viewId, projectId: t.projectId, generation: t.generation, ended: t.ended, hasRun: !!t.run }),
      rowSaid: (on: boolean) => said.push(on),
      // As the real one: 0 for a sprint it has not heard of.
      logParts: () => (heard.length ? 3 : 0), mark: () => '', generations: () => {},
      stop: () => {}, idle: async () => {},
    };
    runs();
    answers.row.push([200, { texts: true }]);
    const sync = make({ texts });
    sync.projects([SHOP], 1);
    await advance(sync, 0);
    expect(cloudCalls()).toEqual(['POST link', 'PUT bucket', 'PUT row']);
    const one = { viewId: expect.stringMatching(/^[0-9]{13}-[0-9a-f]{24}$/), projectId: 'proj-shop', generation: 3, ended: false, hasRun: true };
    expect(heard).toEqual([{ ...one, rowTaken: false }, { ...one, rowTaken: true }]);
    expect(said).toEqual([true]);
    expect(stored.files[0].logParts).toBe(3);
  });

  it('the switch in a late row answer to an earlier join is not passed on', async () => {
    const said: boolean[] = [];
    let now_ = creds;
    const texts = { sprint: () => {}, rowSaid: (on: boolean) => { said.push(on); }, logParts: () => 0, mark: () => '', generations: () => {}, stop: () => {}, idle: async () => {} };
    runs();
    answers.row.push([200, { texts: true }]);
    const sync = make({
      texts, readCredentials: () => now_,
      fetch: (async (u: any, i: any) => { const r = await fakeFetch(u, i); if (i?.method === 'PUT' && String(u).includes('/device/projects/')) now_ = { ...creds, workspaceId: 'ws2', credential: 'other' }; return r; }) as typeof fetch,
    });
    sync.projects([SHOP], 1);
    await advance(sync, 0);
    expect(stored.rows).toHaveLength(1);
    expect(said).toEqual([]);
  });

  it('a texts part that throws never holds up the view', async () => {
    const texts = { sprint: () => { throw new Error('boom'); }, rowSaid: () => { throw new Error('boom'); }, logParts: () => 0, mark: () => { throw new Error('boom'); }, generations: () => { throw new Error('boom'); }, stop: () => {}, idle: async () => {} };
    runs();
    answers.row.push([200, { texts: false }]);
    const sync = make({ texts });
    sync.projects([SHOP], 1);
    await advance(sync, 0);
    expect(stored.rows).toHaveLength(1);
    expect('logParts' in stored.files[0]).toBe(false);
  });

  it('a new prompt number or log line is news: the full state is read again within a minute, not after 5', async () => {
    let mark = '';
    const fake = { sprint: () => {}, rowSaid: () => {}, logParts: () => 0, mark: () => mark, generations: () => {}, stop: () => {}, idle: async () => {} };
    const sync = await begun({ texts: fake });
    await advance(sync, 2 * 60_000);
    const before = localCalls(`/api/sprints/${ID}`);
    mark = '1|0';
    await advance(sync, 75_000);
    expect(localCalls(`/api/sprints/${ID}`)).toBeGreaterThan(before);
  });

  it('logParts once named stays in the run file, also when the texts no longer tell it (off, restart, finished)', async () => {
    let parts = 2;
    const fake = { sprint: () => {}, rowSaid: () => {}, logParts: () => parts, mark: () => String(parts), generations: () => {}, stop: () => {}, idle: async () => {} };
    runs();
    const sync = make({ texts: fake });
    sync.projects([SHOP], 1);
    await advance(sync, 0);
    expect(stored.files.at(-1)!.logParts).toBe(2);
    sync.stop();
    parts = 0;
    const run = runs(sampleRun(), { cost: 9 });
    run.extensions.beads.sprintTasks[2].title = 'changed';
    const again = make({ texts: fake });
    again.projects([SHOP], 1);
    await advance(again, 5 * 60_000);
    expect(stored.files.length).toBeGreaterThan(1);
    expect(stored.files.at(-1)!.logParts).toBe(2);
  });
});
