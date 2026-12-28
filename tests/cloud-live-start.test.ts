/**
 * The sync is switched on while the server runs (apra-fleet join): the real
 * wiring of the server (startCloudServices, the heartbeat, the sync, the
 * upload, the credential store) against the local fake cloud. Sprints may run
 * then, so a secret must resolve at every moment, and a start that fails
 * must leave everything as it was. Fake values only.
 */
import fs from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { FLEET_DIR } from '../src/paths.js';
import { switchSyncOn } from '../src/cli/join.js';
import { HUB_CREDENTIALS_PATH, HEARTBEAT_INTERVAL_MS, writeDeviceCredentials } from '../src/services/cloud-device.js';
import { INSTALL_ID_PATH } from '../src/services/cloud-joined.js';
import { activeCloudSecretStore, cloudSecretsBlocked, cloudSecretsPath, resetCloudSecretsBlock, setActiveCloudSecretStore } from '../src/services/cloud-secret-gate.js';
import { LIVE_RETRY_MS, realCloudStartupDeps, startCloudServices, type CloudServicesHandle, type CloudStartupDeps } from '../src/services/cloud-startup.js';
import { LOCAL_LOOK_MS, realCloudSecretSyncDeps, startCloudSecretSync } from '../src/services/cloud-secret-sync.js';
import { credentialDelete, credentialList, credentialResolve, credentialSet, credentialUpdate } from '../src/services/credential-store.js';
import { addAgent, getAllAgents, removeAgent } from '../src/services/registry.js';
import { _resetCache, cloudDeviceSyncSwitchOn } from '../src/services/user-config.js';
import { CloudSecretStore } from '../src/services/cloud-secret-store.js';
import type { ChangeChannel } from '../src/services/cloud-change-channel.js';
import { outboxSwitchOn, turnOutboxOff } from '../src/services/cloud-outbox.js';
import type { Agent } from '../src/types.js';
import { FAKE_CREDENTIAL, FAKE_DEVICE, FAKE_WS, startFakeCloud, type FakeCloud } from './helpers/fake-cloud-device-sync.js';

const CONFIG = path.join(FLEET_DIR, 'config.json');
const NAME = 'LIVE_START_KEY';
let cloud: FakeCloud;
let server: CloudServicesHandle | null;
let logs: string[];
let intervals: { fn: () => void; ms: number }[];
let clock: number;
/** Held back while set: a request whose URL ends with it. */
let slow: { end: string; until: Promise<void> } | null;
let imports: number;

const join = (credential = FAKE_CREDENTIAL) => {
  writeDeviceCredentials({ server: cloud.server, workspaceId: FAKE_WS, deviceId: FAKE_DEVICE, installId: 'i', credential });
  fs.writeFileSync(INSTALL_ID_PATH, 'i');
};
/** The switch as another process writes it: this process keeps its cached config. */
const switchOnInFile = () => fs.writeFileSync(CONFIG, JSON.stringify({ cloud: { deviceSync: true } }));
const listing = () => (fs.existsSync(FLEET_DIR) ? fs.readdirSync(FLEET_DIR).sort() : []);
const beat = async () => { for (const i of intervals.filter((x) => x.ms === HEARTBEAT_INTERVAL_MS)) i.fn(); };
const until = (cond: () => boolean) => vi.waitFor(() => { if (!cond()) throw new Error('not yet'); }, { timeout: 8000, interval: 5 });
const running = () => activeCloudSecretStore() !== null;
const started = () => logs.some((l) => l.includes('started while the server runs'));
const lastBeat = () => cloud.beats[cloud.beats.length - 1];
const start = async (over: Partial<CloudStartupDeps> = {}) => {
  const n = cloud.beats.length;
  server = await startCloudServices((m) => logs.push(m), { ...realCloudStartupDeps, importSync: async () => { imports++; return import('../src/services/cloud-secret-sync.js'); }, ...over });
  if (fs.existsSync(HUB_CREDENTIALS_PATH)) { await until(() => cloud.beats.length > n); await new Promise((r) => setTimeout(r, 30)); }
};
const valueNow = () => { const r = credentialResolve(NAME, 'alice'); return r && 'plaintext' in r ? r.plaintext : JSON.stringify(r); };

beforeEach(async () => {
  fs.mkdirSync(FLEET_DIR, { recursive: true });
  cloud = await startFakeCloud();
  logs = []; intervals = []; slow = null; imports = 0; server = null; clock = 1_000_000;
  const real = globalThis.fetch;
  vi.spyOn(globalThis, 'fetch').mockImplementation(async (u, i) => { if (slow && String(u).endsWith(slow.end)) await slow.until; return real(u, i); });
  vi.spyOn(globalThis, 'setInterval').mockImplementation(((fn: () => void, ms: number) => { const t = { fn, ms, unref() {} }; intervals.push(t); return t; }) as unknown as typeof setInterval);
  vi.spyOn(globalThis, 'clearInterval').mockImplementation(((t: never) => { intervals = intervals.filter((x) => x !== t); }) as typeof clearInterval);
  const now = performance.now.bind(performance);
  const zero = now();
  vi.spyOn(performance, 'now').mockImplementation(() => clock + now() - zero);
  credentialSet(NAME, 'fake-local', true, 'allow');
});
afterEach(async () => {
  server?.stop();
  await new Promise((r) => setTimeout(r, 50));
  vi.restoreAllMocks();
  setActiveCloudSecretStore(null);
  resetCloudSecretsBlock();
  turnOutboxOff();
  await cloud.close();
  for (const a of getAllAgents()) removeAgent(a.id);
  for (const c of credentialList()) credentialDelete(c.name);
  for (const f of fs.readdirSync(FLEET_DIR)) if (/^(config|hub-credentials|install-id|cloud-)/.test(f) || path.join(FLEET_DIR, f) === INSTALL_ID_PATH) fs.rmSync(path.join(FLEET_DIR, f), { recursive: true, force: true });
  _resetCache();
});

