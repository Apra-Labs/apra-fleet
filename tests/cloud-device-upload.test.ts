/**
 * Cloud device upload (src/services/cloud-device-upload.ts) through the
 * device sync against a local fake cloud: secrets, members and repositories
 * go up while the workspace is unlocked; a local secret is deleted only after
 * a matched read-back. Every failure path keeps the local copy: 403 locked,
 * 400, 409, a lost reply, a read-back mismatch, a crash between steps, a set
 * during the upload. And the guard: switch off, nothing is sent or written.
 *
 * Fake values only; the data dir is a per-test temp dir.
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import {
  realOpenSocket,
  startCloudSecretSync,
  startCloudSecretSyncIfEnabled,
  maybeStartCloudSecretSync,
  type CloudSecretSyncDeps,
  type CloudSecretSyncHandle,
} from '../src/services/cloud-secret-sync.js';
import { defaultMemberFolder } from '../src/services/cloud-device.js';
import { createDeviceUploader, repositoryKey, repositoryBody, memberBody, folderKey, readDeviceWriteLock, lockIsFresh, unlockHolds, type DeviceUploader } from '../src/services/cloud-device-upload.js';
import { CloudSecretStore, setActiveCloudSecretStore } from '../src/services/cloud-secret-store.js';
import { readUploadState, writeUploadState, emptyUploadState } from '../src/services/cloud-upload-state.js';
import {
  credentialSet,
  credentialList,
  credentialResolve,
  deleteLocalAfterCloudReceipt,
  localSecretsForCloudUpload,
  saveLiveSecret,
  credentialSetValue,
  credentialDelete,
  credentialUpdate,
  rememberGitSecretNames,
} from '../src/services/credential-store.js';
import { resolveCommandSecret } from '../src/services/live-secret-cache.js';
import type { DeviceCredentials } from '../src/services/cloud-device.js';
import type { Agent } from '../src/types.js';
import { startFakeCloud, FAKE_CREDENTIAL, FAKE_WS, FAKE_DEVICE, type FakeCloud } from './helpers/fake-cloud-device-sync.js';

const MARK = crypto.randomBytes(12).toString('hex');
const VALUE = `fake-upload-${MARK}`;

let cloud: FakeCloud;
let tmp: string;
let dataDir: string;
let stateFile: string;
let detachFile: string;
let handle: CloudSecretSyncHandle | null;
let store: CloudSecretStore;
let logs: string[];
let creds: DeviceCredentials;
let agents: Agent[];

function localAgent(name: string, over: Partial<Agent> = {}): Agent {
  return { id: `id-${name}`, friendlyName: name, agentType: 'local', workFolder: path.join(tmp, name), createdAt: new Date().toISOString(), ...over } as Agent;
}

function uploader(over: Partial<Parameters<typeof createDeviceUploader>[0]> = {}): DeviceUploader {
  return createDeviceUploader({
    fetch: (...a) => globalThis.fetch(...a),
    log: (m) => logs.push(m),
    listLocalSecrets: () => localSecretsForCloudUpload(),
    deleteLocal: deleteLocalAfterCloudReceipt,
    listAgents: () => agents,
    linkMember: (id, l) => { const a = agents.find((x) => x.id === id); if (a) a.cloudMember = l; },
    renameLocal: (id, n) => { const a = agents.find((x) => x.id === id); if (a) a.friendlyName = n; },
    stateFile,
    ...over,
  });
}

function newStore(): CloudSecretStore {
  return new CloudSecretStore({ detachFile, uploadStateFile: stateFile, listAgents: () => agents, joined: () => ({ deviceId: FAKE_DEVICE, workspaceId: FAKE_WS }) });
}

function deps(up: DeviceUploader | null, over: Partial<CloudSecretSyncDeps> = {}): CloudSecretSyncDeps {
  return {
    fetch: (...a) => globalThis.fetch(...a),
    // A socket that never opens: no pong, so the only automatic pull is the
    // one at start; each test then drives one pull (manifest + upload pass)
    // at a time with handle.pull().
    openSocket: () => ({ send: () => {}, close: () => {} }),
    readCredentials: () => creds,
    store,
    log: (m) => logs.push(m),
    setTimeout: (fn, ms) => setTimeout(fn, ms),
    clearTimeout: (h) => clearTimeout(h as ReturnType<typeof setTimeout>),
    setInterval: (fn, ms) => setInterval(fn, ms),
    clearInterval: (h) => clearInterval(h as ReturnType<typeof setInterval>),
    random: () => 0,
    reconnectBaseMs: 20,
    reconnectMaxMs: 80,
    ...(up ? { upload: up.run } : {}),
    ...over,
  };
}

async function until(cond: () => boolean, ms = 5000): Promise<void> {
  const end = Date.now() + ms;
  while (!cond()) {
    if (Date.now() > end) throw new Error('timed out waiting');
    await new Promise((r) => setTimeout(r, 10));
  }
}

/** Starts the sync and hands it what the first good heartbeat would: the cloud's websocket URL. */
function startSync(d: CloudSecretSyncDeps): CloudSecretSyncHandle {
  const h = startCloudSecretSync(d);
  h.applyAdvert({ wsUrl: cloud.wsUrl });
  return h;
}

/** Starts the sync and waits for the first pull (and its upload pass) to finish. */
async function start(up: DeviceUploader | null = uploader()): Promise<CloudSecretSyncHandle> {
  handle = startSync(deps(up));
  await handle.firstPull;
  return handle;
}

/** Simulates a process restart: stop the sync, new store and uploader, start again. */
async function restart(up?: DeviceUploader | null): Promise<void> {
  handle?.stop();
  store = newStore();
  await start(up === undefined ? uploader() : up);
}

const localNames = () => credentialList().map((c) => c.name);
const secretWrites = () => cloud.writes.filter((w) => w.route === 'secrets');
const cloudNamed = (name: string) => [...cloud.secrets.values()].filter((s) => s.name === name);

/** The files this suite writes in the (sandboxed) data dir; removed around each test. */
function clearDataFiles(): void {
  for (const f of ['credentials.json', 'cloud-upload-state.json', 'cloud-detached-secrets.json', 'git-secret-names.json']) fs.rmSync(path.join(dataDir, f), { force: true });
}

beforeEach(async () => {
  // The data dir is the per-run sandbox (APRA_FLEET_DATA_DIR, set before any
  // import, as crypto.ts reads it at load); never the real profile.
  expect(process.env.APRA_FLEET_DATA_DIR).toBeTruthy();
  dataDir = process.env.APRA_FLEET_DATA_DIR as string;
  expect(path.resolve(dataDir).startsWith(path.resolve(os.homedir(), '.apra-fleet'))).toBe(false);
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cloud-upload-'));
  clearDataFiles();
  stateFile = path.join(dataDir, 'cloud-upload-state.json');
  detachFile = path.join(dataDir, 'cloud-detached-secrets.json');
  cloud = await startFakeCloud();
  store = newStore();
  logs = [];
  handle = null;
  agents = [];
  creds = { server: cloud.server, workspaceId: FAKE_WS, deviceId: 'dev-1', installId: 'inst-1', credential: FAKE_CREDENTIAL };
});

afterEach(async () => {
  handle?.stop();
  setActiveCloudSecretStore(null);
  await cloud.close();
  clearDataFiles();
  try { credentialDelete('SESSION_ONLY'); } catch { /* not set */ }
  fs.rmSync(tmp, { recursive: true, force: true });
});

describe('secret upload: the happy path', () => {
  it('uploads a persistent secret as static with its policy, reads it back, then removes the local copy; it resolves from the cloud', async () => {
    credentialSet('DEPLOY_KEY', VALUE, true, 'allow');
    await start();
    expect(secretWrites()).toHaveLength(1);
    const body = secretWrites()[0].body;
    expect(body).toMatchObject({ name: 'DEPLOY_KEY', kind: 'static', value: VALUE, networkPolicy: 'allow' });
    expect(body.members).toBeUndefined();
    expect(cloudNamed('DEPLOY_KEY')).toHaveLength(1);
    const id = cloudNamed('DEPLOY_KEY')[0].id;
    expect(cloud.hits.value[id]).toBeGreaterThanOrEqual(1);
    expect(localNames()).not.toContain('DEPLOY_KEY');
    const r = await resolveCommandSecret('DEPLOY_KEY', 'any');
    expect(r).toMatchObject({ plaintext: VALUE, meta: { source: 'cloud', network_policy: 'allow', allowedMembers: '*' } });
    const state = readUploadState(stateFile);
    expect(state.secrets.pending).toEqual({});
    expect(state.secrets.uploaded[id]).toEqual({ name: 'DEPLOY_KEY', networkPolicy: 'allow', members: '*', memberIds: '*', own: true });
  });

  it('is idempotent: later pulls send nothing more', async () => {
    credentialSet('DEPLOY_KEY', VALUE, true, 'allow');
    await start();
    const n = cloud.writes.length;
    await handle!.pull();
    await handle!.pull();
    expect(cloud.writes.length).toBe(n);
    expect(cloudNamed('DEPLOY_KEY')).toHaveLength(1);
  });

  it('session, live, live-bound and provisioned secrets never upload; expiry maps to expiresAt', async () => {
    credentialSet('SESSION_ONLY', VALUE, false, 'allow');
    credentialSet('BOUND', VALUE, true, 'allow');
    saveLiveSecret({ kind: 'live', name: 'MINTER', inline: 'echo {{secret.BOUND}}', bindings: [{ env: 'BOUND_ENV', secret: 'BOUND' }], network_policy: 'allow', allowedMembers: '*', created_at: new Date().toISOString() });
    credentialSetValue('PUSHED', VALUE, { persist: true, provisioned: true });
    credentialSet('TTL', VALUE, true, 'allow', '*', 3600);
    await start();
    const names = secretWrites().map((w) => w.body.name);
    expect(names).toEqual(['TTL']);
    expect(typeof secretWrites()[0].body.expiresAt).toBe('number');
    expect(localNames()).toEqual(expect.arrayContaining(['SESSION_ONLY', 'BOUND', 'MINTER', 'PUSHED']));
    expect(logs.join('\n')).toContain('secret BOUND stays local: a live secret uses it');
    expect(logs.join('\n')).toContain('secret PUSHED stays local: an orchestrator push stored it');
  });
});

describe('a secret that backs a git credential stays local', () => {
  // Re-provisioning (provision_vcs_auth with {{secret.NAME}}) refuses a cloud
  // secret, so moving one of these would break re-provisioning and self-heal.
  it('a name a member\'s VCS label recorded is never uploaded nor deleted; an ordinary secret still uploads', async () => {
    credentialSet('GIT_PAT', VALUE, true, 'allow');
    credentialSet('DEPLOY_KEY', VALUE, true, 'allow');
    agents = [localAgent('alice', { vcsCredentials: { 'azure-devops': { provider: 'azure-devops', scopeUrl: 'https://dev.azure.com/org', memberScoped: true, secretNames: ['GIT_PAT'] } } })];
    const deletes: string[] = [];
    await start(uploader({ deleteLocal: (u) => { deletes.push(u.name); return deleteLocalAfterCloudReceipt(u); } }));
    expect(secretWrites().map((w) => w.body.name)).toEqual(['DEPLOY_KEY']);
    expect(deletes).toEqual(['DEPLOY_KEY']);
    expect(localNames()).toContain('GIT_PAT');
    expect(localNames()).not.toContain('DEPLOY_KEY');
    expect(cloudNamed('GIT_PAT')).toHaveLength(0);
    expect(credentialResolve('GIT_PAT', 'alice')).toMatchObject({ plaintext: VALUE });
    const kept = logs.filter((l) => l.includes('GIT_PAT'));
    expect(kept).toEqual(['cloud upload: secret GIT_PAT kept local: backs a git credential']);
    await handle!.pull();
    // Once per secret per process, not every pass.
    expect(logs.filter((l) => l.includes('GIT_PAT'))).toEqual([kept[0]]);
    expect(secretWrites().map((w) => w.body.name)).toEqual(['DEPLOY_KEY']);
    expect(localNames()).toContain('GIT_PAT');
    expect(logs.join('\n')).not.toContain(MARK);
  });

  it('the default git token names stay local even when no label recorded a name (labels from older releases)', async () => {
    credentialSet('bitbucket_api_token', VALUE, true, 'allow');
    credentialSet('azdevops_pat', VALUE, true, 'allow');
    agents = [localAgent('bob', { vcsCredentials: { bitbucket: { provider: 'bitbucket', scopeUrl: 'https://bitbucket.org', memberScoped: true } } })];
    await start();
    expect(secretWrites()).toHaveLength(0);
    expect(localNames()).toEqual(expect.arrayContaining(['bitbucket_api_token', 'azdevops_pat']));
  });

  it('a revoked label (or removed member) does not make its secret uploadable; only an explicit delete clears it', async () => {
    credentialSet('CUSTOM_PAT', VALUE, true, 'allow');
    agents = [localAgent('alice', { vcsCredentials: { gh: { provider: 'github', scopeUrl: 'https://github.com', memberScoped: true, secretNames: ['CUSTOM_PAT'] } } })];
    await start();
    expect(secretWrites()).toHaveLength(0);
    agents = [localAgent('alice')];
    await handle!.pull();
    expect(secretWrites()).toHaveLength(0);
    expect(localNames()).toContain('CUSTOM_PAT');
    // An explicit delete, then a new secret of that name: it no longer backs git.
    credentialDelete('CUSTOM_PAT');
    credentialSet('CUSTOM_PAT', VALUE, true, 'allow');
    await handle!.pull();
    expect(secretWrites().map((w) => w.body.name)).toEqual(['CUSTOM_PAT']);
  });

  it('a name recorded by setup_git_app or provisioning (with no label left) stays local', async () => {
    credentialSet('APP_KEY_PEM', VALUE, true, 'allow');
    rememberGitSecretNames(['APP_KEY_PEM']);
    await start();
    expect(secretWrites()).toHaveLength(0);
    expect(localNames()).toContain('APP_KEY_PEM');
  });

  it('a secret holding a PEM private key stays local (a GitHub App key from before names were recorded); its name is recorded, so a later value change stays local too', async () => {
    const fakeKeys = [
      ['APP_PEM', `-----BEGIN RSA PRIVATE KEY-----\nfake-${MARK}\n-----END RSA PRIVATE KEY-----\n`],
      ['PKCS8_PEM', `-----BEGIN PRIVATE KEY-----\nfake-${MARK}\n-----END PRIVATE KEY-----`],
      ['EC_PEM', `-----BEGIN EC PRIVATE KEY-----\nfake-${MARK}\n-----END EC PRIVATE KEY-----`],
      ['SSH_PEM', `-----BEGIN OPENSSH PRIVATE KEY-----\nfake-${MARK}\n-----END OPENSSH PRIVATE KEY-----`],
    ];
    for (const [n, v] of fakeKeys) credentialSet(n, v, true, 'allow');
    credentialSet('CERT', `-----BEGIN CERTIFICATE-----\nfake-${MARK}\n-----END CERTIFICATE-----`, true, 'allow');
    await start();
    expect(secretWrites().map((w) => w.body.name)).toEqual(['CERT']);
    expect(localNames()).toEqual(expect.arrayContaining(fakeKeys.map(([n]) => n)));
    expect(logs.join('\n')).toContain('cloud upload: secret APP_PEM kept local: holds a private key');
    expect(logs.join('\n')).not.toContain(MARK);
    credentialSet('APP_PEM', VALUE, true, 'allow');
    await handle!.pull();
    expect(secretWrites().map((w) => w.body.name)).toEqual(['CERT']);
    expect(localNames()).toContain('APP_PEM');
  });

  it('an unreadable git-backing secret list uploads no secret', async () => {
    credentialSet('DEPLOY_KEY', VALUE, true, 'allow');
    fs.writeFileSync(path.join(dataDir, 'git-secret-names.json'), '{not json');
    await start();
    expect(secretWrites()).toHaveLength(0);
    expect(localNames()).toContain('DEPLOY_KEY');
    expect(logs.join('\n')).toContain('the git-backing secret list could not be read');
  });

  it('when the member list cannot be read, nothing uploads', async () => {
    credentialSet('DEPLOY_KEY', VALUE, true, 'allow');
    await start(uploader({ listAgents: () => { throw new Error('registry unreadable'); } }));
    expect(secretWrites()).toHaveLength(0);
    expect(localNames()).toContain('DEPLOY_KEY');
    expect(logs.join('\n')).toContain('the member list of this computer could not be read; nothing is sent');
  });
});

