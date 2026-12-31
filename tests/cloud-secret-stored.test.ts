/**
 * Cloud secrets stored on the computer (cloud-secret-file.ts, the file part of
 * cloud-secret-store.ts, and the refusal rule of cloud-secret-sync.ts), against
 * the local fake cloud: restart, no connection, another join, a damaged file,
 * expiry, temporary secrets, and what a refused credential deletes and when.
 * Fake values only.
 */
import crypto from 'node:crypto';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { CONFIRM_REFUSAL_MS, REFUSAL_RECHECK_MS, STORE_RETRY_MS, startCloudSecretSync, type CloudSecretSyncDeps, type CloudSecretSyncHandle } from '../src/services/cloud-secret-sync.js';
import { CloudSecretStore, setActiveCloudSecretStore, type CloudSecretEntry, type CloudSecretStoreOptions } from '../src/services/cloud-secret-store.js';
import { readSecretFile, writeSecretFile } from '../src/services/cloud-secret-file.js';
import { cloudSecretsBlockedWhy, cloudSecretsPath } from '../src/services/cloud-secret-gate.js';
import { credentialDelete, credentialList, credentialResolve, credentialSet, localSecretsForCloudUpload, lookupServerSecret } from '../src/services/credential-store.js';
import { credentialStoreList } from '../src/tools/credential-store-list.js';
import { credentialStoreUpdate } from '../src/tools/credential-store-update.js';
import { startDeviceHeartbeat, type DeviceCredentials } from '../src/services/cloud-device.js';
import { startCloudServices, type CloudStartupDeps } from '../src/services/cloud-startup.js';
import { FLEET_DIR, otherAccountsOn } from './test-helpers.js';
import { FAKE_CREDENTIAL, FAKE_WS, startFakeCloud, type FakeCloud, type FakeSecret } from './helpers/fake-cloud-device-sync.js';

const MARK = crypto.randomBytes(12).toString('hex');
let cloud: FakeCloud;
let dir: string;
let file: string;
let creds: DeviceCredentials;
let clock: number;
let logs: string[];
let store: CloudSecretStore;
let handle: CloudSecretSyncHandle | null;
let online: ((url: string) => Response | null) | null;
let timers: { fn: () => void; ms: number }[];
const names: string[] = [];

const NAME = 'STORED_KEY';
const secret = (over: Partial<FakeSecret> = {}): void => {
  const s = { id: 's1', name: NAME, kind: 'static', valueVersion: 1, value: `v1-${MARK}`, updatedAt: clock - 1000, expiresAt: null, networkPolicy: 'allow', ...over };
  cloud.secrets.set(s.id, s);
};
const onDisk = (): string => (fs.existsSync(file) ? fs.readFileSync(file, 'utf-8') : '');
const valueOf = (name = NAME): string | undefined => { const r = credentialResolve(name); return r && 'plaintext' in r ? r.plaintext : undefined; };
const why = (name = NAME): string => { const r = credentialResolve(name); return r && 'denied' in r ? r.denied : r && 'expired' in r ? r.expired : r === null ? 'none' : 'usable'; };

function open(over: CloudSecretStoreOptions = {}): CloudSecretStore {
  return new CloudSecretStore({
    detachFile: path.join(dir, 'detached.json'), uploadStateFile: path.join(dir, 'upload.json'), secretsFile: file,
    now: () => clock, listAgents: () => [], joined: () => creds, log: (m) => logs.push(m), ...over,
  });
}

function deps(): CloudSecretSyncDeps {
  return {
    fetch: (async (u: string, i?: RequestInit) => {
      const r = online?.(String(u));
      if (r) return r;
      return globalThis.fetch(u, i);
    }) as typeof fetch,
    openSocket: () => ({ send: () => {}, close: () => {} }),
    readCredentials: () => creds, store, log: (m) => logs.push(m), now: () => clock, random: () => 0,
    setTimeout: (fn, ms) => { const t = { fn, ms }; timers.push(t); return t; },
    clearTimeout: (t) => { timers = timers.filter((x) => x !== t); },
    setInterval: () => 0, clearInterval: () => {}, channels: [],
  };
}
const offline = () => { throw new TypeError('fetch failed'); };
const answer = (status: number, body: string | null) => () => new Response(body, { status });

/** Stops the running sync, as a server stop does, and starts another one on the same files. */
async function start(over: CloudSecretStoreOptions = {}): Promise<void> {
  handle?.stop();
  timers = [];
  store = open(over);
  handle = startCloudSecretSync(deps());
  await handle.firstPull;
}

beforeEach(async () => {
  cloud = await startFakeCloud();
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cloud-stored-'));
  file = path.join(dir, 'cloud-secrets.json');
  creds = { server: cloud.server, workspaceId: FAKE_WS, deviceId: 'dev-1', installId: 'i', credential: FAKE_CREDENTIAL };
  clock = Date.now();
  logs = []; timers = []; online = null; handle = null;
});