describe('a join while the server runs', () => {
  it.each([[false], [true]])('locked %s: the sync starts at the next heartbeat, once, and the secret resolves at every moment', async (locked) => {
    cloud.setLocked(locked);
    addAgent({ id: 'id-alice', friendlyName: 'alice', agentType: 'local', workFolder: path.join(FLEET_DIR, 'alice'), createdAt: new Date().toISOString() } as Agent);
    // A newer cloud secret of the same name: its value takes a while to arrive.
    credentialSet('OTHER_KEY', 'fake-other', true, 'allow');
    cloud.secrets.set('c1', { id: 'c1', name: NAME, kind: 'static', valueVersion: 1, value: 'fake-cloud', updatedAt: Date.now() + 60_000, expiresAt: null, networkPolicy: 'allow' });
    await start();
    expect(running()).toBe(false);
    expect(cloud.beats).toHaveLength(0);
    let release = () => {};
    slow = { end: '/c1/value', until: new Promise((r) => { release = r; }) };
    join();
    await beat();
    await until(() => cloud.beats.length > 0);
    expect(lastBeat().problems).toEqual([{ code: 'device_sync_off' }]);
    await new Promise((r) => setTimeout(r, 50));
    const beatsOff = cloud.beats.length;
    switchOnInFile();
    const seen = new Set<string>();
    let watching = true;
    const watch = (async () => { while (watching) { seen.add(valueNow()); const o = credentialResolve('OTHER_KEY', 'alice'); seen.add(o && 'plaintext' in o ? 'other ok' : `other ${JSON.stringify(o)}`); await new Promise((r) => setImmediate(r)); } })();
    await beat();
    await until(() => cloud.hits.manifest === 1);
    // More beats while it starts do not start another one.
    await beat(); await beat();
    await new Promise((r) => setTimeout(r, 100));
    expect(running()).toBe(false);
    release();
    await until(started);
    await until(() => !!lastBeat().facts?.memberOrders && !lastBeat().problems);
    // Switched on: neither off nor failed, from the heartbeat that starts it on.
    expect(cloud.beats.length).toBeGreaterThan(beatsOff);
    expect(cloud.beats.slice(beatsOff).flatMap((b) => b.problems ?? [])).toEqual([]);
    watching = false;
    await watch;
    expect([...seen].sort()).toEqual(['fake-cloud', 'fake-local', 'other ok']);
    await beat();
    await new Promise((r) => setTimeout(r, 100));
    expect(imports).toBe(2);
    expect(logs.filter((l) => l.includes('started while the server runs'))).toHaveLength(1);
    expect(logs.filter((l) => l.includes('new manifest'))).toHaveLength(locked ? 1 : 2);
    // Unlocked: the other secret moved. Locked: nothing did.
    expect(credentialList().some((c) => c.name === 'OTHER_KEY')).toBe(locked);
    expect(cloud.writes.map((w) => w.route)).toEqual(locked ? [] : ['members', 'secrets']);
    // One heartbeat and one look at this computer.
    for (const ms of [HEARTBEAT_INTERVAL_MS, LOCAL_LOOK_MS]) expect(intervals.filter((i) => i.ms === ms)).toHaveLength(1);
  });

  it('a sync that runs is not started again by another join', async () => {
    join();
    switchOnInFile();
    _resetCache();
    await start();
    await until(() => cloud.hits.manifest >= 1);
    cloud.setAcceptedCredentials(['second']);
    join('second');
    await beat();
    await beat();
    await until(() => cloud.manifestRequests.some((r) => r.auth === 'Bearer second'));
    await new Promise((r) => setTimeout(r, 100));
    expect(imports).toBe(1);
    expect(intervals.filter((i) => i.ms === HEARTBEAT_INTERVAL_MS)).toHaveLength(1);
  });

  it('something new here goes up at the next look, not while the workspace is locked', async () => {
    const look = () => { for (const i of intervals.filter((x) => x.ms === LOCAL_LOOK_MS)) i.fn(); };
    join();
    switchOnInFile();
    _resetCache();
    await start();
    await until(() => !credentialList().some((c) => c.name === NAME));
    await new Promise((r) => setTimeout(r, 100));
    const pulls = cloud.hits.manifest;
    look();
    await new Promise((r) => setTimeout(r, 100));
    expect(cloud.hits.manifest).toBe(pulls);
    // Another limit of a secret is a change too.
    credentialSet('LIMITED_KEY', 'fake', true, 'allow', ['nobody']);
    look();
    await until(() => logs.some((l) => l.includes('secret LIMITED_KEY stays local')));
    await new Promise((r) => setTimeout(r, 100));
    credentialUpdate('LIMITED_KEY', { members: '*' });
    look();
    await until(() => !credentialList().some((c) => c.name === 'LIMITED_KEY'));
    await new Promise((r) => setTimeout(r, 100));
    credentialSet('NEW_KEY', 'fake-new', true, 'allow');
    addAgent({ id: 'id-bob', friendlyName: 'bob', agentType: 'local', workFolder: path.join(FLEET_DIR, 'bob'), createdAt: new Date().toISOString(), gitRepos: ['https://github.com/acme/shop'] } as Agent);
    look();
    await until(() => !credentialList().some((c) => c.name === 'NEW_KEY'));
    expect(cloud.members.size).toBe(1);
    expect(cloud.repositories.size).toBe(1);
    await new Promise((r) => setTimeout(r, 100));
    cloud.setLocked(true);
    credentialSet('LOCKED_KEY', 'fake-new', true, 'allow');
    look();
    await until(() => logs.some((l) => l.includes('the workspace is locked')));
    await new Promise((r) => setTimeout(r, 100));
    const before = [cloud.hits.manifest, cloud.hits.bootstrap, cloud.writes.length];
    credentialSet('LOCKED_KEY_2', 'fake-new', true, 'allow');
    look();
    await new Promise((r) => setTimeout(r, 100));
    expect([cloud.hits.manifest, cloud.hits.bootstrap, cloud.writes.length]).toEqual(before);
  });
});