describe('a secret value is never sent to a workspace that is not known to be unlocked', () => {
  // Every request of the pass, so a value anywhere (a URL, a header, a body) is seen.
  let sent: string[];
  const spy = (): DeviceUploader => uploader({ fetch: (async (u: string, i?: RequestInit) => { sent.push(`${i?.method} ${u} ${JSON.stringify(i?.headers)} ${String(i?.body ?? '')}`); return globalThis.fetch(u, i); }) as typeof fetch });
  const valueSends = () => sent.filter((x) => x.includes(MARK));
  beforeEach(() => { sent = []; });

  it.each([
    ['locked', { unlocked: false, until: null }, 'the workspace is locked'],
    ['the field is missing (a cloud that does not report the lock)', 'absent', 'the cloud does not say whether the workspace is unlocked'],
    ['until has passed', { unlocked: true, until: 1 }, 'the workspace is locked'],
    ['until is not a number', { unlocked: true, until: 'soon' }, 'the cloud does not say whether the workspace is unlocked'],
    ['unlocked is not a boolean', { unlocked: 'yes', until: null }, 'the cloud does not say whether the workspace is unlocked'],
  ])('%s: no request carries the value, nothing is recorded as sent, one log line', async (_n, lock, line) => {
    credentialSet('A_KEY', VALUE, true, 'allow');
    credentialSet('B_KEY', VALUE, true, 'allow');
    cloud.setReportedLock(lock);
    await start(spy());
    await handle!.pull();
    expect(valueSends()).toEqual([]);
    expect(secretWrites()).toEqual([]);
    expect(localNames()).toEqual(expect.arrayContaining(['A_KEY', 'B_KEY']));
    // Not sent, so not a lost reply: a later same-named secret of someone else is not taken for this upload.
    expect(readUploadState(stateFile).secrets.pending).toEqual({});
    expect(logs.filter((l) => l.includes(line))).toHaveLength(1);
    // Read once in each pass that has a value to send.
    expect(cloud.hits.bootstrap).toBe(2);
    cloud.setReportedLock({ unlocked: true, until: Date.now() + 60_000 });
    await handle!.pull();
    expect(cloudNamed('A_KEY')).toHaveLength(1);
    expect(localNames()).not.toContain('A_KEY');
  });

  it('a rotation (PATCH) is held back too, and goes up after the unlock', async () => {
    credentialSet('ROT', VALUE, true, 'allow');
    await start(spy());
    const id = cloudNamed('ROT')[0].id;
    await new Promise((r) => setTimeout(r, 5));
    credentialSet('ROT', `${VALUE}-2`, true, 'allow');
    sent = [];
    cloud.setLocked(true);
    await handle!.pull();
    expect(valueSends()).toEqual([]);
    expect(cloud.secrets.get(id)!.value).toBe(VALUE);
    expect(localNames()).toContain('ROT');
    cloud.setLocked(false);
    await handle!.pull();
    expect(cloud.secrets.get(id)!.value).toBe(`${VALUE}-2`);
  });

  it('a secret that never went up locked is not taken over when someone else makes an equal one', async () => {
    credentialSet('SAME', VALUE, true, 'allow');
    cloud.setLocked(true);
    await start(spy());
    cloud.secrets.set('theirs', { id: 'theirs', name: 'SAME', kind: 'static', valueVersion: 1, value: VALUE, updatedAt: Date.now(), expiresAt: null, networkPolicy: 'allow' });
    cloud.setLocked(false);
    await handle!.pull();
    expect(readUploadState(stateFile).secrets.uploaded.theirs?.own).not.toBe(true);
    expect(cloud.secrets.get('theirs')!.value).toBe(VALUE);
  });

  it('bootstrap unreadable: nothing is sent, said once; 429 ends the pass as throttled', async () => {
    credentialSet('A_KEY', VALUE, true, 'allow');
    cloud.faults.push({ route: 'bootstrap', mode: 'oversize' });
    await start(spy());
    expect(valueSends()).toEqual([]);
    expect(logs.filter((l) => l.includes('could not read whether the workspace is unlocked'))).toHaveLength(1);
    cloud.faults.push({ route: 'bootstrap', mode: 'status', status: 429, code: 'throttled' });
    await handle!.pull();
    expect(valueSends()).toEqual([]);
    expect(logs.some((l) => l.startsWith('cloud secret sync: the cloud answered 429 (too many requests); next pull in'))).toBe(true);
  });

  it('a workspace locked right after the read: the cloud refuses the write (403) and everything stays', async () => {
    credentialSet('A_KEY', VALUE, true, 'allow');
    cloud.onBootstrapRead(() => cloud.setLocked(true));
    await start(spy());
    expect(secretWrites()).toHaveLength(1);
    expect(localNames()).toContain('A_KEY');
    expect(logs.filter((l) => l.includes('workspace is locked'))).toHaveLength(1);
  });

  it('the machine slept in the middle of a pass: the lock is read again before the next value', async () => {
    credentialSet('A_KEY', VALUE, true, 'allow');
    credentialSet('B_KEY', VALUE, true, 'allow');
    const real = Date.now.bind(Date);
    let asleep = 0;
    const clock = vi.spyOn(Date, 'now').mockImplementation(() => real() + asleep);
    try {
      await start(uploader({ fetch: (async (u: string, i?: RequestInit) => {
        const r = await globalThis.fetch(u, i);
        if (i?.method === 'POST' && String(i.body).includes(MARK)) { asleep = 10_000; cloud.setLocked(true); }
        return r;
      }) as typeof fetch }));
    } finally { clock.mockRestore(); }
    expect(secretWrites().map((w) => w.body.name)).toHaveLength(1);
    expect(logs.filter((l) => l.includes('workspace is locked'))).toHaveLength(1);
  });

  it('the lock is fresh for 5 seconds on both clocks, never after the device clock went back', () => {
    const at = { mono: 1000, wall: 50_000 };
    expect(lockIsFresh(at, 6000, 55_000)).toBe(true);
    expect(lockIsFresh(at, 6001, 50_000)).toBe(false);
    expect(lockIsFresh(at, 1000, 55_001)).toBe(false);
    expect(lockIsFresh(at, 1000, 49_999)).toBe(false);
  });

  it('the end of the unlock is measured by the cloud clock; the device clock only without serverTime', () => {
    const at = (serverTime: unknown, until: unknown) => readDeviceWriteLock({ workspace: { deviceWrites: { unlocked: true, until } }, serverTime }, 100);
    // The device clock (5) is far behind: 1000 ms later the cloud is past the end.
    expect(unlockHolds(at(10_000, 11_000), 600, 5)).toBe(true);
    expect(unlockHolds(at(10_000, 11_000), 1100, 5)).toBe(false);
    expect(unlockHolds(at(undefined, 11_000), 0, 10_999)).toBe(true);
    expect(unlockHolds(at(undefined, 11_000), 0, 11_000)).toBe(false);
    expect(unlockHolds(at(10_000, null), 1e12, 1e15)).toBe(true);
  });

  it('a pass without a value to send does not read the lock', async () => {
    await start(spy());
    await handle!.pull();
    expect(cloud.hits.bootstrap).toBe(0);
  });
});