afterEach(async () => {
  handle?.stop();
  setActiveCloudSecretStore(null);
  vi.useRealTimers();
  for (const n of [NAME, ...names.splice(0)]) credentialDelete(n);
  await cloud.close();
  expect(logs.join('\n')).not.toContain(MARK);
  // No temp file is ever left.
  expect(fs.readdirSync(dir).filter((f) => f.endsWith('.tmp'))).toEqual([]);
  fs.rmSync(dir, { recursive: true, force: true });
});

describe('stored on the computer', () => {
  it('the value is used after a restart, without a connection, with its policy, members and expiry; the file has it encrypted only', async () => {
    secret({ networkPolicy: 'deny', deviceLinked: false, members: [], expiresAt: clock + 3_600_000 });
    await start();
    expect(onDisk()).toContain('"s1"');
    expect(onDisk()).not.toContain(MARK);
    online = offline;
    await start();
    expect(store.manifestKnown()).toBe(false);
    expect(credentialResolve(NAME)).toMatchObject({ plaintext: `v1-${MARK}`, meta: { source: 'cloud', network_policy: 'deny', allowedMembers: [], expiresAt: new Date(clock + 3_600_000).toISOString() } });
    expect(credentialResolve(NAME, 'm')).toEqual({ denied: expect.stringContaining('Allowed: none') });
    expect(await credentialStoreList()).not.toContain(MARK);
  });

  it('a restart with a connection does not fetch a value again that is still current', async () => {
    secret();
    await start();
    await start();
    expect(store.manifestKnown()).toBe(true);
    expect(valueOf()).toBe(`v1-${MARK}`);
    expect(cloud.hits.value.s1).toBe(1);
  });

  it('the file is readable by nobody but this user (and SYSTEM and the Administrators, as Windows sets them)', async () => {
    secret();
    if (process.platform === 'win32') execFileSync('icacls', [dir, '/grant', '*S-1-1-0:(OI)(CI)R']);
    await start();
    if (process.platform === 'win32') {
      expect(otherAccountsOn(file)).toEqual([]);
    } else {
      expect(fs.statSync(file).mode & 0o777).toBe(0o600);
    }
  });

  it('a file that cannot be restricted to the user is not written, and nothing is left of it', () => {
    expect(() => writeSecretFile(file, `x-${MARK}`, { platform: 'win32', windowsUser: 'u', execFile: () => { throw new Error('no'); } })).toThrow('could not be restricted');
    expect(fs.readdirSync(dir)).toEqual([]);
  });

  it('a write that fails: the values stay in memory, nothing old stays in the file, the next pull stores them', async () => {
    credentialSet(NAME, 'older-local', true, 'allow');
    clock += 60_000;
    secret({ networkPolicy: 'deny' });
    await start();
    secret({ valueVersion: 2, value: `v2-${MARK}`, networkPolicy: 'deny' });
    let broken = true;
    await start({ writeFile: (f, t) => { if (broken) throw new Error('disk full'); writeSecretFile(f, t); } });
    expect(valueOf()).toBe(`v2-${MARK}`);
    // The list with the limits, without any value.
    expect(onDisk()).toContain('"networkPolicy": "deny"');
    expect(onDisk()).not.toContain('"enc"');
    expect(logs.filter((l) => l.includes('could not be stored'))).toHaveLength(1);
    // A start before it is stored again: the older local secret does not lose the cloud's deny.
    online = offline;
    await start();
    expect(credentialResolve(NAME)).toMatchObject({ plaintext: 'older-local', meta: { network_policy: 'deny' } });
    credentialSet('LOCAL_ONLY_KEY', 'local', true, 'allow'); names.push('LOCAL_ONLY_KEY');
    expect(valueOf('LOCAL_ONLY_KEY')).toBe('local');
    credentialDelete('LOCAL_ONLY_KEY');
    online = null;
    broken = false;
    await handle!.pull();
    online = offline;
    await start();
    expect(valueOf()).toBe(`v2-${MARK}`);
  });

  it('a new value replaces the old one; a crash between the list and the value leaves no value, never the old one', async () => {
    secret();
    await start();
    secret({ valueVersion: 2, value: `v2-${MARK}` });
    // The list arrives, the value does not, and then the server is gone.
    online = (u) => (u.endsWith('/value') ? offline() : null);
    await handle!.pull();
    online = offline;
    await start();
    expect(valueOf()).toBeUndefined();
    expect(why()).toContain('its value has not been fetched yet');
    online = null;
    await handle!.pull();
    expect(valueOf()).toBe(`v2-${MARK}`);
  });

  it('a folder that takes no file permissions: no value is written, the list is; a cloud secret then says why it is missing, and it is stored once that works', async () => {
    secret();
    let acl = false;
    const writeFile = (f: string, t: string) => (acl ? writeSecretFile(f, t) : writeSecretFile(f, t, { platform: 'win32', windowsUser: 'u', execFile: () => { throw new Error('no'); } }));
    await start({ writeFile });
    expect(valueOf()).toBe(`v1-${MARK}`);
    expect(onDisk()).toContain('"s1"');
    expect(onDisk()).not.toContain('"enc"');
    online = offline;
    await start({ writeFile });
    expect(cloudSecretsBlockedWhy()).toBeNull();
    expect(why()).toContain('its value could not be stored on this computer');
    online = null;
    await handle!.pull();
    expect(valueOf()).toBe(`v1-${MARK}`);
    acl = true;
    // Without another pull, after a minute.
    timers.find((t) => t.ms === STORE_RETRY_MS)!.fn();
    expect(onDisk()).toContain('"enc"');
  });

  it('the last secret is withdrawn while another program holds the file: its value goes at once, no local secret is blocked, and the file goes a minute later', async () => {
    secret();
    await start();
    cloud.secrets.delete('s1');
    const real = fs.rmSync.bind(fs);
    const spy = vi.spyOn(fs, 'rmSync').mockImplementation((p, o) => { if (String(p) === file) throw Object.assign(new Error('held'), { code: 'EPERM' }); real(p, o); });
    try {
      await handle!.pull();
      expect(readSecretFile(file)).toMatchObject({ state: 'ok', content: { entries: [] } });
      expect(onDisk()).not.toContain('"enc"');
    } finally { spy.mockRestore(); }
    timers.find((t) => t.ms === STORE_RETRY_MS)!.fn();
    expect(fs.existsSync(file)).toBe(false);
  });

  it('the server stops while a value is fetched: what was there stays stored, and a late answer changes nothing', async () => {
    for (const late of [() => null, answer(401, '{"error":{"code":"revoked"}}')]) {
      cloud.secrets.clear();
      secret();
      await start();
      secret({ id: 's2', name: 'LATE_KEY' });
      let go = () => {};
      const wait = new Promise<void>((r) => { go = r; });
      let asked = () => {};
      const began = new Promise<void>((r) => { asked = r; });
      handle!.stop();
      store = open();
      handle = startCloudSecretSync({ ...deps(), fetch: (async (u: string, i?: RequestInit) => {
        if (String(u).includes('/s2/value')) { asked(); await wait; const r = late(); if (r) return r; }
        return globalThis.fetch(u, i);
      }) as typeof fetch });
      await began;
      const before = onDisk();
      handle.stop();
      go();
      await handle.firstPull;
      expect(onDisk()).toBe(before);
      online = offline;
      await start();
      expect(valueOf()).toBe(`v1-${MARK}`);
      expect(store.suspension()).toBeNull();
      online = null;
    }
  });

  it('a withdrawn secret is gone from memory and from the file at the next contact; the last one takes the file with it', async () => {
    secret();
    secret({ id: 's2', name: 'OTHER_KEY' });
    await start();
    cloud.secrets.delete('s1');
    await handle!.pull();
    expect(credentialResolve(NAME)).toBeNull();
    expect(onDisk()).not.toContain('"s1"');
    cloud.secrets.delete('s2');
    await handle!.pull();
    expect(fs.existsSync(file)).toBe(false);
  });

  it('expired without a connection: refused from that moment, and the value leaves the file', async () => {
    vi.useFakeTimers({ toFake: ['Date'], now: clock });
    secret({ expiresAt: clock + 60_000 });
    await start();
    online = offline;
    await start();
    expect(valueOf()).toBe(`v1-${MARK}`);
    clock += 60_000; vi.setSystemTime(clock);
    expect(why()).toContain('has expired');
    timers.find((t) => t.ms === 60_000)!.fn();
    expect(JSON.parse(await credentialStoreList())[0].unavailable).toContain('it has expired');
    // It can still work at its service: text that leaves the computer stays redacted.
    expect(store.heldValueCount()).toBe(0);
    expect(store.heldValues()).toEqual([`v1-${MARK}`]);
    expect(readSecretFile(file)).toMatchObject({ content: { entries: [{ entry: { id: 's1' } }] } });
    expect(onDisk()).not.toContain('"enc"');
    // An expired value is not asked for again.
    online = null;
    await handle!.pull();
    expect(cloud.hits.value.s1).toBe(1);
  });

  it('another join (device or workspace): the file is not used and is deleted; a new credential of the same device keeps it', async () => {
    secret();
    await start();
    online = offline;
    creds = { ...creds, credential: 'renewed' };
    await start();
    expect(valueOf()).toBe(`v1-${MARK}`);
    creds = { ...creds, deviceId: 'dev-2', credential: FAKE_CREDENTIAL };
    await start();
    expect(credentialResolve(NAME)).toBeNull();
    expect(fs.existsSync(file)).toBe(false);
    // The same while the server runs, before the new workspace has answered.
    online = null;
    await handle!.pull();
    expect(valueOf()).toBe(`v1-${MARK}`);
    creds = { ...creds, workspaceId: 'ws-other', credential: 'x' };
    online = offline;
    await handle!.pull();
    expect(credentialResolve(NAME)).toBeNull();
    expect(fs.existsSync(file)).toBe(false);
  });

  it('a damaged file: no secret is used, also no local one, until the cloud has sent its list; then all is as before', async () => {
    secret();
    credentialSet('LOCAL_ONLY_KEY', 'local', true, 'allow'); names.push('LOCAL_ONLY_KEY');
    await start();
    for (const broken of ['{"version":1,', '{"version":9}', onDisk().replace('"valueVersion": 1', '"valueVersion": "x"')]) {
      fs.writeFileSync(file, broken);
      online = offline;
      await start();
      expect(cloudSecretsBlockedWhy()).toBe('damaged');
      for (const n of [NAME, 'LOCAL_ONLY_KEY']) expect(credentialResolve(n)).toMatchObject({ unavailable: true, denied: expect.stringContaining('cannot be read') });
      expect(lookupServerSecret('LOCAL_ONLY_KEY')).toMatchObject({ meta: { network_policy: 'deny', allowedMembers: [] } });
      expect(JSON.parse(await credentialStoreList()).find((e: any) => e.name === 'LOCAL_ONLY_KEY').unavailable).toContain('cannot be read');
      online = null;
      await handle!.pull();
      expect([valueOf(), valueOf('LOCAL_ONLY_KEY')]).toEqual([`v1-${MARK}`, 'local']);
      expect(readSecretFile(file).state).toBe('ok');
    }
  });

  it('a damaged file and no local secret: the list is not simply empty', async () => {
    secret();
    await start();
    fs.writeFileSync(file, '{');
    online = offline;
    await start();
    expect(JSON.parse(await credentialStoreList())).toEqual([{ name: '(cloud secrets)', scope: 'cloud', unavailable: expect.stringContaining('cannot be read') }]);
  });

  it('the key file cannot be read for a moment while a list arrives: the stored value stays', async () => {
    secret();
    await start();
    const salt = path.join(FLEET_DIR, 'salt');
    fs.renameSync(salt, `${salt}.away`);
    fs.mkdirSync(salt);
    try {
      online = (u) => (u.includes('/value') ? new Response(null, { status: 503 }) : null);
      await start();
      expect(store.manifestKnown()).toBe(true);
      expect(valueOf()).toBeUndefined();
    } finally { fs.rmdirSync(salt); fs.renameSync(`${salt}.away`, salt); }
    online = offline;
    await start();
    expect(valueOf()).toBe(`v1-${MARK}`);
  });

  it('a value that cannot be decrypted is fetched again; its policy counts all the time, also for an older local secret', async () => {
    credentialSet(NAME, 'older-local', true, 'allow');
    secret({ networkPolicy: 'deny', deviceLinked: false, members: ['x'], updatedAt: clock + 60_000 });
    await start();
    const c = readSecretFile(file);
    if (c.state !== 'ok') throw new Error('no file');
    fs.writeFileSync(file, onDisk().replace(c.content.entries[0].enc!, '00:00:00'));
    online = offline;
    await start();
    // The value is not known, so a sprint text could not be cleaned of it.
    expect(() => store.heldSecrets()).toThrow('cannot be decrypted');
    expect(credentialResolve(NAME)).toMatchObject({ plaintext: 'older-local', meta: { network_policy: 'deny', allowedMembers: [] } });
    expect(lookupServerSecret(NAME)).toMatchObject({ value: 'older-local', meta: { network_policy: 'deny', allowedMembers: [] } });
    online = null;
    const told: string[] = [];
    store.onValue = () => { told.push(...store.heldSecrets().map((s) => s.value)); };
    await handle!.pull();
    expect(valueOf()).toBe(`v1-${MARK}`);
    // The same version again: no value was lost, so no text has to go.
    expect(store.unreadLost).toBe(0);
    expect(told).toEqual([`v1-${MARK}`]);
    expect(store.heldSecrets()).toEqual([{ value: `v1-${MARK}`, mark: 's1@1' }]);
  });

  it.each([
    ['it expires', () => { clock += 120_000; store.dropExpired(); }],
    ['the cloud has another version', () => { store.applyManifest([{ ...entryNow(), valueVersion: 2 }], []); }],
    ['the cloud does not list it any more', () => { store.applyManifest([], []); }],
    ['all go', () => { store.wipe(); }],
  ])('a value that was never decrypted goes (%s): that is counted and told at once', async (_n, go) => {
    secret({ expiresAt: clock + 60_000 });
    await start();
    const c = readSecretFile(file);
    if (c.state !== 'ok') throw new Error('no file');
    fs.writeFileSync(file, onDisk().replace(c.content.entries[0].enc!, '00:00:00'));
    online = offline;
    await start();
    entryNow = () => ({ ...store.secretById('s1').entry! });
    expect(() => store.heldSecrets()).toThrow('cannot be decrypted');
    const before = store.unreadLost;
    const told: number[] = [];
    store.onValue = () => { told.push(store.unreadLost); };
    go();
    expect(store.unreadLost).toBe(before + 1);
    expect(told).toEqual([before + 1]);
    expect(store.heldSecrets()).toEqual([]);
  });
  let entryNow: () => any;

  it('two of one name are refused, also from the file; the KB does not get the local one of that name', async () => {
    credentialSet(NAME, 'older-local', true, 'allow');
    secret({ updatedAt: clock + 60_000 });
    secret({ id: 's2', updatedAt: clock + 60_000 });
    await start();
    online = offline;
    await start();
    expect(why()).toContain('ambiguous');
    expect(lookupServerSecret(NAME)).toEqual({ status: 'missing', why: expect.stringContaining('ambiguous') });
  });

  it('the note of a copy outlives a restart, and that of a member that is gone does not', async () => {
    let agents = [{ id: 'm1', friendlyName: 'box-one' }, { id: 'm2', friendlyName: 'box-two' }];
    const over = { listAgents: () => agents };
    secret();
    await start(over);
    for (const id of ['m1', 'm2']) store.noteCopy({ id: 's1', valueVersion: 1 }, NAME, 'ssh-password', id);
    agents = [agents[0]];
    secret({ valueVersion: 2 });
    await start(over);
    const said = logs.filter((l) => l.includes('a copy of the old value is still used'));
    expect(said).toHaveLength(1);
    expect(said[0]).toContain('box-one');
  });

  it('it is no local secret: not in credentials.json, not uploaded, and it can be changed in the cloud only', async () => {
    secret();
    await start();
    const older = path.join(process.env.APRA_FLEET_DATA_DIR!, 'credentials.json');
    expect(fs.existsSync(older) ? fs.readFileSync(older, 'utf-8') : '').not.toContain(NAME);
    expect(credentialList().map((c) => c.name)).not.toContain(NAME);
    expect(localSecretsForCloudUpload().candidates.map((c) => c.name)).not.toContain(NAME);
    expect(JSON.stringify(await credentialStoreUpdate({ name: NAME, network_policy: 'allow' }))).toContain('in the cloud console');
  });

  it('credential_store_update: its advice to delete says when a local secret of that name goes with it', async () => {
    const refusal = async () => JSON.stringify(await credentialStoreUpdate({ name: NAME, network_policy: 'allow' }));
    secret({ updatedAt: Date.now() + 60_000 });
    await start();
    expect(await refusal()).toContain('detaches it from this computer only.');
    credentialSet(NAME, 'local-value', true, 'allow');
    expect(await refusal()).toContain('it also deletes the local secret of the same name');
    credentialDelete(NAME);
    expect(credentialList().map((c) => c.name)).not.toContain(NAME);
  });

  it('deleted here: gone from the file and still gone after a restart without a connection, also when the command line did it', async () => {
    secret();
    secret({ id: 's2', name: 'CLI_KEY' });
    await start();
    expect(credentialDelete(NAME)).toBe(true);
    handle!.stop(); handle = null;
    const detach = path.join(dir, 'detached.json');
    fs.writeFileSync(detach, JSON.stringify({ version: 1, detached: [...JSON.parse(fs.readFileSync(detach, 'utf-8')).detached, { name: 'CLI_KEY', at: clock }] }));
    online = offline;
    await start();
    expect([credentialResolve(NAME), credentialResolve('CLI_KEY')]).toEqual([null, null]);
    expect(onDisk()).not.toContain('"enc"');
  });

  it('pooled and live secrets are listed, and using one says that it is not usable here yet', async () => {
    secret({ kind: 'pooled' });
    secret({ id: 's2', name: 'LIVE_KEY', kind: 'live' });
    await start();
    expect(why()).toContain('a pooled cloud secret is not usable on this computer yet');
    expect(why('LIVE_KEY')).toContain('a live cloud secret is not usable on this computer yet');
    const list = JSON.parse(await credentialStoreList()).filter((e: any) => [NAME, 'LIVE_KEY'].includes(e.name));
    expect(list.map((e: any) => e.unavailable)).toEqual([expect.stringContaining('not usable'), expect.stringContaining('not usable')]);
    // A local secret of the name is not touched by it.
    credentialSet(NAME, 'mine', true, 'allow');
    expect(valueOf()).toBe('mine');
  });

  it('a store without a file option keeps to memory', () => {
    const s = open({ secretsFile: undefined });
    s.applyManifest([{ id: 'a', name: 'A', kind: 'static', valueVersion: 1, expiresAt: null, updatedAt: 1 } as CloudSecretEntry]);
    s.setValue('a', 1, 'x'); s.flush();
    expect(fs.readdirSync(dir)).toEqual([]);
  });

  it('is next to credentials.json', () => {
    expect(cloudSecretsPath()).toBe(path.join(process.env.APRA_FLEET_DATA_DIR!, 'cloud-secrets.json'));
  });
});