describe('switched off in config.json while the server runs', () => {
  const off = () => fs.writeFileSync(CONFIG, JSON.stringify({ cloud: { deviceSync: false } }));
  const look = () => { for (const i of intervals.filter((x) => x.ms === LOCAL_LOOK_MS)) i.fn(); };

  it.each([['first list', '/device/secrets'], ['member list', '/bootstrap']])('during the start, at the %s: no take-over, nothing goes up, and it is not a failure', async (_what, end) => {
    addAgent({ id: 'id-alice', friendlyName: 'alice', agentType: 'local', workFolder: path.join(FLEET_DIR, 'alice'), createdAt: new Date().toISOString() } as Agent);
    await start();
    let release = () => {};
    slow = { end, until: new Promise((r) => { release = r; }) };
    join();
    switchOnInFile();
    await beat();
    await until(() => vi.mocked(globalThis.fetch).mock.calls.some(([u]) => String(u).endsWith(end)));
    off();
    release();
    await until(() => logs.some((l) => l.includes('switched off while it started')));
    expect(running()).toBe(false);
    expect(valueNow()).toBe('fake-local');
    expect(cloud.writes).toEqual([]);
    await beat();
    await until(() => !!lastBeat().problems);
    expect(lastBeat().problems).toEqual([{ code: 'device_sync_off' }]);
    slow = null;
    switchOnInFile();
    await beat();
    await until(started);
  });

  it('before the restart: nothing more goes up, also with another join; the cloud secrets stay in use', async () => {
    join();
    switchOnInFile();
    _resetCache();
    await start();
    await until(() => !credentialList().some((c) => c.name === NAME));
    await new Promise((r) => setTimeout(r, 100));
    off();
    credentialSet('AFTER_OFF', 'fake-after', true, 'allow');
    const writes = cloud.writes.length;
    const pulls = cloud.hits.manifest;
    look();
    await new Promise((r) => setTimeout(r, 100));
    expect(cloud.hits.manifest).toBe(pulls);
    expect(valueNow()).toBe('fake-local');
    cloud.setAcceptedCredentials(['second']);
    join('second');
    await beat();
    await until(() => logs.some((l) => l.includes('nothing more is uploaded')));
    await new Promise((r) => setTimeout(r, 100));
    expect(cloud.writes).toHaveLength(writes);
    expect(credentialList().some((c) => c.name === 'AFTER_OFF')).toBe(true);
    expect(valueNow()).toBe('fake-local');
    // On again before the restart: what waited goes up.
    switchOnInFile();
    look();
    await until(() => !credentialList().some((c) => c.name === 'AFTER_OFF'));
  });

  it('off in the middle of an upload, then on: the next look finishes what waited, and the backlog is looked at', async () => {
    credentialSet('SECOND_KEY', 'fake-second', true, 'allow');
    let release = () => {};
    slow = { end: '/value', until: new Promise((r) => { release = r; }) };
    join();
    switchOnInFile();
    _resetCache();
    await start();
    await until(() => vi.mocked(globalThis.fetch).mock.calls.some(([u]) => String(u).endsWith('/value')));
    off();
    release();
    await until(() => logs.some((l) => l.includes('switched off')));
    await new Promise((r) => setTimeout(r, 100));
    slow = null;
    expect(credentialList()).toHaveLength(2);
    switchOnInFile();
    look();
    await until(() => credentialList().length === 0);
    await new Promise((r) => setTimeout(r, 100));
    expect(cloud.writes.filter((w) => w.route === 'secrets')).toHaveLength(2);
    // Once: the next look has nothing to do.
    const pulls = cloud.hits.manifest;
    look();
    await new Promise((r) => setTimeout(r, 100));
    expect(cloud.hits.manifest).toBe(pulls);
  });

  it('locked, off, unlocked while off, on: the next look sends what waited; not with a refused credential', async () => {
    cloud.setLocked(true);
    join();
    switchOnInFile();
    _resetCache();
    await start();
    await until(() => logs.some((l) => l.includes('the workspace is locked')));
    await new Promise((r) => setTimeout(r, 100));
    off();
    look();
    cloud.setLocked(false);
    switchOnInFile();
    // Held back after a refusal: that guard stays in front.
    const pulls = cloud.hits.manifest;
    const store = activeCloudSecretStore()!;
    store.suspend({ credential: 'x' });
    look();
    await new Promise((r) => setTimeout(r, 100));
    expect(cloud.hits.manifest).toBe(pulls);
    store.resume();
    look();
    await until(() => !credentialList().some((c) => c.name === NAME));
  });

  it('on again: the backlog is looked at with the next look, once', async () => {
    let on = true;
    let detects = 0;
    const beads = { hint() {}, detect() { detects++; }, exportFile: async () => {}, stop() {}, idle: async () => {} };
    join();
    const h = startCloudSecretSync({ ...realCloudSecretSyncDeps((m) => logs.push(m)), beads, switchedOn: () => on });
    await h.firstPull;
    look();
    const n = detects;
    on = false; look();
    expect(detects).toBe(n);
    on = true; look();
    expect(detects).toBe(n + 1);
    await until(() => cloud.hits.manifest >= 2);
    await new Promise((r) => setTimeout(r, 100));
    look();
    expect(detects).toBe(n + 1);
    h.stop();
  });

  it('in the middle of an upload: the local copy stays', async () => {
    let release = () => {};
    slow = { end: '/value', until: new Promise((r) => { release = r; }) };
    join();
    switchOnInFile();
    _resetCache();
    await start();
    await until(() => cloud.writes.some((w) => w.route === 'secrets') && vi.mocked(globalThis.fetch).mock.calls.some(([u]) => String(u).endsWith('/value')));
    off();
    release();
    await until(() => logs.some((l) => l.includes('switched off')));
    expect(credentialList().some((c) => c.name === NAME)).toBe(true);
  });

  it('the backlog, the sprint views and the sprint texts get no credential and no request through', async () => {
    const beadsMod = await import('../src/services/cloud-beads-sync.js');
    const sprintsMod = await import('../src/services/cloud-sprint-sync.js');
    const textsMod = await import('../src/services/cloud-sprint-texts.js');
    const got: Record<string, any> = {};
    const idle = { hint() {}, detect() {}, exportFile: async () => {}, projects() {}, stop() {}, idle: async () => {} };
    vi.spyOn(beadsMod, 'createCloudBeadsSync').mockImplementation(((d: unknown) => { got.beads = d; return idle; }) as never);
    vi.spyOn(sprintsMod, 'createCloudSprintSync').mockImplementation(((d: unknown) => { got.sprints = d; return idle; }) as never);
    vi.spyOn(textsMod, 'createCloudSprintTexts').mockImplementation(((d: unknown) => { got.texts = d; return idle; }) as never);
    join();
    switchOnInFile();
    const secrets = { complete: true };
    const deps = realCloudSecretSyncDeps((m) => logs.push(m), new CloudSecretStore(), secrets);
    await deps.beads!.idle();
    const url = `${cloud.server}/v1/ws/${FAKE_WS}/bootstrap`;
    expect(Object.keys(got).sort()).toEqual(['beads', 'sprints', 'texts']);
    for (const d of Object.values(got)) { expect(d.readCredentials()?.credential).toBe(FAKE_CREDENTIAL); await expect(d.fetch(url)).resolves.toBeTruthy(); }
    expect(got.beads.secretsReady()).toBe(true);
    off();
    for (const d of Object.values(got)) await expect(d.fetch(url)).rejects.toThrow('switched off');
    expect([got.beads.readCredentials(), got.sprints.readCredentials(), got.beads.secretsReady()]).toEqual([null, null, false]);
    deps.beads!.stop();
    deps.orders!.stop();
  });
});