describe('failure paths keep the local copy', () => {
  it('a 429 on a value call during the pass (refresh or read-back) ends it as throttled: nothing more is sent, the next local copy stays, the sync backs off', async () => {
    credentialSet('T429_A', `${VALUE}-a`, true, 'allow');
    credentialSet('T429_B', `${VALUE}-b`, true, 'allow');
    cloud.faults.push({ route: 'value', mode: 'status', status: 429, code: 'throttled' });
    await start();
    expect(secretWrites()).toHaveLength(1);
    expect(localNames()).toContain('T429_B');
    expect(logs).toContain('cloud upload: the cloud answered 429; the rest waits for the backoff');
    expect(logs.some((l) => l.startsWith('cloud secret sync: the cloud answered 429 (too many requests); next pull in'))).toBe(true);
  });

  it('locked: no member, repository or secret is sent, everything stays; the next pull after unlock uploads', async () => {
    agents = [localAgent('alice', { gitRepos: ['https://github.com/acme/shop'] })];
    credentialSet('A_KEY', VALUE, true, 'allow');
    credentialSet('B_KEY', VALUE, true, 'allow');
    cloud.setLocked(true);
    await start();
    await handle!.pull();
    expect(cloud.writes).toEqual([]);
    expect(localNames()).toEqual(expect.arrayContaining(['A_KEY', 'B_KEY']));
    expect(logs.filter((l) => l.includes('workspace is locked'))).toHaveLength(1);
    cloud.setLocked(false);
    await handle!.pull();
    expect(localNames()).not.toContain('A_KEY');
    expect(cloud.members.size).toBe(1);
    expect(cloud.writes.map((w) => w.route)).toEqual(expect.arrayContaining(['members', 'repositories', 'secrets']));
  });

  it('an unlock that has ended by the cloud clock holds members back too', async () => {
    agents = [localAgent('alice')];
    cloud.setReportedLock({ unlocked: true, until: 1 });
    await start();
    expect(cloud.writes).toEqual([]);
  });

  it('a cloud that does not report the lock is asked as before: its 403 ends the pass', async () => {
    agents = [localAgent('alice', { gitRepos: ['https://github.com/acme/shop'] })];
    credentialSet('A_KEY', VALUE, true, 'allow');
    cloud.setLocked(true);
    cloud.setReportedLock('absent');
    await start();
    expect(cloud.writes.map((w) => w.route)).toEqual(['members']);
    expect(localNames()).toContain('A_KEY');
  });

  it('locked: a member that the workspace has already is still linked, and a rename there still arrives', async () => {
    agents = [localAgent('alice')];
    handle = startSync(deps(uploader(), { openSocket: realOpenSocket }));
    await handle.firstPull;
    const id = [...cloud.members.keys()][0];
    cloud.setLocked(true);
    const m = cloud.members.get(id)!;
    m.friendlyName = 'renamed-there';
    m.version = 2;
    agents.push(localAgent('new-one'));
    const sent = cloud.writes.length;
    cloud.signal();
    await until(() => agents[0].friendlyName === 'renamed-there');
    expect(cloud.writes).toHaveLength(sent);
  });

  it.each([
    ['bare 403', () => new Response(null, { status: 403 })],
    ['gateway JSON 403', () => new Response('{"message":"Forbidden"}', { status: 403 })],
    ['"forbidden" 403', () => new Response('{"error":{"code":"forbidden"}}', { status: 403 })],
    ['401', () => new Response(null, { status: 401 })],
  ])('%s on a write is never recorded against the item: members and secrets go up at a later pull', async (_n, reply) => {
    agents = [localAgent('alice')];
    credentialSet('A_KEY', VALUE, true, 'allow');
    let down: string | null = '/device/members';
    const up = uploader({ fetch: (async (u: string, i?: RequestInit) => (down && i?.method === 'POST' && String(u).endsWith(down) ? reply() : globalThis.fetch(u, i))) as typeof fetch });
    await start(up);
    expect(readUploadState(stateFile).members).toEqual({});
    down = '/device/secrets';
    await handle!.pull();
    expect(cloud.members.size).toBe(1);
    expect(readUploadState(stateFile).secrets.failed).toEqual({});
    expect(localNames()).toContain('A_KEY');
    down = null;
    await handle!.pull();
    expect(cloudNamed('A_KEY')).toHaveLength(1);
    expect(localNames()).not.toContain('A_KEY');
  });

  it('a bare HTTP 403 recorded by an older version is ignored on read, so the items go up; coded refusals stay', async () => {
    const [alice, bob] = agents = [
      localAgent('alice', { gitRepos: ['https://github.com/org/one', 'https://github.com/org/two'] } as Partial<Agent>),
      localAgent('bob'),
    ];
    credentialSet('STUCK', VALUE, true, 'allow');
    credentialSet('CODED', VALUE, true, 'allow');
    const at = (name: string) => credentialList().find((s) => s.name === name)!.created_at;
    const sig = (a: Agent) => `${a.friendlyName}\n${a.workFolder}`;
    const state = emptyUploadState();
    state.binding = { deviceId: FAKE_DEVICE, workspaceId: FAKE_WS };
    state.members[alice.id] = { name: 'alice', sig: sig(alice), refused: 'HTTP 403' };
    state.members[bob.id] = { name: 'bob', sig: sig(bob), refused: 'invalid_request' };
    state.members.linked = { name: 'l', sig: 'l', cloudId: 'mem-l', renameRefused: { name: 'l2', code: 'HTTP 403' } };
    state.members.linked2 = { name: 'm', sig: 'm', cloudId: 'mem-m', renameRefused: { name: 'm2', code: 'in_use' } };
    state.repositories['github.com/org/one'] = { refused: 'HTTP 403' };
    state.repositories['github.com/org/two'] = { refused: 'invalid_request' };
    state.secrets.failed.STUCK = { createdAt: at('STUCK'), code: 'HTTP 403' };
    state.secrets.failed.CODED = { createdAt: at('CODED'), code: 'devices_may_not_update' };
    writeUploadState(state, stateFile);
    const read = readUploadState(stateFile);
    expect(read.members.linked).toEqual({ name: 'l', sig: 'l', cloudId: 'mem-l' });
    expect(read.members.linked2.renameRefused).toEqual({ name: 'm2', code: 'in_use' });
    await start();
    expect([...cloud.members.values()].map((m) => m.friendlyName)).toEqual(['alice']);
    expect([...cloud.repositories.keys()]).toEqual(['github.com/org/one']);
    expect(secretWrites().map((w) => w.body.name)).toEqual(['STUCK']);
    expect(localNames()).toContain('CODED');
  });

  it('400: the local copy stays, the same record is not sent again, a new value is', async () => {
    credentialSet('BAD', VALUE, true, 'allow');
    cloud.faults.push({ route: 'secrets', mode: 'status', status: 400, code: 'invalid_request', field: 'usageNote' });
    await start();
    expect(localNames()).toContain('BAD');
    expect(secretWrites()).toHaveLength(1);
    await handle!.pull();
    expect(secretWrites()).toHaveLength(1);
    expect(logs.join('\n')).toContain('secret BAD was refused (invalid_request, field usageNote)');
    await new Promise((r) => setTimeout(r, 5));
    credentialSet('BAD', `${VALUE}-2`, true, 'allow');
    await handle!.pull();
    expect(secretWrites()).toHaveLength(2);
    expect(localNames()).not.toContain('BAD');
  });

  it('409 for a cloud secret of that name this device did not upload: the cloud one wins, nothing is written, local stays', async () => {
    credentialSet('TAKEN', VALUE, true, 'allow');
    // Added after the manifest pull so the upload sees no entry and gets the 409.
    let added = false;
    const up = uploader();
    await start({
      run: async (ctx) => {
        if (!added) { added = true; cloud.secrets.set('other', { id: 'other', name: 'TAKEN', kind: 'static', valueVersion: 1, value: `cloud-${MARK}`, updatedAt: Date.now() + 5, expiresAt: null }); }
        return up.run(ctx);
      },
    });
    expect(secretWrites()).toHaveLength(1);
    expect(cloud.writes.some((w) => w.method === 'PATCH')).toBe(false);
    expect(localNames()).toContain('TAKEN');
    expect(cloud.secrets.get('other')!.value).toBe(`cloud-${MARK}`);
    expect(logs.join('\n')).toContain('secret TAKEN stays local: this device already holds a cloud secret of that name');
    await handle!.pull();
    expect(secretWrites()).toHaveLength(1);
  });

  it('a lost reply (stored in the cloud, connection dropped): the next pass finds it by 409, reads it back and deletes; one cloud copy only', async () => {
    credentialSet('LOST', VALUE, true, 'allow');
    cloud.faults.push({ route: 'secrets', mode: 'drop-after-store' });
    await start();
    expect(localNames()).toContain('LOST');
    expect(readUploadState(stateFile).secrets.pending.LOST).toBeDefined();
    expect(readUploadState(stateFile).secrets.pending.LOST.cloudId).toBeUndefined();
    await handle!.pull();
    expect(cloudNamed('LOST')).toHaveLength(1);
    expect(localNames()).not.toContain('LOST');
    // The answer to this device's earlier POST: its own again, so a rotation uploads.
    const id = cloudNamed('LOST')[0].id;
    expect(readUploadState(stateFile).secrets.uploaded[id].own).toBe(true);
    await new Promise((r) => setTimeout(r, 10));
    credentialSet('LOST', `${VALUE}-2`, true, 'allow');
    await handle!.pull();
    expect(cloud.writes.filter((x) => x.method === 'PATCH')).toHaveLength(1);
    expect(cloudNamed('LOST')[0].value).toBe(`${VALUE}-2`);
    expect(localNames()).not.toContain('LOST');
  });

  it('a 409 for this pass\'s own POST is a secret someone else made first: even with the same value it is never taken over', async () => {
    credentialSet('SAMEVAL', VALUE, true, 'allow');
    let added = false;
    const up = uploader();
    await start({
      run: async (ctx) => {
        if (!added) { added = true; cloud.secrets.set('theirs', { id: 'theirs', name: 'SAMEVAL', kind: 'static', valueVersion: 1, value: VALUE, updatedAt: Date.now() + 5, expiresAt: null }); }
        return up.run(ctx);
      },
    });
    expect(secretWrites()).toHaveLength(1);
    expect(localNames()).not.toContain('SAMEVAL');
    expect(readUploadState(stateFile).secrets.uploaded.theirs.own).toBeUndefined();
    await new Promise((r) => setTimeout(r, 10));
    credentialSet('SAMEVAL', `${VALUE}-2`, true, 'allow');
    await handle!.pull();
    expect(cloud.writes.some((x) => x.method === 'PATCH')).toBe(false);
    expect(localNames()).toContain('SAMEVAL');
    expect(cloud.secrets.get('theirs')!.value).toBe(VALUE);
  });

  it('a second cloud secret of the name appearing during the read-back: the local copy stays', async () => {
    credentialSet('TWICE', VALUE, true, 'allow');
    const up = uploader({
      fetch: async (...a) => {
        const res = await globalThis.fetch(...a);
        const [url] = a as [string];
        if (String(url).endsWith('/value') && !cloud.secrets.has('dupe')) {
          cloud.secrets.set('dupe', { id: 'dupe', name: 'TWICE', kind: 'static', valueVersion: 1, value: 'other', updatedAt: Date.now(), expiresAt: null });
          store.applyManifest([...cloud.secrets.values()].map(({ id, name, kind, valueVersion, expiresAt, updatedAt }) => ({ id, name, kind, valueVersion, expiresAt, updatedAt })));
        }
        return res;
      },
    });
    await start(up);
    expect(secretWrites()).toHaveLength(1);
    expect(localNames()).toContain('TWICE');
    expect(logs.join('\n')).toContain('two cloud secrets of that name');
  });

  it('a network error before the cloud stored it: local stays, the next pass uploads once', async () => {
    credentialSet('NET', VALUE, true, 'allow');
    cloud.faults.push({ route: 'secrets', mode: 'drop-before-store' });
    await start();
    expect(localNames()).toContain('NET');
    expect(cloudNamed('NET')).toHaveLength(0);
    expect(logs.join('\n')).toContain('failed (network)');
    await handle!.pull();
    expect(cloudNamed('NET')).toHaveLength(1);
    expect(localNames()).not.toContain('NET');
  });

  it('a read-back mismatch keeps the local copy and logs no value', async () => {
    credentialSet('MISMATCH', VALUE, true, 'allow');
    const up = uploader();
    await start({
      run: async (ctx) => {
        for (const s of cloud.secrets.values()) cloud.corrupt.add(s.id);
        cloud.corrupt.add('up-1');
        return up.run(ctx);
      },
    });
    expect(cloudNamed('MISMATCH')).toHaveLength(1);
    expect(localNames()).toContain('MISMATCH');
    expect(logs.join('\n')).toContain('read-back did not match');
    expect(logs.join('\n')).not.toContain(MARK);
  });

  it('a failed read-back (503) keeps the local copy; the next pass reads back again without a second upload', async () => {
    credentialSet('AUDIT', VALUE, true, 'allow');
    // Every value read of this pass fails (the sync's own fetch and the read-back).
    for (let i = 0; i < 4; i++) cloud.faults.push({ route: 'value', mode: 'status', status: 503, code: 'audit_unavailable' });
    await start();
    expect(cloud.faults.length).toBeLessThan(4);
    cloud.faults.length = 0;
    expect(localNames()).toContain('AUDIT');
    await handle!.pull();
    expect(secretWrites()).toHaveLength(1);
    expect(localNames()).not.toContain('AUDIT');
  });

  it('a crash between the 201 and the delete: after a restart no second upload; read back by the recorded id, then deleted', async () => {
    credentialSet('CRASH', VALUE, true, 'allow');
    const dying = uploader({ deleteLocal: () => { throw Object.assign(new Error('process died'), { code: 'EDIED' }); } });
    await start(dying);
    expect(localNames()).toContain('CRASH');
    const pending = readUploadState(stateFile).secrets.pending.CRASH;
    expect(pending.cloudId).toBe(cloudNamed('CRASH')[0].id);
    await restart();
    expect(secretWrites()).toHaveLength(1);
    expect(cloudNamed('CRASH')).toHaveLength(1);
    expect(localNames()).not.toContain('CRASH');
  });

  it('a crash after the POST was sent but before its answer was recorded: the restart matches by 409 + read-back, one cloud copy', async () => {
    credentialSet('HALF', VALUE, true, 'allow');
    cloud.faults.push({ route: 'secrets', mode: 'drop-after-store' });
    await start();
    await restart();
    expect(cloudNamed('HALF')).toHaveLength(1);
    expect(localNames()).not.toContain('HALF');
  });

  it('a set during the upload is never lost: the new value stays, then goes up as a rotation', async () => {
    credentialSet('RACE', VALUE, true, 'allow');
    let raced = false;
    const up = uploader({
      deleteLocal: (cand) => {
        if (!raced) { raced = true; credentialSet('RACE', `${VALUE}-new`, true, 'allow'); }
        return deleteLocalAfterCloudReceipt(cand);
      },
    });
    await start(up);
    expect(localNames()).toContain('RACE');
    await handle!.pull();
    expect(cloud.writes.some((w) => w.method === 'PATCH')).toBe(true);
    expect(cloudNamed('RACE')[0].value).toBe(`${VALUE}-new`);
    expect(localNames()).not.toContain('RACE');
  });

  it('a lost reply while the manifest lags: POST, then 409 with the entry still unlisted keeps the local copy; once listed it is read back and deleted; one cloud copy', async () => {
    credentialSet('LAG', VALUE, true, 'allow');
    cloud.setManifestLag(2);
    cloud.faults.push({ route: 'secrets', mode: 'drop-after-store' });
    await start();
    expect(localNames()).toContain('LAG');
    await handle!.pull();
    expect(secretWrites()).toHaveLength(2);
    expect(logs.join('\n')).toContain('secret LAG: the workspace says this device holds a secret of that name, but it is not listed yet');
    expect(localNames()).toContain('LAG');
    await handle!.pull();
    expect(secretWrites()).toHaveLength(2);
    expect(cloudNamed('LAG')).toHaveLength(1);
    expect(localNames()).not.toContain('LAG');
  });

  it('a policy change during the upload (created_at kept) keeps the local record; the stricter policy is what it resolves with after', async () => {
    credentialSet('UPD', VALUE, true, 'allow');
    let changed = false;
    const up = uploader({
      deleteLocal: (cand) => {
        if (!changed) { changed = true; credentialUpdate('UPD', { network_policy: 'deny' }); }
        return deleteLocalAfterCloudReceipt(cand);
      },
    });
    await start(up);
    expect(localNames()).toContain('UPD');
    await handle!.pull();
    expect(localNames()).not.toContain('UPD');
    expect(await resolveCommandSecret('UPD', 'x')).toMatchObject({ meta: { network_policy: 'deny' } });
  });

  it('a rotation whose PATCH was lost is sent again at the next pass, then read back and deleted', async () => {
    credentialSet('PLOST', VALUE, true, 'allow');
    await start();
    await new Promise((r) => setTimeout(r, 10));
    credentialSet('PLOST', `${VALUE}-2`, true, 'allow');
    cloud.faults.push({ route: 'patch', mode: 'drop-before-store' });
    await handle!.pull();
    expect(localNames()).toContain('PLOST');
    await handle!.pull();
    expect(cloud.writes.filter((w) => w.method === 'PATCH')).toHaveLength(2);
    expect(cloudNamed('PLOST')[0].value).toBe(`${VALUE}-2`);
    expect(localNames()).not.toContain('PLOST');
  });

  it('the delete waits until the new id is listed for this device (index lag): until then the local copy stays and resolves', async () => {
    credentialSet('LISTED', VALUE, true, 'allow');
    cloud.setManifestLag(2);
    await start();
    expect(secretWrites()).toHaveLength(1);
    expect(localNames()).toContain('LISTED');
    expect(await resolveCommandSecret('LISTED', 'x')).toMatchObject({ plaintext: VALUE });
    expect(logs.join('\n')).toContain('is not listed for this device yet');
    await handle!.pull();
    await handle!.pull();
    expect(secretWrites()).toHaveLength(1);
    expect(localNames()).not.toContain('LISTED');
    expect(await resolveCommandSecret('LISTED', 'x')).toMatchObject({ plaintext: VALUE, meta: { source: 'cloud' } });
  });

  it('a cloud copy detached here during the upload: the local copy stays, so the name still resolves', async () => {
    credentialSet('DETACHED', VALUE, true, 'allow');
    // Detached here (as a local delete of the name does) right after the new id is listed.
    const base = uploader();
    const up: DeviceUploader = {
      run: (ctx) => base.run({
        ...ctx,
        refreshManifest: async () => {
          await ctx.refreshManifest();
          if (ctx.store.manifestNamed('DETACHED').length > 0) ctx.store.detachName('DETACHED');
        },
      }),
    };
    await start(up);
    expect(cloudNamed('DETACHED')).toHaveLength(1);
    expect(localNames()).toContain('DETACHED');
    expect(await resolveCommandSecret('DETACHED', 'x')).toMatchObject({ plaintext: VALUE });
    expect(logs.join('\n')).toContain('is detached on this device; the local copy stays');
  });

  it('a crash right after the local delete: the policy was saved first, so after a restart the scoped deny secret still refuses other members', async () => {
    agents = [localAgent('alice'), localAgent('bob')];
    credentialSet('SAVED', VALUE, true, 'deny', ['alice']);
    const dying = uploader({ deleteLocal: (cand) => { const r = deleteLocalAfterCloudReceipt(cand); throw Object.assign(new Error(`died after ${r}`), { code: 'EDIED' }); } });
    await start(dying);
    expect(localNames()).not.toContain('SAVED');
    await restart(null);
    expect(await resolveCommandSecret('SAVED', 'bob')).toHaveProperty('denied');
    expect(await resolveCommandSecret('SAVED', 'alice')).toMatchObject({ plaintext: VALUE, meta: { network_policy: 'deny' } });
  });

  it('two cloud secrets of the name in the manifest: refused loudly, local stays, nothing sent', async () => {
    credentialSet('DUP', VALUE, true, 'allow');
    cloud.secrets.set('d1', { id: 'd1', name: 'DUP', kind: 'static', valueVersion: 1, value: 'x', updatedAt: Date.now(), expiresAt: null });
    cloud.secrets.set('d2', { id: 'd2', name: 'DUP', kind: 'static', valueVersion: 1, value: 'y', updatedAt: Date.now(), expiresAt: null });
    await start();
    expect(secretWrites()).toHaveLength(0);
    expect(localNames()).toContain('DUP');
    expect(logs.join('\n')).toContain('two cloud secrets of that name');
  });
});