describe('temporary secrets', () => {
  it('no value in any file; gone after a restart without a connection, with a text that says so; back with one', async () => {
    secret({ transient: true });
    await start();
    expect(valueOf()).toBe(`v1-${MARK}`);
    expect(JSON.parse(await credentialStoreList()).find((e: any) => e.name === NAME)).toMatchObject({ scope: 'cloud', temporary: true });
    expect(onDisk()).toContain('"transient": true');
    expect(onDisk()).not.toContain('"enc"');
    online = offline;
    await start();
    expect(why()).toContain('it is a temporary secret, kept in memory only');
    online = null;
    await handle!.pull();
    expect(valueOf()).toBe(`v1-${MARK}`);
  });

  it('stored -> temporary deletes the stored value at once; temporary -> stored writes it; neither asks for the value again', async () => {
    secret();
    await start();
    expect(onDisk()).toContain('"enc"');
    secret({ transient: true });
    await handle!.pull();
    expect(onDisk()).not.toContain('"enc"');
    expect(valueOf()).toBe(`v1-${MARK}`);
    secret({ transient: false });
    await handle!.pull();
    expect(onDisk()).toContain('"enc"');
    expect(cloud.hits.value.s1).toBe(1);
    online = offline;
    await start();
    expect(valueOf()).toBe(`v1-${MARK}`);
  });

  it('a value of transient that is not understood counts as temporary; a value in the file of such an entry is not used', async () => {
    secret({ transient: 'yes' });
    await start();
    expect(onDisk()).not.toContain('"enc"');
    secret();
    await handle!.pull();
    fs.writeFileSync(file, onDisk().replace('"deviceLinked"', '"transient": true, "deviceLinked"'));
    online = offline;
    await start();
    expect(valueOf()).toBeUndefined();
  });
});