describe('the start while the server runs fails', () => {
  const load = () => import('../src/services/cloud-secret-sync.js');
  let broken: boolean;
  const failsWhile = (bad: () => Promise<unknown>): Partial<CloudStartupDeps> => ({ importSync: (async () => { imports++; return imports > 1 && broken ? bad() : load(); }) as CloudStartupDeps['importSync'] });
  it.each<[string, () => Partial<CloudStartupDeps>, (() => void)?, (() => void)?]>([
    ['its code does not load', () => failsWhile(() => Promise.reject(new Error('boom')))],
    ['it does not start', () => failsWhile(async () => ({ startCloudSecretSyncIfEnabled: () => null }))],
    ['it throws', () => failsWhile(async () => ({ startCloudSecretSyncIfEnabled: () => { throw new Error('boom'); } }))],
    ['the list does not arrive', () => ({}), () => { cloud.faults.push({ route: 'manifest', mode: 'status', status: 500, code: 'internal' }); }],
    ['a value does not arrive', () => ({}), () => { cloud.secrets.set('c1', { id: 'c1', name: NAME, kind: 'static', valueVersion: 1, value: 'fake-cloud', updatedAt: Date.now() + 60_000, expiresAt: null, refuse: 'temporary' }); }, () => { cloud.secrets.clear(); }],
    ['the members cannot be linked', () => ({}), () => { cloud.faults.push({ route: 'bootstrap', mode: 'status', status: 500, code: 'internal' }, { route: 'members', mode: 'status', status: 409, code: 'name_taken' }); }],
  ])('%s: secrets resolve as before, the console is told, and it starts at a later try', async (_what, over, breakIt, mend) => {
    addAgent({ id: 'id-alice', friendlyName: 'alice', agentType: 'local', workFolder: path.join(FLEET_DIR, 'alice'), createdAt: new Date().toISOString() } as Agent);
    broken = true;
    await start(over());
    join();
    switchOnInFile();
    breakIt?.();
    await beat();
    await until(() => logs.some((l) => l.includes('could not start')));
    await new Promise((r) => setTimeout(r, 50));
    expect(valueNow()).toBe('fake-local');
    expect(cloudSecretsBlocked()).toBe(false);
    expect(running()).toBe(false);
    // The rest of the server sees the sync as off, as before.
    expect(cloudDeviceSyncSwitchOn()).toBe(false);
    // Nobody would read what the supervisor puts there.
    expect(outboxSwitchOn()).toBe(false);
    expect(cloud.writes.filter((w) => w.route === 'secrets')).toEqual([]);
    expect(intervals.map((i) => i.ms)).toEqual([HEARTBEAT_INTERVAL_MS]);
    const n = [cloud.hits.manifest, cloud.hits.bootstrap];
    await beat();
    await until(() => !!lastBeat().problems?.[0]?.message);
    expect(lastBeat().problems).toEqual([{ code: 'device_sync_failed', message: expect.stringContaining('could not start') }]);
    expect(lastBeat().facts?.supervisors ?? []).toEqual([]);
    await new Promise((r) => setTimeout(r, 50));
    expect([cloud.hits.manifest, cloud.hits.bootstrap]).toEqual(n);
    expect(logs.filter((l) => l.includes('could not start'))).toHaveLength(1);
    broken = false;
    mend?.();
    clock += LIVE_RETRY_MS;
    await beat();
    await until(started);
    expect(running()).toBe(true);
    await until(() => !lastBeat().problems);
    await until(() => outboxSwitchOn());
  });

  it('its late parts turn the outbox on only while its store is in use', async () => {
    join();
    for (const inUse of [false, true]) {
      const store = new CloudSecretStore();
      if (inUse) setActiveCloudSecretStore(store);
      const { beads, orders } = realCloudSecretSyncDeps((m) => logs.push(m), store);
      await beads!.idle();
      expect(outboxSwitchOn()).toBe(inUse);
      beads!.stop();
      orders!.stop();
    }
  });

  it('a new join is not held up by the waits of the earlier one', async () => {
    broken = true;
    await start(failsWhile(async () => ({ startCloudSecretSyncIfEnabled: () => null })));
    join();
    switchOnInFile();
    for (let i = 1; i <= 4; i++) { await beat(); await until(() => imports === i + 1); await new Promise((r) => setTimeout(r, 50)); clock += LIVE_RETRY_MS * 2 ** (i - 1); }
    await beat();
    await until(() => imports === 6);
    await new Promise((r) => setTimeout(r, 50));
    broken = false;
    await beat();
    await new Promise((r) => setTimeout(r, 100));
    expect(imports).toBe(6);
    cloud.setAcceptedCredentials(['second']);
    join('second');
    await beat();
    await until(started);
  });

  it('what still removes the earlier cloud secrets is stopped before the sync starts, and the outbox is off after a failure', async () => {
    const order: string[] = [];
    join();
    fs.writeFileSync(CONFIG, '{"cloud":{"deviceSync":false}}');
    fs.writeFileSync(cloudSecretsPath(), 'left');
    await start({
      importSignIns: async () => ({ endCloudSecrets: () => ({ stop: () => { order.push('stopped'); } }) }) as never,
      importOutbox: async () => ({ turnOutboxOff: () => { order.push('outbox off'); } }),
      importSync: (async () => ({ startCloudSecretSyncIfEnabled: (_l: unknown, live?: boolean) => { if (live) order.push('start'); return null; } })) as unknown as CloudStartupDeps['importSync'],
    });
    order.length = 0;
    switchOnInFile();
    await beat();
    await until(() => logs.some((l) => l.includes('could not start')));
    expect(order).toEqual(['stopped', 'start', 'outbox off']);
  });

  /** Each read of `name` numbered `from` to `to` fails, as when another program holds the file for a moment. */
  const busy = (name: string, from: number, to = from) => {
    const real = fs.readFileSync;
    const n = { reads: 0 };
    vi.spyOn(fs, 'readFileSync').mockImplementation(((f: never, ...a: never[]) => {
      if (String(f).endsWith(name) && ++n.reads >= from && n.reads <= to) throw Object.assign(new Error('busy'), { code: 'EBUSY' });
      return (real as (...x: never[]) => unknown)(f, ...a);
    }) as typeof fs.readFileSync);
    return n;
  };

  it('one read of the credential file fails, whichever it is: the secret resolves at every moment', async () => {
    const lost: string[] = [];
    let reads = 0;
    for (let at = 1; at <= Math.max(reads, 20); at++) {
      credentialSet(NAME, 'fake-local', true, 'allow');
      await start();
      join();
      switchOnInFile();
      const n = busy('hub-credentials.json', at);
      let watching = true;
      const watch = (async () => { while (watching) { if (valueNow() !== 'fake-local') lost.push(`read ${at}: ${valueNow()}`); await new Promise((r) => setImmediate(r)); } })();
      await beat();
      await new Promise((r) => setTimeout(r, 350));
      watching = false;
      await watch;
      vi.mocked(fs.readFileSync).mockRestore();
      reads = Math.max(reads, Math.min(n.reads, 40));
      server!.stop();
      await new Promise((r) => setTimeout(r, 30));
      for (const f of ['hub-credentials.json', 'config.json', 'cloud-upload-state.json', 'cloud-secrets.json']) fs.rmSync(path.join(FLEET_DIR, f), { force: true });
      _resetCache();
      cloud.secrets.clear();
    }
    expect([...new Set(lost)]).toEqual([]);
  }, 60_000);

  it.each([['registry.json'], ['cloud-upload-state.json'], ['cloud-detached-secrets.json']])('%s cannot be read during the first exchange: no take-over; it starts at the next try', async (file) => {
    addAgent({ id: 'id-alice', friendlyName: 'alice', agentType: 'local', workFolder: path.join(FLEET_DIR, 'alice'), createdAt: new Date().toISOString() } as Agent);
    cloud.members.set('m-alice', { id: 'm-alice', friendlyName: 'alice', deviceId: FAKE_DEVICE, workFolder: path.join(FLEET_DIR, 'alice') });
    cloud.secrets.set('c1', { id: 'c1', name: NAME, kind: 'static', valueVersion: 1, value: 'fake-cloud', updatedAt: Date.now() + 60_000, expiresAt: null, networkPolicy: 'allow', deviceLinked: false, members: ['m-alice'] });
    if (file.startsWith('cloud-')) fs.writeFileSync(path.join(FLEET_DIR, file), file.includes('detached') ? '{"version":1,"detached":[]}' : '{"version":1}');
    await start();
    join();
    switchOnInFile();
    busy(file, 1, 1000);
    await beat();
    await until(() => logs.some((l) => /could not start|started while/.test(l)));
    vi.mocked(fs.readFileSync).mockRestore();
    expect(running()).toBe(false);
    expect(valueNow()).toBe('fake-local');
    expect(cloud.writes).toEqual([]);
    expect(logs.some((l) => /not started this time|could not be read/.test(l))).toBe(true);
    clock += LIVE_RETRY_MS;
    await beat();
    await until(started);
    expect(valueNow()).toBe('fake-cloud');
  });

  it('config.json cannot be read at the take-over: no take-over', async () => {
    let release = () => {};
    slow = { end: '/device/secrets', until: new Promise((r) => { release = r; }) };
    await start();
    join();
    switchOnInFile();
    await beat();
    await until(() => vi.mocked(globalThis.fetch).mock.calls.some(([u]) => String(u).endsWith('/device/secrets')));
    busy('config.json', 1, 1000);
    release();
    await until(() => logs.some((l) => l.includes('could not start')));
    expect(running()).toBe(false);
    expect(valueNow()).toBe('fake-local');
    expect(cloud.writes).toEqual([]);
  });

  it.each([['the switch goes off', 'off'], ['the credential file is busy once', 'credential'], ['the list of detached secrets is busy once', 'detach']])('%s right at the take-over: no take-over, and nothing goes up after it', async (_what, how) => {
    const detach = path.join(FLEET_DIR, 'cloud-detached-secrets.json');
    fs.writeFileSync(detach, '{"version":1,"detached":[]}');
    addAgent({ id: 'id-alice', friendlyName: 'alice', agentType: 'local', workFolder: path.join(FLEET_DIR, 'alice'), createdAt: new Date().toISOString(), gitRepos: ['https://github.com/acme/shop'] } as Agent);
    await start();
    join();
    switchOnInFile();
    // The take-over looks at this file first; the member went up before that.
    const real = fs.readFileSync;
    let hit = 0;
    let fail = false;
    vi.spyOn(fs, 'readFileSync').mockImplementation(((f: never, ...a: never[]) => {
      if (String(f) === detach && cloud.writes.some((w) => w.route === 'members') && hit++ === 0) {
        if (how === 'off') fs.writeFileSync(CONFIG, JSON.stringify({ cloud: { deviceSync: false } }));
        else if (how === 'credential') fail = true;
        else throw Object.assign(new Error('busy'), { code: 'EBUSY' });
      }
      if (fail && String(f) === HUB_CREDENTIALS_PATH) { fail = false; throw Object.assign(new Error('busy'), { code: 'EBUSY' }); }
      return (real as (...x: never[]) => unknown)(f, ...a);
    }) as typeof fs.readFileSync);
    await beat();
    await until(() => logs.some((l) => /could not start|switched off while|started while/.test(l)));
    expect(hit).toBeGreaterThan(0);
    expect(running()).toBe(false);
    expect(logs.some((l) => l.includes('not started this time'))).toBe(true);
    expect(cloud.writes.map((w) => w.route)).toEqual(['members']);
    expect(valueNow()).toBe('fake-local');
  });

  it('a detached secret stays detached when its file cannot be read for a moment', () => {
    const file = path.join(FLEET_DIR, 'cloud-detached-secrets.json');
    fs.writeFileSync(file, JSON.stringify({ version: 1, detached: [{ name: NAME, id: 'c1', at: 1 }] }));
    busy('cloud-detached-secrets.json', 1);
    const entry = { id: 'c1', name: NAME, kind: 'static', valueVersion: 1, updatedAt: 1, expiresAt: null, networkPolicy: 'allow', deviceLinked: true, members: [] } as never;
    const store = new CloudSecretStore();
    store.applyManifest([entry]);
    expect(store.lookup(NAME).status).toBe('none');
    // Known already: its value is not even asked for while the file cannot be read.
    vi.mocked(fs.readFileSync).mockRestore();
    busy('cloud-detached-secrets.json', 1);
    expect(store.applyManifest([entry])).toEqual([]);
    expect(JSON.parse(fs.readFileSync(file, 'utf-8')).detached).toHaveLength(1);
  });

  it.each([['the only member was refused before', true], ['its members cannot be read', false]])('%s: the member list is read once more there, and the log says when that fails', async (_what, works) => {
    addAgent({ id: 'id-alice', friendlyName: 'alice', agentType: 'local', workFolder: path.join(FLEET_DIR, 'alice'), createdAt: new Date().toISOString() } as Agent);
    // As the upload wrote it: the workspace refused this member.
    join();
    switchOnInFile();
    _resetCache();
    cloud.faults.push({ route: 'members', mode: 'status', status: 400, code: 'invalid' });
    await start();
    await until(() => logs.some((l) => l.includes('is in the workspace')));
    server!.stop();
    await new Promise((r) => setTimeout(r, 50));
    credentialSet(NAME, 'fake-local', true, 'allow');
    cloud.secrets.clear();
    fs.rmSync(CONFIG);
    _resetCache();
    logs.length = 0;
    await start();
    const reads = cloud.hits.bootstrap;
    if (!works) cloud.faults.push({ route: 'bootstrap', mode: 'status', status: 500, code: 'internal' });
    switchOnInFile();
    await beat();
    await until(() => logs.some((l) => /could not start|started while/.test(l)));
    expect(running()).toBe(works);
    expect(cloud.hits.bootstrap).toBeGreaterThan(reads);
    expect(logs.some((l) => l.includes('it is not known which of them is alice here'))).toBe(!works);
  });

  it('the member registry cannot be read in a pass of a running sync: the links stay, and the next look sends what waits', async () => {
    addAgent({ id: 'id-alice', friendlyName: 'alice', agentType: 'local', workFolder: path.join(FLEET_DIR, 'alice'), createdAt: new Date().toISOString() } as Agent);
    cloud.members.set('m-alice', { id: 'm-alice', friendlyName: 'alice', deviceId: FAKE_DEVICE, workFolder: path.join(FLEET_DIR, 'alice') });
    cloud.secrets.set('c1', { id: 'c1', name: NAME, kind: 'static', valueVersion: 1, value: 'fake-cloud', updatedAt: Date.now() + 60_000, expiresAt: null, networkPolicy: 'allow', deviceLinked: false, members: ['m-alice'] });
    join();
    switchOnInFile();
    _resetCache();
    await start();
    await until(() => valueNow() === 'fake-cloud');
    await new Promise((r) => setTimeout(r, 100));
    credentialSet('LATER_KEY', 'fake', true, 'allow');
    busy('registry.json', 1, 1000);
    cloud.setAcceptedCredentials(['second']);
    join('second');
    await beat();
    await until(() => logs.some((l) => l.includes('the member list of this computer could not be read')));
    await new Promise((r) => setTimeout(r, 50));
    vi.mocked(fs.readFileSync).mockRestore();
    expect(valueNow()).toBe('fake-cloud');
    for (const i of intervals.filter((x) => x.ms === LOCAL_LOOK_MS)) i.fn();
    await until(() => !credentialList().some((c) => c.name === 'LATER_KEY'));
  });

  it('a server start with a credential file that cannot be read: the refusal names a new join, not a restart', async () => {
    join();
    switchOnInFile();
    _resetCache();
    fs.writeFileSync(HUB_CREDENTIALS_PATH, '{');
    server = await startCloudServices((m) => logs.push(m), realCloudStartupDeps);
    expect(cloudSecretsBlocked()).toBe(true);
    expect(valueNow()).toMatch(/hub-credentials\.json.*apra-fleet join with a new key; no restart is needed/);
  });

  it('the store is not the active one when a local copy would go: it stays', async () => {
    let release = () => {};
    slow = { end: '/value', until: new Promise((r) => { release = r; }) };
    join();
    switchOnInFile();
    _resetCache();
    await start();
    await until(() => vi.mocked(globalThis.fetch).mock.calls.some(([u]) => String(u).endsWith('/value')));
    setActiveCloudSecretStore(null);
    release();
    await until(() => logs.some((l) => l.includes('do not resolve with the cloud store')));
    expect(valueNow()).toBe('fake-local');
  });

  it.each([[true], [false]])('it throws after its first pull began (live %s): that pull goes no further', async (live) => {
    join();
    const store = new CloudSecretStore();
    let release = () => {};
    slow = { end: '/device/secrets', until: new Promise((r) => { release = r; }) };
    expect(() => startCloudSecretSync({ ...realCloudSecretSyncDeps((m) => logs.push(m), store), live, channels: [{ name: 'x', kind: 'x', onHint() {}, stop() {}, start() { throw new Error('boom'); } } as unknown as ChangeChannel] })).toThrow('boom');
    release();
    await new Promise((r) => setTimeout(r, 150));
    expect(cloud.writes).toEqual([]);
    expect(running()).toBe(false);
    expect(valueNow()).toBe('fake-local');
  });

  it('a sync that failed at the server start stays refused: this credential needs a restart, another join does not', async () => {
    join();
    switchOnInFile();
    _resetCache();
    await start({ importSync: (async () => { imports++; return imports === 1 ? Promise.reject(new Error('boom')) : load(); }) as CloudStartupDeps['importSync'] });
    expect(cloudSecretsBlocked()).toBe(true);
    const told = [{ code: 'device_sync_failed', message: expect.stringMatching(/Every secret is refused there until the server is restarted.*joined again/) }];
    expect(lastBeat().problems).toEqual(told);
    await beat();
    await new Promise((r) => setTimeout(r, 100));
    expect(imports).toBe(1);
    expect(cloud.beats.flatMap((b) => b.problems ?? []).filter((p) => p.code === 'device_sync_off')).toEqual([]);
    expect(cloudSecretsBlocked()).toBe(true);
    cloud.setAcceptedCredentials(['second']);
    join('second');
    // The first try fails: still refused, and nobody is told otherwise.
    cloud.faults.push({ route: 'manifest', mode: 'status', status: 500, code: 'internal' });
    await beat();
    await until(() => logs.some((l) => l.includes('Every secret stays refused')));
    expect(cloudSecretsBlocked()).toBe(true);
    clock += LIVE_RETRY_MS;
    await beat();
    await until(started);
    expect(cloudSecretsBlocked()).toBe(false);
    await until(() => !lastBeat().problems);
  });

  it('the server stops while it starts: nothing runs on', async () => {
    await start();
    let release = () => {};
    slow = { end: '/device/secrets', until: new Promise((r) => { release = r; }) };
    join();
    switchOnInFile();
    await beat();
    await until(() => imports === 2);
    await new Promise((r) => setTimeout(r, 50));
    server!.stop();
    release();
    await new Promise((r) => setTimeout(r, 150));
    expect(running()).toBe(false);
    expect(started()).toBe(false);
    expect(cloud.writes).toEqual([]);
    expect(intervals).toEqual([]);
  });
});