describe('rotation', () => {
  it('a newer local value of an uploaded secret is PATCHed, read back, and removed', async () => {
    credentialSet('ROT', VALUE, true, 'deny');
    await start();
    await new Promise((r) => setTimeout(r, 10));
    credentialSet('ROT', `${VALUE}-2`, true, 'allow');
    await handle!.pull();
    const patch = cloud.writes.find((w) => w.method === 'PATCH');
    expect(patch?.body).toEqual({ value: `${VALUE}-2` });
    expect(localNames()).not.toContain('ROT');
    const r = await resolveCommandSecret('ROT', 'any');
    // The policy it was uploaded with (deny) stays: never loosened by the rotation.
    expect(r).toMatchObject({ plaintext: `${VALUE}-2`, meta: { network_policy: 'deny' } });
  });

  it('a rotation to a stricter local policy and narrower members is kept after the local delete', async () => {
    agents = [localAgent('alice'), localAgent('bob')];
    credentialSet('TIGHTEN', VALUE, true, 'allow');
    await start();
    await new Promise((r) => setTimeout(r, 10));
    credentialSet('TIGHTEN', `${VALUE}-2`, true, 'deny', ['alice']);
    await handle!.pull();
    expect(localNames()).not.toContain('TIGHTEN');
    expect(await resolveCommandSecret('TIGHTEN', 'alice')).toMatchObject({ plaintext: `${VALUE}-2`, meta: { network_policy: 'deny', allowedMembers: ['alice'] } });
    expect(await resolveCommandSecret('TIGHTEN', 'bob')).toHaveProperty('denied');
  });

  it('403 devices_may_not_update is surfaced, the local copy stays, and it is not sent again', async () => {
    credentialSet('LOCKED_ROT', VALUE, true, 'allow');
    await start();
    cloudNamed('LOCKED_ROT')[0].devicesMayUpdate = false;
    await new Promise((r) => setTimeout(r, 10));
    credentialSet('LOCKED_ROT', `${VALUE}-2`, true, 'allow');
    await handle!.pull();
    await handle!.pull();
    expect(cloud.writes.filter((w) => w.method === 'PATCH')).toHaveLength(1);
    expect(localNames()).toContain('LOCKED_ROT');
    expect(logs.join('\n')).toContain('turned off device updates');
  });
});

describe('policy and members survive the migration', () => {
  it('a deny secret scoped to one member: uploaded with the member link; after the local delete it still denies and refuses other members', async () => {
    agents = [localAgent('alice'), localAgent('bob')];
    credentialSet('SCOPED', VALUE, true, 'deny', ['alice']);
    await start();
    const body = secretWrites()[0].body;
    const aliceId = [...cloud.members.values()].find((m) => m.friendlyName === 'alice')!.id;
    expect(body).toMatchObject({ networkPolicy: 'deny', members: [aliceId] });
    expect(localNames()).not.toContain('SCOPED');
    expect(await resolveCommandSecret('SCOPED', 'alice')).toMatchObject({ plaintext: VALUE, meta: { network_policy: 'deny', allowedMembers: ['alice'] } });
    expect(await resolveCommandSecret('SCOPED', 'bob')).toEqual({ denied: "Credential 'SCOPED' is not accessible to member 'bob'. Allowed: alice" });
    // And after a restart (policy read from the state file).
    await restart();
    expect(await resolveCommandSecret('SCOPED', 'bob')).toEqual({ denied: "Credential 'SCOPED' is not accessible to member 'bob'. Allowed: alice" });
  });

  it('a member limit naming a member not in the workspace from this device stays local', async () => {
    agents = [localAgent('alice'), localAgent('remote1', { agentType: 'remote' })];
    credentialSet('REMOTE_ONLY', VALUE, true, 'allow', ['remote1']);
    await start();
    expect(secretWrites()).toHaveLength(0);
    expect(localNames()).toContain('REMOTE_ONLY');
    expect(logs.join('\n')).toContain('member remote1 stays local: it runs on another host');
    expect(logs.join('\n')).toContain('secret REMOTE_ONLY stays local: member remote1 is not in the workspace');
  });

  it('a local record stored with the removed confirm policy goes up as confirm and runs with the confirm warning marker', async () => {
    credentialSet('OLDCONF', VALUE, true, 'allow');
    const file = path.join(dataDir, 'credentials.json');
    const raw = JSON.parse(fs.readFileSync(file, 'utf-8'));
    raw.credentials.OLDCONF.network_policy = 'confirm';
    fs.writeFileSync(file, JSON.stringify(raw));
    await start();
    expect(secretWrites()[0].body.networkPolicy).toBe('confirm');
    expect(await resolveCommandSecret('OLDCONF', 'x')).toMatchObject({ meta: { network_policy: 'allow', migratedFrom: 'confirm' } });
  });
});

describe('members and repositories', () => {
  it('uploads local members once (never remote ones), without project or repository ids; they stay local', async () => {
    agents = [localAgent('alice', { llmProvider: 'codex', gitAccess: 'security' } as Partial<Agent>), localAgent('far', { agentType: 'remote' })];
    await start();
    const w = cloud.writes.filter((x) => x.route === 'members');
    expect(w).toHaveLength(1);
    expect(w[0].body).toMatchObject({ friendlyName: 'alice', llmProvider: 'codex' });
    expect(w[0].body.gitAccess).toBeUndefined();
    for (const k of ['deviceId', 'projectId', 'repositoryId']) expect(w[0].body[k]).toBeUndefined();
    await handle!.pull();
    expect(cloud.writes.filter((x) => x.route === 'members')).toHaveLength(1);
  });

  it('409 name_taken for a member is recorded and not sent again', async () => {
    cloud.members.set('m0', { id: 'm0', friendlyName: 'alice', deviceId: 'dev-other' });
    agents = [localAgent('alice')];
    await start();
    await handle!.pull();
    expect(cloud.writes.filter((x) => x.route === 'members')).toHaveLength(1);
    expect(readUploadState(stateFile).members['id-alice'].refused).toBe('name_taken');
  });

  it('uploads repository URLs with userinfo, query and fragment removed (a token in the URL never leaves), no bare owner/repo; 200 for an existing one is recorded', async () => {
    cloud.repositories.set('github.com/org/existing', { id: 'r-old', url: 'https://github.com/org/existing' });
    const TOKEN = `ghp_FAKE${MARK}`;
    agents = [localAgent('alice', { gitRepos: [
      'https://github.com/Org/Existing.git',
      'git@bitbucket.org:team/app.git',
      'org/bare',
      `https://${TOKEN}@github.com/org/tok.git`,
      `https://user:${TOKEN}@github.com/org/pass.git`,
      `https://github.com/org/q.git?access_token=${TOKEN}#${TOKEN}`,
      `ssh://${TOKEN}@github.com/org/ssh.git`,
      `${TOKEN}@github.com:org/scp.git`,
      '*',
    ] })];
    await start();
    const w = cloud.writes.filter((x) => x.route === 'repositories');
    expect(w.map((x) => x.body)).toEqual([
      { url: 'https://github.com/Org/Existing.git', vcsProvider: 'github' },
      { url: 'git@bitbucket.org:team/app.git', vcsProvider: 'bitbucket' },
      { url: 'https://github.com/org/tok.git', vcsProvider: 'github' },
      { url: 'https://github.com/org/pass.git', vcsProvider: 'github' },
      { url: 'https://github.com/org/q.git', vcsProvider: 'github' },
      { url: 'ssh://github.com/org/ssh.git', vcsProvider: 'github' },
    ]);
    // The token never leaves: not in any request body, the state file or a log line.
    expect(JSON.stringify(cloud.writes)).not.toContain(MARK);
    expect(fs.readFileSync(stateFile, 'utf-8')).not.toContain(MARK);
    expect(logs.join('\n')).not.toContain(MARK);
    expect(logs.join('\n')).toContain('its scp-style URL names a user other than git');
    const st = readUploadState(stateFile).repositories;
    expect(st['github.com/org/existing']).toEqual({ cloudId: 'r-old' });
    expect(st['bitbucket.org/team/app'].cloudId).toMatch(/^repo-/);
  });

  it('repositoryKey follows the cloud match key', () => {
    expect(repositoryKey('https://user@GitHub.com/Org/Repo.git/')).toBe('github.com/org/repo');
    expect(repositoryKey('git@github.com:org/repo.git')).toBe('github.com/org/repo');
    expect(repositoryKey('ssh://git@host:2222/a/b')).toBe('host:2222/a/b');
    expect(repositoryKey('org/repo')).toBeNull();
    expect(repositoryBody('https://user@github.com/o/r', undefined)).toEqual({ key: 'github.com/o/r', body: { url: 'https://github.com/o/r', vcsProvider: 'github' } });
    expect(repositoryBody('https://git.example.internal/o/r', undefined)).toEqual({ skip: 'its VCS provider is not known' });
    expect(memberBody(localAgent('bad name'))).toEqual({ skip: 'its name has characters the workspace does not accept' });
  });
});

describe('an unreadable upload state file fails closed', () => {
  it('at startup: no cloud value resolves and nothing is uploaded, so a migrated scoped deny secret reaches no member; fixing the file recovers at the next pull, no restart', async () => {
    agents = [localAgent('alice'), localAgent('bob')];
    credentialSet('SCOPED', VALUE, true, 'deny', ['alice']);
    await start();
    expect(localNames()).not.toContain('SCOPED');
    const good = fs.readFileSync(stateFile, 'utf-8');
    fs.writeFileSync(stateFile, '{"version":1,"secrets":');
    const before = fs.readFileSync(stateFile);
    credentialSet('LATER', VALUE, true, 'allow');
    const writes = cloud.writes.length;
    await restart();
    expect(logs.join('\n')).toContain(`cloud upload state ${stateFile} could not be read (not valid JSON)`);
    expect(logs.join('\n')).toContain('To recover, fix that file');
    for (const m of ['bob', 'alice', 'any']) {
      const r = await resolveCommandSecret('SCOPED', m);
      expect(r === null || !('plaintext' in (r as object))).toBe(true);
    }
    expect(cloud.writes.length).toBe(writes);
    expect(localNames()).toContain('LATER');
    expect(fs.readFileSync(stateFile).equals(before)).toBe(true);
    // Fixed: read again at the next pull.
    fs.writeFileSync(stateFile, good);
    await handle!.pull();
    expect(logs.join('\n')).toContain('the upload state file reads again');
    expect(await resolveCommandSecret('SCOPED', 'bob')).toHaveProperty('denied');
    expect(await resolveCommandSecret('SCOPED', 'alice')).toMatchObject({ plaintext: VALUE, meta: { network_policy: 'deny' } });
  });

  it('during a run: the pass writes nothing (no upload, the file is not overwritten); the policy already in memory still holds', async () => {
    agents = [localAgent('alice'), localAgent('bob')];
    credentialSet('SCOPED', VALUE, true, 'deny', ['alice']);
    await start();
    fs.writeFileSync(stateFile, 'not json');
    credentialSet('LATER', VALUE, true, 'allow');
    const n = cloud.writes.length;
    await handle!.pull();
    expect(cloud.writes.length).toBe(n);
    expect(fs.readFileSync(stateFile, 'utf-8')).toBe('not json');
    expect(localNames()).toContain('LATER');
    expect(logs.join('\n')).toContain('could not be read (not valid JSON)');
    expect(await resolveCommandSecret('SCOPED', 'bob')).toHaveProperty('denied');
  });

  it('a missing file is an empty state; any other read error throws naming the file', () => {
    expect(readUploadState(path.join(tmp, 'absent.json')).secrets.uploaded).toEqual({});
    const dir = path.join(tmp, 'is-a-dir');
    fs.mkdirSync(dir);
    expect(() => readUploadState(dir)).toThrow(dir);
    fs.writeFileSync(path.join(tmp, 'arr.json'), '[]');
    expect(() => readUploadState(path.join(tmp, 'arr.json'))).toThrow('not a JSON object');
  });
});