describe('the cloud refuses the credential', () => {
  const revoked = answer(401, '{"error":{"code":"revoked"}}');
  const recheck = async () => { const t = timers.find((x) => x.ms >= REFUSAL_RECHECK_MS && x.ms < 25 * 60_000)!; timers = timers.filter((x) => x !== t); t.fn(); await new Promise((r) => setTimeout(r, 30)); };

  it('one 401: held back, nothing deleted; asked again after five minutes; a good answer brings all back', async () => {
    secret();
    await start();
    online = revoked;
    await handle!.pull();
    expect(why()).toContain('the cloud refused the credential of this computer');
    expect(onDisk()).toContain('"enc"');
    // More 401s at once are the same hiccup.
    clock += CONFIRM_REFUSAL_MS - 1;
    await handle!.pull();
    expect(onDisk()).toContain('"enc"');
    online = null;
    clock += REFUSAL_RECHECK_MS;
    const told: string[] = [];
    handle!.onAccepted = (c) => { told.push(c); };
    await recheck();
    expect(valueOf()).toBe(`v1-${MARK}`);
    expect(told).toEqual([FAKE_CREDENTIAL]);
    // The next 401 is a first one again.
    online = revoked;
    await handle!.pull();
    expect(onDisk()).toContain('"enc"');
  });

  it('an open socket says that the credential is accepted', async () => {
    secret();
    handle?.stop();
    store = open();
    let opened: (() => void) | null = null;
    handle = startCloudSecretSync({ ...deps(), channels: undefined, openSocket: (_u, _h, on) => { opened = () => on.onOpen(); return { send: () => {}, close: () => {} }; } });
    const told: string[] = [];
    await handle.firstPull;
    handle.onAccepted = (c) => { told.push(c); };
    handle.applyAdvert({ channels: undefined, wsUrl: 'wss://ws.example.test/', pingIntervalSec: undefined });
    for (const t of timers.filter((x) => x.ms === 0)) t.fn();
    await vi.waitFor(() => expect(opened).not.toBeNull());
    expect(told).toEqual([]);
    opened!();
    expect(told).toEqual([FAKE_CREDENTIAL]);
  });

  it('a second 401 some minutes later: everything is deleted, and nothing is asked any more', async () => {
    secret();
    await start();
    online = revoked;
    await handle!.pull();
    clock += REFUSAL_RECHECK_MS;
    await recheck();
    expect(fs.existsSync(file)).toBe(false);
    expect(store.heldValueCount()).toBe(0);
    expect(credentialResolve(NAME)).toBeNull();
    let asked = 0;
    online = () => { asked++; return revoked(); };
    await handle!.pull();
    expect(asked).toBe(0);
  });

  describe('and a heartbeat is accepted after the secrets were deleted', () => {
    const MINUTE = 60_000;
    let beatOk: boolean;
    let beats: number;
    let pulls: number;
    let ends: string[];
    let looked: number;
    let tick: () => void;
    let services: { stop(): void } | null;
    /** One regular beat a minute later, with the pull it may start. */
    const minute = async (ms = 25) => { clock += MINUTE; tick(); await new Promise((r) => setTimeout(r, ms)); };
    const count = (what: string) => logs.filter((l) => l.includes(what)).length;

    /** The server's own wiring of the heartbeat and the sync, then two refusals of both. */
    beforeEach(async () => {
      beatOk = true; beats = 0; pulls = 0; ends = []; looked = 0;
      secret();
      store = open();
      const signIns = { reconcile: () => { looked++; }, endAll: (w: string) => { ends.push(w); }, open: () => false, idle: async () => {}, stop: () => {} };
      services = await startCloudServices((m) => logs.push(m), {
        importSync: async () => ({ startCloudSecretSyncIfEnabled: () => (handle = startCloudSecretSync({ ...deps(), signIns })) }),
        importDevice: async () => ({
          startDeviceHeartbeat,
          realHeartbeatDeps: () => ({
            fetch: (async () => { beats++; return beatOk ? new Response('{"changeSeq":1}') : revoked(); }) as typeof fetch,
            readCredentials: () => creds, collectFacts: () => { throw new Error('none'); }, log: (m: string) => logs.push(m), now: () => clock,
            setInterval: (fn: () => void) => { tick = fn; return 0; }, clearInterval: () => {},
          }),
        }),
        usesCloud: () => true,
      } as unknown as CloudStartupDeps);
      await handle!.firstPull;
      expect(valueOf()).toBe(`v1-${MARK}`);
      online = () => { pulls++; return revoked(); };
      beatOk = false;
      await minute();
      await handle!.pull();
      clock += REFUSAL_RECHECK_MS;
      await recheck();
      expect(fs.existsSync(file)).toBe(false);
      expect(ends).toEqual(['refused']);
      logs = []; pulls = 0; beats = 0; looked = 0;
    });
    afterEach(() => { services?.stop(); });

    it('the values are back without a restart, after one pull; one line says what stays removed', async () => {
      online = () => { pulls++; return null; };
      beatOk = true;
      for (let i = 0; i < 40 && beats === 0; i++) await minute();
      expect(beats).toBe(1);
      await vi.waitFor(() => expect(valueOf()).toBe(`v1-${MARK}`));
      expect(onDisk()).toContain('"enc"');
      // The list and the one value.
      expect(pulls).toBe(2);
      expect(looked).toBeGreaterThan(0);
      for (let i = 0; i < 5; i++) await minute();
      expect(pulls).toBe(2);
      expect(ends).toEqual(['refused']);
      expect(count('stay removed until they are set up again')).toBe(1);
      // A refusal after that is a first one again.
      online = revoked;
      await handle!.pull();
      expect(onDisk()).toContain('"enc"');
      expect(why()).toContain('the cloud refused the credential');
    });

    it.each([['the list', false], ['the values', true]])('beats accepted, %s refused: asked at growing intervals up to 30 minutes, nothing said, nothing kept', async (_n, listOk) => {
      let tries: number[] = [];
      let t = 0;
      online = (url) => { if (url.endsWith('/device/secrets')) { tries.push(t); if (listOk) return null; } return revoked(); };
      beatOk = true;
      for (t = 1; t <= 180; t++) await minute(listOk ? 25 : 5);
      const gaps = tries.slice(1).map((x, i) => x - tries[i]);
      expect(gaps).toEqual([5, 10, 20, 30, 30, 30, 30]);
      expect(fs.existsSync(file)).toBe(false);
      expect(store.heldValueCount()).toBe(0);
      expect(ends).toEqual(['refused']);
      expect(count('refused')).toBe(0);
      expect(count('accepts')).toBe(0);
      if (!listOk) expect(logs.length).toBeLessThanOrEqual(2);
      // Accepted at last.
      online = null;
      for (let i = 0; i < 31 && valueOf() === undefined; i++) await minute();
      expect(valueOf()).toBe(`v1-${MARK}`);
      expect(count('stay removed until they are set up again')).toBe(1);
    }, 30_000);

    it('beats refused as well: no pull, few beats, no line', async () => {
      for (let i = 0; i < 180; i++) await minute(5);
      expect(pulls).toBe(0);
      expect(beats).toBeLessThanOrEqual(10);
      expect(logs).toEqual([]);
    }, 30_000);

    it('a beat accepted with another credential, or a clock that was set back', async () => {
      handle!.heartbeatAccepted('another');
      await new Promise((r) => setTimeout(r, 25));
      expect(pulls).toBe(0);
      handle!.heartbeatAccepted(FAKE_CREDENTIAL);
      await new Promise((r) => setTimeout(r, 25));
      expect(pulls).toBe(1);
      clock -= 24 * 60 * MINUTE;
      handle!.heartbeatAccepted(FAKE_CREDENTIAL);
      await new Promise((r) => setTimeout(r, 25));
      expect(pulls).toBe(2);
    });
  });

  it('the first 401 is remembered over a restart: held back without a connection, and the next one counts as the second', async () => {
    secret();
    await start();
    online = revoked;
    await handle!.pull();
    online = offline;
    await start();
    expect(why()).toContain('the cloud refused the credential');
    clock += CONFIRM_REFUSAL_MS;
    online = revoked;
    await start();
    expect(fs.existsSync(file)).toBe(false);
  });

  it('a clock that was set back starts the wait again', async () => {
    secret();
    await start();
    online = revoked;
    await handle!.pull();
    clock -= 3_600_000;
    await handle!.pull();
    clock += CONFIRM_REFUSAL_MS - 1;
    await handle!.pull();
    expect(onDisk()).toContain('"enc"');
    clock += 1;
    await handle!.pull();
    expect(fs.existsSync(file)).toBe(false);
  });

  it.each([
    ['a 403', 403, null], ['a locked workspace', 403, '{"error":{"code":"workspace_locked"}}'], ['a 429', 429, '{"error":{"code":"rate_limited"}}'], ['a 500', 500, null], ['a 503', 503, '<html/>'],
    ['the 401 of a proxy page', 401, '<html>sign in</html>'], ['a bare 401', 401, null], ['a 401 with an unknown code', 401, '{"error":{"code":"proxy"}}'],
  ])('%s, again and again: the secrets stay and stay usable', async (_n, status, body) => {
    secret();
    await start();
    online = answer(status, body);
    for (let i = 0; i < 4; i++) { await handle!.pull(); clock += REFUSAL_RECHECK_MS; }
    expect(valueOf()).toBe(`v1-${MARK}`);
    expect(onDisk()).toContain('"enc"');
  });

  it('a 403 forbidden, again and again: held back, never deleted, and back with a good answer', async () => {
    secret();
    await start();
    online = answer(403, '{"error":{"code":"forbidden"}}');
    for (let i = 0; i < 4; i++) { await handle!.pull(); clock += REFUSAL_RECHECK_MS; }
    expect(valueOf()).toBeUndefined();
    expect(onDisk()).toContain('"enc"');
    online = null;
    await handle!.pull();
    expect(valueOf()).toBe(`v1-${MARK}`);
  });

  it('a late second 401 for the old credential, after the computer joined again, deletes nothing', async () => {
    secret();
    await start();
    online = revoked;
    await handle!.pull();
    clock += CONFIRM_REFUSAL_MS;
    online = () => { creds = { ...creds, credential: 'joined-again' }; return revoked(); };
    await handle!.pull();
    expect(onDisk()).toContain('"enc"');
  });

  it('left the workspace while the server runs: deleted; a credential file that only cannot be read deletes nothing', async () => {
    secret();
    let left = false;
    handle?.stop();
    store = open();
    let now: DeviceCredentials | null = creds;
    handle = startCloudSecretSync({ ...deps(), readCredentials: () => now, hasLeft: () => left });
    await handle.firstPull;
    now = null;
    await handle.pull();
    expect(onDisk()).toContain('"enc"');
    left = true;
    // Another program holds the file just then: no value stays in it, and it goes a minute later.
    const real = fs.rmSync.bind(fs);
    const spy = vi.spyOn(fs, 'rmSync').mockImplementation((p, o) => { if (String(p) === file) throw Object.assign(new Error('held'), { code: 'EPERM' }); real(p, o); });
    try { await handle.pull(); } finally { spy.mockRestore(); }
    expect(store.heldValueCount()).toBe(0);
    expect(onDisk()).not.toContain('"enc"');
    timers.find((t) => t.ms === STORE_RETRY_MS)!.fn();
    expect(fs.existsSync(file)).toBe(false);
  });
});