describe('without a join, or with the switch off', () => {
  it.each([['no switch', null], ['switch on', { cloud: { deviceSync: true } }], ['switch off', { cloud: { deviceSync: false } }]])('never joined, %s: no request, no file, no log line, however often the timer runs', async (_what, cfg) => {
    if (cfg) fs.writeFileSync(CONFIG, JSON.stringify(cfg));
    _resetCache();
    const before = listing();
    await start();
    for (let i = 0; i < 3; i++) { await beat(); await new Promise((r) => setTimeout(r, 20)); }
    expect(vi.mocked(globalThis.fetch)).not.toHaveBeenCalled();
    expect(listing()).toEqual(before);
    expect(logs).toEqual([]);
    expect(imports).toBe(1);
    expect(valueNow()).toBe('fake-local');
  });

  it.each([['absent', null], ['false', { cloud: { deviceSync: false } }]])('joined earlier, the switch %s: only heartbeats, and the file stays', async (_what, cfg) => {
    if (cfg) fs.writeFileSync(CONFIG, JSON.stringify(cfg));
    join();
    const before = listing();
    await start();
    await beat();
    await until(() => cloud.beats.length === 2);
    await new Promise((r) => setTimeout(r, 50));
    expect(imports).toBe(1);
    expect(cloud.hits.manifest).toBe(0);
    expect(listing()).toEqual(before);
    expect(fs.existsSync(cloudSecretsPath())).toBe(false);
    expect(lastBeat().problems).toEqual([{ code: 'device_sync_off' }]);
  });
});

it('the switch that join writes is on for this process too, and the rest of its config stays as it was read', async () => {
  fs.writeFileSync(CONFIG, '{"logging":{"previewChars":5}}');
  _resetCache();
  const { loadUserConfig } = await import('../src/services/user-config.js');
  const before = structuredClone(loadUserConfig());
  fs.writeFileSync(CONFIG, '{"logging":{"previewChars":99}}');
  expect(switchSyncOn()).toEqual({ state: 'on' });
  expect(cloudDeviceSyncSwitchOn()).toBe(true);
  expect(loadUserConfig()).toEqual({ ...before, cloud: { deviceSync: true } });
});