describe('manifest policy and scope apply to every cloud secret', () => {
  /** This device's members as the cloud knows them (as recorded when they were uploaded). */
  function knownMembers(map: Record<string, string>): void {
    const st = emptyUploadState();
    for (const [name, cloudId] of Object.entries(map)) st.members[`id-${name}`] = { name, sig: name, cloudId };
    writeUploadState(st, stateFile);
    // The local members those records belong to (names are read from the members, by local id).
    agents = Object.keys(map).map((name) => localAgent(name));
    store = newStore();
  }
  function dash(id: string, name: string, over: Record<string, unknown> = {}): void {
    cloud.secrets.set(id, { id, name, kind: 'static', valueVersion: 1, value: VALUE, updatedAt: Date.now() + 60_000, expiresAt: null, ...over } as any);
  }

  it('a dashboard-created deny secret is denied (network policy deny)', async () => {
    dash('d1', 'DASH_DENY', { networkPolicy: 'deny' });
    await start(null);
    expect(await resolveCommandSecret('DASH_DENY', 'x')).toMatchObject({ plaintext: VALUE, meta: { network_policy: 'deny', allowedMembers: '*' } });
  });

  it('deviceLinked false: only the listed members; an unlisted or unknown member is refused', async () => {
    knownMembers({ alice: 'c-alice', bob: 'c-bob' });
    dash('d2', 'SCOPED_CLOUD', { networkPolicy: 'allow', deviceLinked: false, members: ['c-alice', 'c-unknown'] });
    await start(null);
    expect(await resolveCommandSecret('SCOPED_CLOUD', 'alice')).toMatchObject({ plaintext: VALUE, meta: { allowedMembers: ['alice'] } });
    expect(await resolveCommandSecret('SCOPED_CLOUD', 'bob')).toEqual({ denied: "Credential 'SCOPED_CLOUD' is not accessible to member 'bob'. Allowed: alice" });
  });

  it('deviceLinked false with an empty member list: nobody may use it', async () => {
    knownMembers({ alice: 'c-alice' });
    dash('d3', 'NOBODY', { networkPolicy: 'allow', deviceLinked: false, members: [] });
    await start(null);
    expect(await resolveCommandSecret('NOBODY', 'alice')).toEqual({ denied: "Credential 'NOBODY' is not accessible to member 'alice'. Allowed: none" });
  });

  it('deviceLinked true: every member, whatever members lists', async () => {
    knownMembers({ alice: 'c-alice' });
    dash('d4', 'LINKED', { networkPolicy: 'allow', deviceLinked: true, members: ['c-alice'] });
    await start(null);
    expect(await resolveCommandSecret('LINKED', 'anyone')).toMatchObject({ plaintext: VALUE, meta: { allowedMembers: '*', network_policy: 'allow' } });
  });

  it('intersection with a local scope: local [alice, bob] and cloud [alice, carol] -> alice only; local deny beats cloud allow', async () => {
    knownMembers({ alice: 'c-alice', bob: 'c-bob', carol: 'c-carol' });
    credentialSet('BOTH', 'local-older', true, 'deny', ['alice', 'bob']);
    dash('d5', 'BOTH', { networkPolicy: 'allow', deviceLinked: false, members: ['c-alice', 'c-carol'] });
    await start(null);
    expect(await resolveCommandSecret('BOTH', 'alice')).toMatchObject({ plaintext: VALUE, meta: { network_policy: 'deny', allowedMembers: ['alice'] } });
    expect(await resolveCommandSecret('BOTH', 'bob')).toHaveProperty('denied');
    expect(await resolveCommandSecret('BOTH', 'carol')).toHaveProperty('denied');
  });

  it('a policy tightened in the dashboard takes effect at the next changeSeq pull, without a restart', async () => {
    dash('d6', 'TIGHTEN_CLOUD', { networkPolicy: 'allow' });
    handle = startSync(deps(null, { openSocket: realOpenSocket }));
    await until(() => store.lookup('TIGHTEN_CLOUD').status === 'found' && (store.lookup('TIGHTEN_CLOUD') as { value?: string }).value !== undefined);
    expect(await resolveCommandSecret('TIGHTEN_CLOUD', 'x')).toMatchObject({ meta: { network_policy: 'allow' } });
    (cloud.secrets.get('d6') as any).networkPolicy = 'deny';
    (cloud.secrets.get('d6') as any).deviceLinked = false;
    (cloud.secrets.get('d6') as any).members = [];
    cloud.signal();
    await until(() => (store.manifestNamed('TIGHTEN_CLOUD')[0]?.entry as any)?.networkPolicy === 'deny');
    expect(await resolveCommandSecret('TIGHTEN_CLOUD', 'x')).toHaveProperty('denied');
    expect(cloud.hits.health).toBe(0);
  });

  it('logs the changeSeq difference, the new manifest and each secret change (names, ids, policies; never the value); nothing per-secret when unchanged', async () => {
    dash('d10', 'OBSERVED', { networkPolicy: 'allow' });
    handle = startSync(deps(null, { openSocket: realOpenSocket }));
    await until(() => logs.some((l) => l.startsWith('cloud secret OBSERVED (d10) added: policy allow, members all')));
    expect(logs.some((l) => /^cloud secret sync: new manifest [0-9a-f]{32} \(1 secrets\)$/.test(l))).toBe(true);
    await until(() => cloud.hits.pongs >= 1);
    await handle.pull();
    const mark = logs.length;
    (cloud.secrets.get('d10') as any).networkPolicy = 'deny';
    cloud.signal();
    await until(() => logs.some((l) => l === 'cloud secret OBSERVED (d10): policy changed from allow to deny'));
    const after = logs.slice(mark);
    expect(after[0]).toBe(`cloud secret sync: changeSeq ${cloud.changeSeq()} (from the pong) differs from the last handled ${cloud.changeSeq() - 1}; pulling in 0s`);
    expect(after.filter((l) => l.startsWith('cloud secret sync: new manifest '))).toHaveLength(1);
    // A changeSeq move with nothing in the manifest changed: one 304 line, no per-secret lines.
    const mark2 = logs.length;
    cloud.signal();
    await until(() => logs.slice(mark2).includes('cloud secret sync: manifest unchanged (304)'));
    await handle.pull();
    expect(logs.slice(mark2).filter((l) => l.startsWith('cloud secret OBSERVED'))).toHaveLength(0);
    // Members and removal.
    (cloud.secrets.get('d10') as any).deviceLinked = false;
    (cloud.secrets.get('d10') as any).members = [];
    cloud.signal();
    await until(() => logs.includes('cloud secret OBSERVED (d10): members changed from all to none'));
    cloud.secrets.delete('d10');
    cloud.signal();
    await until(() => logs.includes('cloud secret OBSERVED (d10) removed'));
    expect(logs.join('\n')).not.toContain(VALUE);
    expect(logs.join('\n')).not.toContain(FAKE_CREDENTIAL);
  });

  it('a manifest without the policy and scope fields fails closed: no member may use it, logged once per secret', async () => {
    cloud.setLegacyManifest(true);
    dash('d7', 'LEGACY', {});
    await start(null);
    expect(await resolveCommandSecret('LEGACY', 'x')).toEqual({ denied: expect.stringContaining('Allowed: none') });
    await handle!.pull();
    expect(logs.filter((l) => l === 'cloud secret LEGACY: the cloud sent no network policy; treated as deny')).toHaveLength(1);
    expect(logs.filter((l) => l === 'cloud secret LEGACY: the cloud sent no member scope; no member may use it')).toHaveLength(1);
  });

  it('an unknown policy value is deny and logged once (the value not printed); a malformed scope allows nobody', async () => {
    dash('d8', 'ODD', { networkPolicy: 'block-everything' });
    dash('d9', 'BADSCOPE', { networkPolicy: 'allow', deviceLinked: 'yes', members: [] });
    await start(null);
    await handle!.pull();
    expect(await resolveCommandSecret('ODD', 'x')).toMatchObject({ meta: { network_policy: 'deny' } });
    expect(logs.filter((l) => l.includes('cloud secret ODD: the cloud sent a network policy this device does not know; treated as deny'))).toHaveLength(1);
    expect(logs.join('\n')).not.toContain('block-everything');
    expect(await resolveCommandSecret('BADSCOPE', 'x')).toHaveProperty('denied');
    expect(logs.join('\n')).toContain('cloud secret BADSCOPE: the cloud sent a member scope this device cannot read');
  });
});

describe('a member the cloud already has: its id comes from bootstrap', () => {
  /** A cloud secret only the given cloud member ids may use. */
  function memberScoped(name: string, ids: string[]): void {
    cloud.secrets.set(`s-${name}`, { id: `s-${name}`, name, kind: 'static', valueVersion: 1, value: VALUE, updatedAt: Date.now() + 60_000, expiresAt: null, networkPolicy: 'allow', deviceLinked: false, members: ids } as any);
  }
  const rec = () => readUploadState(stateFile).members['id-alice'];

  it('409 name_taken: bootstrap gives this device\'s id, recorded; a member-scoped secret now allows that member and no other', async () => {
    agents = [localAgent('alice')];
    cloud.members.set('m-alice', { id: 'm-alice', friendlyName: 'alice', deviceId: FAKE_DEVICE, workFolder: agents[0].workFolder });
    cloud.members.set('m-bob', { id: 'm-bob', friendlyName: 'bob', deviceId: FAKE_DEVICE });
    memberScoped('SCOPED_M', ['m-alice']);
    await start();
    expect(rec()).toMatchObject({ name: 'alice', cloudId: 'm-alice' });
    expect(cloud.hits.bootstrap).toBe(1);
    expect(await resolveCommandSecret('SCOPED_M', 'alice')).toMatchObject({ plaintext: VALUE, meta: { allowedMembers: ['alice'] } });
    expect(await resolveCommandSecret('SCOPED_M', 'bob')).toHaveProperty('denied');
    expect(logs.join('\n')).toContain('member alice is already in the workspace on this device (name_taken); linked by its work folder');
    expect(agents[0].cloudMember).toEqual({ id: 'm-alice', deviceId: FAKE_DEVICE });
    // Recorded once: later passes neither POST it again nor read bootstrap again.
    await handle!.pull();
    expect(cloud.writes.filter((x) => x.route === 'members')).toHaveLength(1);
    expect(cloud.hits.bootstrap).toBe(1);
    // Survives a restart (from the journal).
    await restart();
    expect(await resolveCommandSecret('SCOPED_M', 'alice')).toMatchObject({ plaintext: VALUE });
  });

  it('each good bootstrap reply goes to onBootstrap with the credential it was read with (the command keys refresh)', async () => {
    agents = [localAgent('alice')];
    cloud.members.set('m-alice', { id: 'm-alice', friendlyName: 'alice', deviceId: FAKE_DEVICE, workFolder: agents[0].workFolder });
    cloud.setCommandKeys([{ kid: 'k1', alg: 'ES256', publicKey: 'AA==' }]);
    const seen: { keys: unknown; deviceId: string }[] = [];
    await start(uploader({ onBootstrap: (body, c) => { seen.push({ keys: body.commandKeys, deviceId: c.deviceId }); } }));
    expect(cloud.hits.bootstrap).toBe(1);
    expect(seen).toEqual([{ keys: [{ kid: 'k1', alg: 'ES256', publicKey: 'AA==' }], deviceId: FAKE_DEVICE }]);
  });

  it('a throwing onBootstrap never fails the pass', async () => {
    agents = [localAgent('alice')];
    cloud.members.set('m-alice', { id: 'm-alice', friendlyName: 'alice', deviceId: FAKE_DEVICE, workFolder: agents[0].workFolder });
    await start(uploader({ onBootstrap: () => { throw Object.assign(new Error('x'), { code: 'EACCES' }); } }));
    expect(rec()).toMatchObject({ cloudId: 'm-alice' });
    expect(logs.filter((l) => l.includes("the bootstrap reply's command keys could not be stored (EACCES)"))).toHaveLength(1);
  });

  it('a member of the same name on another device is never matched: stays unmapped and denied', async () => {
    agents = [localAgent('alice')];
    cloud.members.set('m-far', { id: 'm-far', friendlyName: 'alice', deviceId: 'dev-other', workFolder: agents[0].workFolder });
    memberScoped('FAR_M', ['m-far']);
    await start();
    expect(rec().cloudId).toBeUndefined();
    expect(rec().refused).toBe('name_taken');
    expect(await resolveCommandSecret('FAR_M', 'alice')).toHaveProperty('denied');
    expect(logs.filter((l) => l.includes('member alice is NOT linked to the workspace (name_taken): no member of this device in the workspace has its work folder'))).toHaveLength(1);
  });

  it('migration matches on this device and the work folder, never the name: a same-named member in another folder is not linked', async () => {
    agents = [localAgent('alice'), localAgent('bob')];
    // The cloud's "alice" on this device lives in bob's folder: a name match would link the wrong member.
    cloud.members.set('m-x', { id: 'm-x', friendlyName: 'alice', deviceId: FAKE_DEVICE, workFolder: agents[1].workFolder });
    memberScoped('NAME_M', ['m-x']);
    cloud.faults.push({ route: 'members', mode: 'status', status: 409, code: 'name_taken' });
    cloud.faults.push({ route: 'members', mode: 'status', status: 409, code: 'folder_taken' });
    await start();
    expect(rec().cloudId).toBeUndefined();
    expect(agents[0].cloudMember).toBeUndefined();
    expect(readUploadState(stateFile).members['id-bob'].cloudId).toBe('m-x');
    expect(agents[1].cloudMember).toEqual({ id: 'm-x', deviceId: FAKE_DEVICE });
    expect(await resolveCommandSecret('NAME_M', 'alice')).toHaveProperty('denied');
    expect(await resolveCommandSecret('NAME_M', 'bob')).toMatchObject({ plaintext: VALUE });
  });

  it('ambiguous (two members of this device in the folder) stays unlinked, logged loudly once; never picks one', async () => {
    agents = [localAgent('alice')];
    cloud.members.set('m-a1', { id: 'm-a1', friendlyName: 'alice', deviceId: FAKE_DEVICE, workFolder: agents[0].workFolder });
    cloud.members.set('m-a2', { id: 'm-a2', friendlyName: 'alice2', deviceId: FAKE_DEVICE, workFolder: `${agents[0].workFolder}/` });
    memberScoped('AMB_M', ['m-a1', 'm-a2']);
    await start();
    expect(rec().cloudId).toBeUndefined();
    expect(agents[0].cloudMember).toBeUndefined();
    expect(await resolveCommandSecret('AMB_M', 'alice')).toHaveProperty('denied');
    expect(logs.filter((l) => l.includes('member alice is NOT linked to the workspace (name_taken): more than one member of this device in the workspace has its work folder'))).toHaveLength(1);
  });

  it('bootstrap unreadable (503): stays denied with one log line; the pass after a restart reads it again', async () => {
    agents = [localAgent('alice')];
    cloud.members.set('m-alice', { id: 'm-alice', friendlyName: 'alice', deviceId: FAKE_DEVICE, workFolder: agents[0].workFolder });
    memberScoped('MISS_M', ['m-alice']);
    cloud.faults.push({ route: 'bootstrap', mode: 'status', status: 503, code: 'internal' });
    await start();
    expect(rec().cloudId).toBeUndefined();
    expect(await resolveCommandSecret('MISS_M', 'alice')).toHaveProperty('denied');
    expect(logs.filter((l) => l.includes('could not read the workspace members (HTTP 503)'))).toHaveLength(1);
    await restart();
    expect(rec().cloudId).toBe('m-alice');
    expect(await resolveCommandSecret('MISS_M', 'alice')).toMatchObject({ plaintext: VALUE });
  });

  it('bootstrap reply over the size cap: logged as too large, not as HTTP 200; stays denied', async () => {
    agents = [localAgent('alice')];
    cloud.members.set('m-alice', { id: 'm-alice', friendlyName: 'alice', deviceId: FAKE_DEVICE });
    memberScoped('BIG_M', ['m-alice']);
    cloud.faults.push({ route: 'bootstrap', mode: 'oversize' });
    await start();
    expect(rec().cloudId).toBeUndefined();
    expect(await resolveCommandSecret('BIG_M', 'alice')).toHaveProperty('denied');
    expect(logs.filter((l) => l.includes('could not read the workspace members (the reply was larger than 1048576 bytes)'))).toHaveLength(1);
    expect(logs.some((l) => l.includes('could not read the workspace members (HTTP 200)'))).toBe(false);
  });

  it('a member renamed here keeps its cloud scope (keyed by id, never re-matched by name); a removed member loses it', async () => {
    agents = [localAgent('alice')];
    cloud.members.set('m-alice', { id: 'm-alice', friendlyName: 'alice', deviceId: FAKE_DEVICE, workFolder: agents[0].workFolder });
    memberScoped('PRUNE_M', ['m-alice']);
    await start();
    expect(rec()).toMatchObject({ name: 'alice', cloudId: 'm-alice' });
    expect(await resolveCommandSecret('PRUNE_M', 'alice')).toMatchObject({ plaintext: VALUE });
    const writes = cloud.writes.length;
    const reads = cloud.hits.bootstrap;
    // Renamed locally (same local id): the scope follows the member, not the name.
    agents = [localAgent('alice', { friendlyName: 'alice-renamed', cloudMember: { id: 'm-alice', deviceId: FAKE_DEVICE } } as Partial<Agent>)];
    await handle!.pull();
    expect(await resolveCommandSecret('PRUNE_M', 'alice-renamed')).toMatchObject({ plaintext: VALUE });
    expect(await resolveCommandSecret('PRUNE_M', 'alice')).toHaveProperty('denied');
    // The rename went up by cloud id (a PATCH of the name only, after one look at the lock); nothing was posted or matched again.
    expect(cloud.writes.slice(writes)).toEqual([{ method: 'PATCH', route: 'members/m-alice', body: { version: 1, friendlyName: 'alice-renamed' } }]);
    expect(cloud.hits.bootstrap).toBe(reads + 1);
    // A new member that takes the old name is another member: no scope.
    agents = [agents[0], localAgent('alice', { id: 'id-alice-2' } as Partial<Agent>)];
    cloud.faults.push({ route: 'members', mode: 'status', status: 409, code: 'name_taken_on_device' });
    await handle!.pull();
    expect(await resolveCommandSecret('PRUNE_M', 'alice')).toHaveProperty('denied');
    // Removed: the id names nobody.
    agents = [];
    await handle!.pull();
    expect(await resolveCommandSecret('PRUNE_M', 'alice-renamed')).toHaveProperty('denied');
  });

  it('a 429 on the bootstrap read ends the pass as throttled: no repository or secret is sent after it', async () => {
    agents = [localAgent('alice', { gitRepos: ['https://github.com/example-org/example-repo.git'] } as Partial<Agent>)];
    cloud.members.set('m-alice', { id: 'm-alice', friendlyName: 'alice', deviceId: FAKE_DEVICE });
    credentialSet('AFTER_429', VALUE, true, 'allow');
    cloud.faults.push({ route: 'bootstrap', mode: 'status', status: 429, code: 'throttled' });
    await start();
    expect(cloud.writes.filter((w) => w.route === 'repositories' || w.route === 'secrets')).toHaveLength(0);
    expect(localNames()).toContain('AFTER_429');
    expect(logs.some((l) => l.startsWith('cloud secret sync: the cloud answered 429 (too many requests); next pull in'))).toBe(true);
  });

  describe('a device joined with the switch off and switched on later', () => {
    const defaultRow = (over: object = {}) => ({ id: 'm-default', friendlyName: 'box-default', deviceId: FAKE_DEVICE, workFolder: agents[0].workFolder, llmProvider: 'none', isDefault: true, ...over });
    const posts = () => cloud.writes.filter((w) => w.route === 'members' && w.method === 'POST');

    it.each(['claude', undefined, 'none'])('the local member in the default folder (llmProvider %s) is linked to the default member, none is added', async (llmProvider) => {
      agents = [localAgent('main', { llmProvider } as Partial<Agent>)];
      cloud.members.set('m-default', defaultRow());
      await start();
      expect(agents[0].cloudMember).toEqual({ id: 'm-default', deviceId: FAKE_DEVICE });
      expect([...cloud.members.keys()]).toEqual(['m-default']);
      expect(posts()).toHaveLength(0);
      await restart();
      expect(posts()).toHaveLength(0);
    });

    it('a default member of another device in the same folder is never linked', async () => {
      agents = [localAgent('main')];
      cloud.members.set('m-default', defaultRow({ deviceId: 'dev-other' }));
      await start();
      expect(posts()).toHaveLength(1);
      expect(agents[0].cloudMember!.id).not.toBe('m-default');
    });

    it('a second cloud member of this device in the folder: no guess, not linked', async () => {
      agents = [localAgent('main')];
      cloud.members.set('m-default', defaultRow());
      cloud.members.set('m-llm', defaultRow({ id: 'm-llm', friendlyName: 'console-made', llmProvider: 'claude', isDefault: false }));
      await start();
      expect(agents[0].cloudMember).toBeUndefined();
    });

    it('two local members in the folder: neither is linked to the default member', async () => {
      const workFolder = path.join(tmp, 'shared-default');
      agents = [localAgent('a', { workFolder } as Partial<Agent>), localAgent('b', { workFolder } as Partial<Agent>)];
      cloud.members.set('m-default', defaultRow());
      await start();
      expect(agents.map((x) => x.cloudMember?.id)).not.toContain('m-default');
    });

    it('a default member another local member already holds is not taken over', async () => {
      agents = [localAgent('main'), localAgent('moved', { cloudMember: { id: 'm-default', deviceId: FAKE_DEVICE } } as Partial<Agent>)];
      cloud.members.set('m-default', defaultRow());
      await start();
      expect(agents[1].cloudMember!.id).toBe('m-default');
      expect(agents[0].cloudMember!.id).not.toBe('m-default');
    });

    it('a member in the folder that is not the default one is not linked before the cloud refuses it', async () => {
      agents = [localAgent('main')];
      cloud.members.set('m-x', defaultRow({ id: 'm-x', isDefault: false }));
      await start();
      expect(posts()).toHaveLength(1);
      expect(agents[0].cloudMember!.id).not.toBe('m-x');
    });

    it('the member list cannot be read: the member in the default folder waits, others are sent; linked once it can', async () => {
      agents = [localAgent('main', { workFolder: defaultMemberFolder() } as Partial<Agent>), localAgent('other')];
      cloud.members.set('m-default', defaultRow());
      cloud.faults.push({ route: 'bootstrap', mode: 'status', status: 503, code: 'internal' });
      await start();
      expect(posts().map((w) => w.body.friendlyName)).toEqual(['other']);
      expect(agents[0].cloudMember).toBeUndefined();
      await handle!.pull();
      expect(agents[0].cloudMember).toEqual({ id: 'm-default', deviceId: FAKE_DEVICE });
      expect(posts()).toHaveLength(1);
    });
  });

  describe('members that a member order made', () => {
    const row = (over: Record<string, unknown> = {}) => cloud.members.set('mo-1', { id: 'mo-1', friendlyName: 'ordered-one', deviceId: FAKE_DEVICE, workFolder: path.join(tmp, 'alice'), version: 1, llmProvider: 'claude', ordered: true, ...over } as any);
    const mark = { memberId: 'mo-1', workspaceId: FAKE_WS, deviceId: FAKE_DEVICE, joinedAt: 1, folder: 'alice' };
    const start = async (up = uploader()) => { handle = startSync(deps(up, { openSocket: realOpenSocket })); await handle.firstPull; };
    /** The workspace changed: the member rows are read again. */
    const next = async () => { const n = cloud.hits.bootstrap; await until(() => cloud.openSockets() > 0); cloud.signal(); await until(() => cloud.hits.bootstrap > n); await handle!.pull(); };

    it('a local member is never linked to such a row by its folder; it is sent again once the row is gone', async () => {
      row();
      agents = [localAgent('alice')];
      await start();
      await next();
      expect(agents[0].cloudMember).toBeUndefined();
      expect(cloud.writes.filter((w) => w.route === 'members')).toHaveLength(1);
      cloud.members.delete('mo-1');
      cloud.signal();
      await until(() => cloud.writes.filter((w) => w.route === 'members').length === 2);
      await until(() => agents[0].cloudMember !== undefined);
      expect(agents[0].cloudMember?.id).toBeDefined();
    });

    it('the link and the mark come off when the row is gone, but not while an order is carried out', async () => {
      row({ friendlyName: 'alice' });
      agents = [localAgent('alice', { cloudMember: { id: 'mo-1', deviceId: FAKE_DEVICE }, cloudOrder: mark })];
      let runs = true;
      await start(uploader({ orderRuns: () => runs, releaseMember: () => {} }));
      expect(agents[0].cloudOrder).toBeDefined();
      cloud.members.delete('mo-1');
      await next();
      expect(agents[0].cloudOrder).toBeDefined();
      runs = false;
      await next();
      expect(agents[0].cloudOrder).toBeUndefined();
      expect(agents[0].cloudMember?.id).not.toBe('mo-1');
      expect(cloud.members.size).toBe(1);
    });

    it('a rename waits while an order for the member is open', async () => {
      row({ friendlyName: 'alice' });
      agents = [localAgent('alice', { cloudMember: { id: 'mo-1', deviceId: FAKE_DEVICE }, cloudOrder: mark })];
      await start();
      agents[0].friendlyName = 'alice-2';
      cloud.faults.push({ route: 'memberPatch', mode: 'status', status: 409, code: 'member.order-open' });
      await handle!.pull();
      expect(cloud.faults).toEqual([]);
      expect(cloud.members.get('mo-1')!.friendlyName).toBe('alice');
      await handle!.pull();
      expect(cloud.members.get('mo-1')!.friendlyName).toBe('alice-2');
    });
  });

  it('folder_taken matches by folder on this device', async () => {
    agents = [localAgent('alice')];
    cloud.members.set('m-f', { id: 'm-f', friendlyName: 'other-name', deviceId: FAKE_DEVICE, workFolder: agents[0].workFolder, llmProvider: 'claude' });
    await start();
    expect(rec().cloudId).toBe('m-f');
  });

  it('a changeSeq-triggered pull refreshes the member list (no restart); a manual pull does not read it', async () => {
    agents = [localAgent('alice')];
    cloud.members.set('m-far', { id: 'm-far', friendlyName: 'alice', deviceId: 'dev-other' });
    memberScoped('LATER_M', ['m-new']);
    handle = startSync(deps(uploader(), { openSocket: realOpenSocket }));
    await until(() => cloud.hits.bootstrap === 1 && rec()?.refused === 'name_taken');
    await until(() => store.lookup('LATER_M').status === 'found');
    expect(await resolveCommandSecret('LATER_M', 'alice')).toHaveProperty('denied');
    await handle.pull();
    expect(cloud.hits.bootstrap).toBe(1);
    cloud.members.set('m-new', { id: 'm-new', friendlyName: 'alice', deviceId: FAKE_DEVICE, workFolder: agents[0].workFolder });
    cloud.signal();
    await until(() => rec()?.cloudId === 'm-new');
    expect(cloud.hits.bootstrap).toBe(2);
    expect(await resolveCommandSecret('LATER_M', 'alice')).toMatchObject({ plaintext: VALUE });
    expect(cloud.hits.health).toBe(0);
  });
});

describe('stable ids: members, secrets and repositories are matched by id, never by name', () => {
  function memberScoped(name: string, ids: string[]): void {
    cloud.secrets.set(`s-${name}`, { id: `s-${name}`, name, kind: 'static', valueVersion: 1, value: VALUE, updatedAt: Date.now() + 60_000, expiresAt: null, networkPolicy: 'allow', deviceLinked: false, members: ids } as any);
  }
  it('a member renamed here keeps the limit of a secret it uploaded (recorded as local member ids), also after a restart', async () => {
    agents = [localAgent('alice'), localAgent('bob')];
    credentialSet('KEEP_SCOPE', VALUE, true, 'deny', ['alice']);
    await start();
    expect(localNames()).not.toContain('KEEP_SCOPE');
    const id = secretWrites()[0] && [...cloud.secrets.values()].find((x) => x.name === 'KEEP_SCOPE')!.id;
    expect(readUploadState(stateFile).secrets.uploaded[id]).toMatchObject({ members: ['alice'], memberIds: ['id-alice'] });
    agents = [{ ...agents[0], friendlyName: 'alice2' }, agents[1]];
    await handle!.pull();
    expect(await resolveCommandSecret('KEEP_SCOPE', 'alice2')).toMatchObject({ plaintext: VALUE, meta: { network_policy: 'deny', allowedMembers: ['alice2'] } });
    expect(await resolveCommandSecret('KEEP_SCOPE', 'alice')).toHaveProperty('denied');
    expect(await resolveCommandSecret('KEEP_SCOPE', 'bob')).toHaveProperty('denied');
    await restart();
    expect(await resolveCommandSecret('KEEP_SCOPE', 'alice2')).toMatchObject({ plaintext: VALUE, meta: { allowedMembers: ['alice2'] } });
    // The rename sent nothing: the member is never posted or matched again.
    expect(cloud.writes.filter((w) => w.route === 'members')).toHaveLength(2);
  });

  it('an upgrade: a member an older version mapped (upload state only) gets the link on its record, with no request and no match', async () => {
    agents = [localAgent('alice')];
    cloud.members.set('m-alice', { id: 'm-alice', friendlyName: 'alice', deviceId: FAKE_DEVICE, workFolder: path.join(tmp, 'elsewhere') });
    const st = emptyUploadState();
    st.members['id-alice'] = { name: 'alice', sig: `alice\n${agents[0].workFolder}`, cloudId: 'm-alice' };
    writeUploadState(st, stateFile);
    store = newStore();
    await start();
    expect(agents[0].cloudMember).toEqual({ id: 'm-alice', deviceId: FAKE_DEVICE });
    // No member is sent and the folder is never matched (the cloud row's folder differs); one read learns the row's version.
    expect(cloud.writes).toHaveLength(0);
    expect(cloud.hits.bootstrap).toBe(1);
    expect(readUploadState(stateFile).members['id-alice']).toMatchObject({ cloudId: 'm-alice', cloudName: 'alice', version: 1 });
  });

  it('a cloud rename of a secret changes only its alias: same id, value kept (no refetch), the recorded limit still applies', async () => {
    agents = [localAgent('alice'), localAgent('bob')];
    credentialSet('OLD_ALIAS', VALUE, true, 'deny', ['alice']);
    await start();
    const s = [...cloud.secrets.values()].find((x) => x.name === 'OLD_ALIAS')!;
    const fetched = cloud.hits.value[s.id] ?? 0;
    // Renamed in the dashboard (and loosened there): only the alias changes for this device.
    (s as any).name = 'NEW_ALIAS';
    (s as any).networkPolicy = 'allow';
    await handle!.pull();
    expect(store.lookup('OLD_ALIAS').status).toBe('none');
    expect(await resolveCommandSecret('NEW_ALIAS', 'alice')).toMatchObject({ plaintext: VALUE, meta: { network_policy: 'deny', allowedMembers: ['alice'] } });
    expect(await resolveCommandSecret('NEW_ALIAS', 'bob')).toHaveProperty('denied');
    expect(cloud.hits.value[s.id] ?? 0).toBe(fetched);
  });

  it('two cloud secrets of one name: the name is refused (resolves neither) and reported loudly, once', async () => {
    for (const id of ['dup-2', 'dup-1']) cloud.secrets.set(id, { id, name: 'DUP_NAME', kind: 'static', valueVersion: 1, value: VALUE, updatedAt: Date.now(), expiresAt: null, networkPolicy: 'allow', deviceLinked: true, members: [] } as any);
    await start(null);
    expect(store.lookup('DUP_NAME').status).toBe('ambiguous');
    expect(await resolveCommandSecret('DUP_NAME', 'alice')).toHaveProperty('denied');
    await handle!.pull();
    expect(logs.filter((l) => l.includes('cloud secret DUP_NAME: the manifest lists more than one secret of that name for this device (cloud ids dup-1,dup-2); the name is refused'))).toHaveLength(1);
  });

  it('two local members sharing a work folder: a cloud row for that folder this device did not create links neither', async () => {
    const shared = path.join(tmp, 'shared');
    agents = [localAgent('alice', { workFolder: shared } as Partial<Agent>), localAgent('bob', { workFolder: shared } as Partial<Agent>)];
    cloud.members.set('m-shared', { id: 'm-shared', friendlyName: 'console-made', deviceId: FAKE_DEVICE, workFolder: shared });
    memberScoped('SHARED_M', ['m-shared']);
    cloud.faults.push({ route: 'members', mode: 'status', status: 409, code: 'folder_taken' });
    cloud.faults.push({ route: 'members', mode: 'status', status: 409, code: 'folder_taken' });
    await start();
    await handle!.pull();
    for (const a of agents) expect(a.cloudMember).toBeUndefined();
    expect(readUploadState(stateFile).members['id-alice'].cloudId).toBeUndefined();
    expect(readUploadState(stateFile).members['id-bob'].cloudId).toBeUndefined();
    expect(await resolveCommandSecret('SHARED_M', 'alice')).toHaveProperty('denied');
    expect(await resolveCommandSecret('SHARED_M', 'bob')).toHaveProperty('denied');
    expect(logs.filter((l) => l.includes('member alice is NOT linked to the workspace (folder_taken): its work folder is shared by local members alice, bob'))).toHaveLength(1);
  });

  it('an upgrade state where two local members carry one cloud id: neither is linked, and a secret scoped to it reaches neither (also after a restart)', async () => {
    agents = [localAgent('alice'), localAgent('bob')];
    cloud.members.set('m-one', { id: 'm-one', friendlyName: 'alice', deviceId: FAKE_DEVICE, workFolder: agents[0].workFolder });
    memberScoped('ONE_M', ['m-one']);
    const st = emptyUploadState();
    st.members['id-alice'] = { name: 'alice', sig: `alice\n${agents[0].workFolder}`, cloudId: 'm-one' };
    st.members['id-bob'] = { name: 'bob', sig: `bob\n${agents[1].workFolder}`, cloudId: 'm-one' };
    writeUploadState(st, stateFile);
    store = newStore();
    // Before any pass: the store built from the files already links neither.
    expect(store.manifestScope({ id: 's-ONE_M', name: 'ONE_M', deviceLinked: false, members: ['m-one'] } as any)).toEqual([]);
    await start();
    for (const a of agents) expect(a.cloudMember).toBeUndefined();
    expect(await resolveCommandSecret('ONE_M', 'alice')).toHaveProperty('denied');
    expect(await resolveCommandSecret('ONE_M', 'bob')).toHaveProperty('denied');
    expect(logs.filter((l) => l.includes('local members alice, bob all claim workspace member m-one; NONE of them is linked'))).toHaveLength(1);
    await restart();
    expect(await resolveCommandSecret('ONE_M', 'bob')).toHaveProperty('denied');
  });

  it('a cloud link recorded for another device is ignored: the member is not linked by it and is sent as new', async () => {
    agents = [localAgent('alice', { cloudMember: { id: 'm-old', deviceId: 'dev-other' } } as Partial<Agent>)];
    memberScoped('OLD_DEV', ['m-old']);
    await start();
    expect(cloud.writes.filter((w) => w.route === 'members')).toHaveLength(1);
    expect(agents[0].cloudMember!.deviceId).toBe(FAKE_DEVICE);
    expect(agents[0].cloudMember!.id).not.toBe('m-old');
    expect(await resolveCommandSecret('OLD_DEV', 'alice')).toHaveProperty('denied');
  });

  it('an upload state bound to another workspace (a re-join) is never reused: it starts over, bound to this join', async () => {
    agents = [localAgent('alice')];
    const st = emptyUploadState();
    st.binding = { deviceId: FAKE_DEVICE, workspaceId: 'ws-old' };
    st.members['id-alice'] = { name: 'alice', sig: `alice\n${agents[0].workFolder}`, cloudId: 'm-old' };
    st.repositories['github.com/org/repo'] = { cloudId: 'r-old' };
    writeUploadState(st, stateFile);
    agents[0].gitRepos = ['https://github.com/org/repo'];
    store = newStore();
    await start();
    const now = readUploadState(stateFile);
    expect(now.binding).toEqual({ deviceId: FAKE_DEVICE, workspaceId: FAKE_WS });
    expect(now.members['id-alice'].cloudId).toMatch(/^mem-/);
    expect(now.repositories['github.com/org/repo'].cloudId).toMatch(/^repo-/);
    expect(cloud.writes.filter((w) => w.route === 'members' || w.route === 'repositories')).toHaveLength(2);
    expect(logs.filter((l) => l.includes('the upload state belongs to another device or workspace (a re-join); it starts over'))).toHaveLength(1);
  });

  it('folderKey: Windows paths fold case and separators; POSIX paths keep case', () => {
    expect(folderKey('C:\\Work\\')).toBe(folderKey('c:/work'));
    expect(folderKey('\\\\srv\\Share')).toBe(folderKey('//srv/share'));
    expect(folderKey('/home/A')).not.toBe(folderKey('/home/a'));
    expect(folderKey('/home/a/')).toBe(folderKey('/home/a'));
  });

  it('a repository is created or found by URL once, then held by its cloud id: another spelling of the URL is not sent again', async () => {
    agents = [
      localAgent('alice', { gitRepos: ['https://github.com/Org/Repo.git'] } as Partial<Agent>),
      localAgent('bob', { gitRepos: ['git@github.com:org/repo'] } as Partial<Agent>),
    ];
    await start();
    await handle!.pull();
    const w = cloud.writes.filter((x) => x.route === 'repositories');
    expect(w).toHaveLength(1);
    const rid = readUploadState(stateFile).repositories['github.com/org/repo'].cloudId;
    expect(rid).toMatch(/^repo-/);
    expect(cloud.repositories.get('github.com/org/repo')!.id).toBe(rid);
  });
});

describe('member renames, both ways, by cloud id', () => {
  const rec = (id = 'id-alice') => readUploadState(stateFile).members[id];
  const patches = () => cloud.writes.filter((w) => w.method === 'PATCH' && w.route.startsWith('members/'));
  /** Starts with alice uploaded (cloud id mem-N, version 1). */
  async function linkedAlice(socket = false): Promise<string> {
    agents = [localAgent('alice')];
    handle = startSync(deps(uploader(), socket ? { openSocket: realOpenSocket } : {}));
    await handle.firstPull;
    await until(() => rec()?.cloudId !== undefined);
    return rec().cloudId!;
  }
  const rename = (name: string) => { agents = [{ ...agents[0], friendlyName: name }, ...agents.slice(1)]; };

  it('a local rename of a linked member is sent by cloud id (name only), recorded, and not reverted by an older cached row', async () => {
    const id = await linkedAlice();
    expect(rec()).toMatchObject({ cloudName: 'alice', version: 1 });
    rename('alice2');
    await handle!.pull();
    expect(patches()).toEqual([{ method: 'PATCH', route: `members/${id}`, body: { version: 1, friendlyName: 'alice2' } }]);
    expect(cloud.members.get(id)!.friendlyName).toBe('alice2');
    expect(rec()).toMatchObject({ cloudName: 'alice2', version: 2 });
    await handle!.pull();
    await handle!.pull();
    expect(agents[0].friendlyName).toBe('alice2');
    expect(patches()).toHaveLength(1);
  });

  it('409 stale: re-reads current and retries with its version', async () => {
    const id = await linkedAlice();
    cloud.members.get(id)!.version = 5; // another field changed in the dashboard
    rename('alice2');
    await handle!.pull();
    expect(patches().map((w) => w.body)).toEqual([{ version: 1, friendlyName: 'alice2' }, { version: 5, friendlyName: 'alice2' }]);
    expect(cloud.members.get(id)!.friendlyName).toBe('alice2');
    expect(rec()).toMatchObject({ cloudName: 'alice2', version: 6 });
  });

  it('409 stale with a dashboard rename in current: the dashboard rename wins and is applied here; nothing is sent back', async () => {
    const id = await linkedAlice();
    rename('alice2');
    cloud.faults.push({ route: 'memberPatch', mode: 'concurrent-rename', friendlyName: 'from-dash' });
    await handle!.pull();
    expect(patches()).toHaveLength(1);
    expect(agents[0].friendlyName).toBe('from-dash');
    expect(cloud.members.get(id)!.friendlyName).toBe('from-dash');
    await handle!.pull();
    expect(patches()).toHaveLength(1);
  });

  it('409 name_taken: the local name stays, the conflict is reported, never suffixed and not sent again until renamed again', async () => {
    await linkedAlice();
    cloud.members.set('m-other', { id: 'm-other', friendlyName: 'taken', deviceId: 'dev-other' });
    rename('taken');
    await handle!.pull();
    await handle!.pull();
    expect(patches().map((w) => w.body)).toEqual([{ version: 1, friendlyName: 'taken' }]);
    expect(agents[0].friendlyName).toBe('taken');
    expect(logs.filter((l) => l.includes('member taken was NOT renamed in the workspace (name_taken'))).toHaveLength(1);
    rename('free');
    await handle!.pull();
    expect(patches().map((w) => w.body.friendlyName)).toEqual(['taken', 'free']);
  });

  it('409 in_use: the local name stays and the reason is reported', async () => {
    await linkedAlice();
    cloud.faults.push({ route: 'memberPatch', mode: 'status', status: 409, code: 'in_use' });
    rename('busy');
    await handle!.pull();
    expect(logs.some((l) => l.includes('member busy was NOT renamed in the workspace (in_use: it is a project supervisor'))).toBe(true);
    expect(agents[0].friendlyName).toBe('busy');
  });

  it('403 workspace_locked: the rename waits and goes up at the first pass after the unlock', async () => {
    const id = await linkedAlice();
    cloud.setLocked(true);
    rename('alice2');
    await handle!.pull();
    expect(cloud.members.get(id)!.friendlyName).toBe('alice');
    expect(patches()).toEqual([]);
    cloud.setLocked(false);
    await handle!.pull();
    expect(cloud.members.get(id)!.friendlyName).toBe('alice2');
  });

  it('a dashboard rename (version moved, change marker moved) is applied here by cloud id and never sent back', async () => {
    const id = await linkedAlice(true);
    const m = cloud.members.get(id)!;
    m.friendlyName = 'renamed-in-dash';
    m.version = 2;
    cloud.signal();
    await until(() => agents[0].friendlyName === 'renamed-in-dash');
    expect(rec()).toMatchObject({ cloudName: 'renamed-in-dash', version: 2 });
    await handle!.pull();
    expect(patches()).toHaveLength(0);
    expect(logs.some((l) => l.includes('member alice was renamed to renamed-in-dash in the workspace; renamed here too'))).toBe(true);
  });

  it('a dashboard rename to a name another local member has is not applied and not sent back; reported', async () => {
    agents = [localAgent('alice'), localAgent('bob')];
    handle = startSync(deps(uploader(), { openSocket: realOpenSocket }));
    await handle.firstPull;
    await until(() => rec()?.cloudId !== undefined && rec('id-bob')?.cloudId !== undefined);
    const m = cloud.members.get(rec().cloudId!)!;
    m.friendlyName = 'Bob';
    m.version = 2;
    cloud.signal();
    await until(() => logs.some((l) => l.includes('local member bob already has that name')));
    expect(agents[0].friendlyName).toBe('alice');
    await handle!.pull();
    expect(patches()).toHaveLength(0);
  });

  it('a dashboard rename touching a local secret limit is refused (old or new name): two renames cannot hand a local-only secret to another member', async () => {
    agents = [localAgent('alice'), localAgent('carol')];
    handle = startSync(deps(uploader(), { openSocket: realOpenSocket }));
    await handle.firstPull;
    await until(() => rec()?.cloudId !== undefined && rec('id-carol')?.cloudId !== undefined);
    credentialSet('ALICE_ONLY', VALUE, false, 'allow', ['alice']);
    try {
    // A away from "alice", then C into "alice".
    const a = cloud.members.get(rec().cloudId!)!;
    a.friendlyName = 'zed'; a.version = 2;
    cloud.signal();
    await until(() => logs.some((l) => l.includes('member alice was renamed to zed in the workspace, but a local secret')));
    const cm = cloud.members.get(rec('id-carol').cloudId!)!;
    cm.friendlyName = 'alice'; cm.version = 2;
    cloud.signal();
    await until(() => logs.some((l) => l.includes('member carol was renamed to alice in the workspace, but')));
    expect(agents.map((x) => x.friendlyName)).toEqual(['alice', 'carol']);
    expect(await resolveCommandSecret('ALICE_ONLY', 'carol')).toHaveProperty('denied');
    expect(await resolveCommandSecret('ALICE_ONLY', 'alice')).toMatchObject({ plaintext: VALUE });
    await handle!.pull();
    expect(patches()).toHaveLength(0);
    } finally { credentialDelete('ALICE_ONLY'); }
  });

  it('a dashboard rename into a name a local secret is limited to (no member has it now) is refused', async () => {
    agents = [localAgent('alice')];
    handle = startSync(deps(uploader(), { openSocket: realOpenSocket }));
    await handle.firstPull;
    await until(() => rec()?.cloudId !== undefined);
    credentialSet('GHOST_ONLY', VALUE, false, 'allow', ['ghost']);
    try {
      const m = cloud.members.get(rec().cloudId!)!;
      m.friendlyName = 'ghost'; m.version = 2;
      cloud.signal();
      await until(() => logs.some((l) => l.includes('member alice was renamed to ghost in the workspace, but a local secret')));
      expect(agents[0].friendlyName).toBe('alice');
      expect(await resolveCommandSecret('GHOST_ONLY', 'alice')).toHaveProperty('denied');
    } finally { credentialDelete('GHOST_ONLY'); }
  });

  it('an unreadable credential store refuses every dashboard rename (fail closed)', async () => {
    agents = [localAgent('alice')];
    handle = startSync(deps(uploader({ localSecretMembers: () => { throw Object.assign(new Error('x'), { code: 'EACCES' }); } }), { openSocket: realOpenSocket }));
    await handle.firstPull;
    await until(() => rec()?.cloudId !== undefined);
    const m = cloud.members.get(rec().cloudId!)!;
    m.friendlyName = 'anything'; m.version = 2;
    cloud.signal();
    await until(() => logs.some((l) => l.includes('member alice was renamed to anything in the workspace, but a local secret')));
    expect(agents[0].friendlyName).toBe('alice');
  });

  it('a local secret limit is matched ignoring case: a limit "Alice" still refuses renaming "alice"', async () => {
    agents = [localAgent('alice')];
    handle = startSync(deps(uploader({ localSecretMembers: () => [['Alice']] }), { openSocket: realOpenSocket }));
    await handle.firstPull;
    await until(() => rec()?.cloudId !== undefined);
    const m = cloud.members.get(rec().cloudId!)!;
    m.friendlyName = 'other'; m.version = 2;
    cloud.signal();
    await until(() => logs.some((l) => l.includes('member alice was renamed to other in the workspace, but a local secret')));
    expect(agents[0].friendlyName).toBe('alice');
  });

  it('409 stale with a dashboard rename the registry cannot take: the local name is not sent again each pass', async () => {
    agents = [localAgent('alice')];
    handle = startSync(deps(uploader({ renameLocal: () => { throw Object.assign(new Error('x'), { code: 'EACCES' }); } })));
    await handle.firstPull;
    await until(() => rec()?.cloudId !== undefined);
    rename('alice2');
    cloud.faults.push({ route: 'memberPatch', mode: 'concurrent-rename', friendlyName: 'from-dash' });
    await handle!.pull();
    await handle!.pull();
    await handle!.pull();
    expect(patches()).toHaveLength(1);
    expect(cloud.members.get(rec().cloudId!)!.friendlyName).toBe('from-dash');
  });

  it('a name the cloud stores in another spelling is taken as its word: one PATCH, then nothing more', async () => {
    const id = await linkedAlice();
    rename('alice2');
    cloud.faults.push({ route: 'memberPatch', mode: 'store-as', friendlyName: 'Alice2' });
    await handle!.pull();
    await handle!.pull();
    await handle!.pull();
    expect(patches()).toHaveLength(1);
    expect(cloud.members.get(id)!.friendlyName).toBe('Alice2');
    expect(agents[0].friendlyName).toBe('Alice2');
  });

  it('409 stale is retried at most 3 times in a pass; the rest waits for a later pass', async () => {
    const id = await linkedAlice();
    for (let i = 0; i < 10; i++) cloud.faults.push({ route: 'memberPatch', mode: 'bump-version' });
    rename('alice2');
    await handle!.pull();
    expect(patches()).toHaveLength(4);
    expect(cloud.members.get(id)!.friendlyName).toBe('alice');
    expect(logs.some((l) => l.includes('member alice2: the workspace member kept changing during the rename'))).toBe(true);
  });

  it('first sight after an upgrade (no recorded cloud name): the local name wins and goes up', async () => {
    agents = [localAgent('alice')];
    cloud.members.set('m-up', { id: 'm-up', friendlyName: 'cloud-name', deviceId: FAKE_DEVICE, workFolder: agents[0].workFolder, version: 3 });
    const st = emptyUploadState();
    st.members['id-alice'] = { name: 'alice', sig: `alice\n${agents[0].workFolder}`, cloudId: 'm-up' };
    writeUploadState(st, stateFile);
    store = newStore();
    await start();
    expect(agents[0].friendlyName).toBe('alice');
    expect(patches().map((w) => w.body)).toEqual([{ version: 3, friendlyName: 'alice' }]);
    expect(cloud.members.get('m-up')!.friendlyName).toBe('alice');
  });

  it('a dashboard rename to the name of a remote member is refused', async () => {
    agents = [localAgent('alice'), localAgent('farbox', { agentType: 'remote' } as Partial<Agent>)];
    handle = startSync(deps(uploader(), { openSocket: realOpenSocket }));
    await handle.firstPull;
    await until(() => rec()?.cloudId !== undefined);
    const m = cloud.members.get(rec().cloudId!)!;
    m.friendlyName = 'FarBox'; m.version = 2;
    cloud.signal();
    await until(() => logs.some((l) => l.includes('registered member farbox already has that name')));
    expect(agents[0].friendlyName).toBe('alice');
  });

  it('a registry write failure records nothing: the old local name is not sent back over the dashboard rename', async () => {
    agents = [localAgent('alice')];
    handle = startSync(deps(uploader({ renameLocal: () => { throw Object.assign(new Error('x'), { code: 'EACCES' }); } }), { openSocket: realOpenSocket }));
    await handle.firstPull;
    await until(() => rec()?.cloudId !== undefined);
    const m = cloud.members.get(rec().cloudId!)!;
    m.friendlyName = 'dash'; m.version = 2;
    cloud.signal();
    await until(() => logs.some((l) => l.includes('could not be written to the member registry (EACCES)')));
    await handle!.pull();
    expect(patches()).toHaveLength(0);
    expect(m.friendlyName).toBe('dash');
    expect(rec()).toMatchObject({ cloudName: 'alice', version: 1 });
  });

  it('a member whose claim is in conflict (unlinked) is never renamed in the cloud', async () => {
    agents = [localAgent('alice'), localAgent('bob')];
    cloud.members.set('m-one', { id: 'm-one', friendlyName: 'alice', deviceId: FAKE_DEVICE, workFolder: agents[0].workFolder, version: 1 });
    const st = emptyUploadState();
    st.members['id-alice'] = { name: 'alice', sig: `alice\n${agents[0].workFolder}`, cloudId: 'm-one', cloudName: 'alice', version: 1 };
    st.members['id-bob'] = { name: 'bob', sig: `bob\n${agents[1].workFolder}`, cloudId: 'm-one', cloudName: 'alice', version: 1 };
    writeUploadState(st, stateFile);
    store = newStore();
    await start();
    expect(patches()).toHaveLength(0);
  });
});

describe('no value at rest or in logs', () => {
  it('after uploads, failures and a crash, no file under the data dir and no log line holds the value', async () => {
    agents = [localAgent('alice')];
    credentialSet('G1', VALUE, true, 'allow');
    credentialSet('G2', `${VALUE}-b`, true, 'deny', ['alice']);
    credentialSet('G3', `${VALUE}-c`, true, 'allow');
    cloud.faults.push({ route: 'secrets', mode: 'status', status: 400, code: 'invalid_request' });
    await start();
    await restart();
    const files: string[] = [];
    const walk = (d: string) => { for (const e of fs.readdirSync(d, { withFileTypes: true })) { const p = path.join(d, e.name); if (e.isDirectory()) walk(p); else files.push(p); } };
    walk(dataDir);
    expect(files.some((f) => f.endsWith('cloud-upload-state.json'))).toBe(true);
    for (const f of files) {
      if (f.endsWith('credentials.json')) continue; // the local store itself (encrypted)
      expect(fs.readFileSync(f, 'utf-8'), f).not.toContain(MARK);
    }
    expect(fs.readFileSync(path.join(dataDir, 'credentials.json'), 'utf-8')).not.toContain(MARK);
    expect(logs.join('\n')).not.toContain(MARK);
    expect(logs.join('\n')).not.toContain(FAKE_CREDENTIAL);
  });
});

describe('guard off: nothing changes', () => {
  it('switch off: no request, credentials.json byte-identical, no state file, local resolution unchanged', async () => {
    credentialSet('STAY', VALUE, true, 'deny', ['alice']);
    credentialSet('GIT_PAT', VALUE, true, 'allow');
    agents = [localAgent('alice', { vcsCredentials: { github: { provider: 'github', scopeUrl: 'https://github.com', memberScoped: true, secretNames: ['GIT_PAT'] } } })];
    const file = path.join(dataDir, 'credentials.json');
    const before = fs.readFileSync(file);
    const resolvedBefore = credentialResolve('STAY', 'alice');
    let fetches = 0;
    const h = maybeStartCloudSecretSync({
      enabled: () => false,
      start: () => startCloudSecretSync(deps(uploader({ fetch: (...a) => { fetches++; return globalThis.fetch(...a); } }))),
      log: (m) => logs.push(m),
    });
    expect(h).toBeNull();
    // The real server entry point with no config.json switch: also nothing.
    expect(startCloudSecretSyncIfEnabled((m) => logs.push(m))).toBeNull();
    await new Promise((r) => setTimeout(r, 50));
    expect(fetches).toBe(0);
    expect(cloud.hits.health + cloud.hits.manifest + cloud.writes.length).toBe(0);
    expect(fs.readFileSync(file).equals(before)).toBe(true);
    expect(fs.existsSync(stateFile)).toBe(false);
    expect(credentialResolve('STAY', 'alice')).toEqual(resolvedBefore);
    expect(logs).toEqual([]);
  });

  it('a sync started without an upload (no upload wired) writes nothing to the cloud', async () => {
    credentialSet('NOUP', VALUE, true, 'allow');
    await start(null);
    expect(cloud.writes).toHaveLength(0);
    expect(localNames()).toContain('NOUP');
    expect(fs.existsSync(stateFile)).toBe(false);
  });
});

describe('a re-join during or between upload passes', () => {
  const NAMES = ['REJOIN_1', 'REJOIN_2', 'REJOIN_3'];
  const mine = () => localNames().filter((n) => n.startsWith('REJOIN_')).sort();

  it('another server joined during the first of three secrets: the rest never goes to the old workspace and no local copy is removed', async () => {
    const other = await startFakeCloud();
    try {
      for (const n of NAMES) credentialSet(n, `${VALUE}-${n}`, true, 'allow');
      const up = uploader({
        fetch: async (...a) => {
          const res = await globalThis.fetch(...a);
          if (String(a[0]).endsWith('/device/secrets')) creds = { ...creds, server: other.server, workspaceId: 'ws-2', deviceId: 'dev-2', credential: 'fake-other-credential' };
          return res;
        },
      });
      await start(up);
      expect(secretWrites()).toHaveLength(1);
      expect(mine()).toEqual(NAMES);
      expect(logs.join('\n')).toContain('joined again during the pass');
    } finally {
      await other.close();
    }
  });

  it('joined again while the first of two members is sent: the second never goes out, and the reply links nothing', async () => {
    agents = [localAgent('alice'), localAgent('bob')];
    let posts = 0;
    const up = uploader({
      fetch: async (...a) => {
        const res = await globalThis.fetch(...a);
        if (String(a[0]).endsWith('/device/members')) { posts++; creds = { ...creds, workspaceId: 'ws-2', deviceId: 'dev-2', credential: 'fake-other-credential' }; }
        return res;
      },
    });
    await start(up);
    expect(posts).toBe(1);
    expect(agents.map((a) => a.cloudMember)).toEqual([undefined, undefined]);
  });

  it('a re-join seen only right before the local delete: the local copy stays', async () => {
    credentialSet('REJOIN_1', VALUE, true, 'allow');
    const old = creds;
    const joinedAgain = { ...creds, workspaceId: 'ws-2', deviceId: 'dev-2', credential: 'fake-other-credential' };
    const recorded = () => { try { return Object.keys(readUploadState(stateFile).secrets.uploaded).length > 0; } catch { return false; } };
    handle = startCloudSecretSync(deps(uploader(), { readCredentials: () => (recorded() ? joinedAgain : old) }));
    await handle.firstPull;
    expect(recorded()).toBe(true);
    expect(mine()).toEqual(['REJOIN_1']);
  });

  it('a server stop during a request is not a re-join: the reply is still recorded and nothing says joined again', async () => {
    agents = [localAgent('alice')];
    const up = uploader({
      fetch: async (...a) => {
        const res = await globalThis.fetch(...a);
        if (String(a[0]).endsWith('/device/members')) handle!.stop();
        return res;
      },
    });
    await start(up);
    expect(agents[0].cloudMember?.deviceId).toBe(FAKE_DEVICE);
    expect(logs.join('\n')).not.toContain('joined again');
  });

  it('members read for the earlier workspace never link a member after a re-join', async () => {
    agents = [localAgent('alice')];
    cloud.members.set('old-m', { id: 'old-m', friendlyName: 'alice', deviceId: FAKE_DEVICE, workFolder: agents[0].workFolder, version: 1 });
    let rejoined = false;
    const up = uploader({
      fetch: async (...a) => {
        const url = String(a[0]);
        if (rejoined && url.endsWith('/bootstrap')) return new Response('x', { status: 503 });
        if (rejoined && url.endsWith('/device/members')) return new Response(JSON.stringify({ error: { code: 'folder_taken' } }), { status: 409 });
        return globalThis.fetch(...a);
      },
    });
    await start(up);
    expect(agents[0].cloudMember).toEqual({ id: 'old-m', deviceId: FAKE_DEVICE });
    rejoined = true;
    cloud.setAcceptedCredentials(['fake-other-credential']);
    creds = { ...creds, deviceId: 'dev-2', credential: 'fake-other-credential' };
    await handle!.pull();
    expect(readUploadState(stateFile).binding?.deviceId).toBe('dev-2');
    expect(agents[0].cloudMember).toEqual({ id: 'old-m', deviceId: FAKE_DEVICE });
    expect(Object.values(readUploadState(stateFile).members).some((m) => m.cloudId === 'old-m')).toBe(false);
  });
});
