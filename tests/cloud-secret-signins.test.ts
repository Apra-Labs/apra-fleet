/**
 * Git sign-ins made from a cloud secret (provision_vcs_auth,
 * cloud-secret-signins.ts): they are renewed with the secret and removed with
 * it, also after a restart and on a member that was away, and no other sign-in
 * is ever touched. The members are fakes that keep their helper files; one
 * test runs the real commands in a temp home. Fake values only.
 */
import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { backupAndResetRegistry, makeTestAgent, makeTestLocalAgent, restoreRegistry, tokenInSignInWrite } from './test-helpers.js';
import { addAgent, getAgent, updateAgent } from '../src/services/registry.js';
import { provisionVcsAuth } from '../src/tools/provision-vcs-auth.js';
import { revokeVcsAuth } from '../src/tools/revoke-vcs-auth.js';
import { updateMember } from '../src/tools/update-member.js';
import { removeMember } from '../src/tools/remove-member.js';
import { memberDetail } from '../src/tools/member-detail.js';
import { vcsCredentialExec } from '../src/tools/vcs-credential-exec.js';
import { createCloudSignIns, endCloudSecrets, RETRY_FIRST_MS, SETTLE_AFTER_MS, type CloudSignIns } from '../src/services/cloud-secret-signins.js';
import { CloudSecretStore, setActiveCloudSecretStore, type CloudSecretEntry } from '../src/services/cloud-secret-store.js';
import { asPersonsVcsChange, asVcsUpkeep } from '../src/services/vcs-sign-in-guard.js';
import { cloudSecretsPath, setCloudSignInsListener } from '../src/services/cloud-secret-gate.js';
import { startCloudServices, type CloudStartupDeps } from '../src/services/cloud-startup.js';
import { credentialDelete, credentialSet } from '../src/services/credential-store.js';
import { CLEANUP_RETRY_MAX_MS, CLEANUP_RETRY_MS, cancelCredentialCleanup, scheduleCredentialCleanup, _getCleanupTimers } from '../src/services/credential-cleanup.js';
import { updateCloudSignIn } from '../src/services/vcs-credential-record.js';
import { vcsGitHelperRegistrations } from '../src/services/vcs-git-env.js';
import { LinuxCommands } from '../src/os/linux.js';
import { WindowsCommands } from '../src/os/windows.js';
import { WindowsGitBashCommands } from '../src/os/windows-gitbash.js';
import { GIT_HELPER_GONE, GIT_HELPER_NO_PASSWORD, GIT_HELPER_NOT_WRITTEN, GIT_HELPER_THERE } from '../src/os/os-commands.js';
import { CONFIRM_REFUSAL_MS, startCloudSecretSync, type CloudSecretSyncHandle } from '../src/services/cloud-secret-sync.js';
import { FAKE_CREDENTIAL, FAKE_WS, startFakeCloud, type FakeCloud } from './helpers/fake-cloud-device-sync.js';
import { createTextsSwitch, type TextsSwitch } from '../src/services/cloud-texts-switch.js';
import type { Agent } from '../src/types.js';

const joined = vi.hoisted(() => ({ ended: null as null | 'left' | 'off' }));
vi.mock('../src/services/cloud-joined.js', async (orig) => ({ ...(await orig() as object), cloudSyncEnded: () => joined.ended }));

/** The helper files on each fake member, and which members are away. */
const files = new Map<string, Map<string, string>>();
const away = new Set<string>();
/** The next look whether a member answers waits for this. */
let slowOnce: Promise<void> | null = null;
/** A sign-in file that gives no password. */
const EMPTY_FILE = 'no password in here';
/** Addresses where nothing answers (any more). */
const deadHosts = new Set<string>();
const hangs = new Set<string>();
/** Members where a write command ends well and changes nothing. */
const deaf = new Set<string>();
/** Members whose answer to a write command is lost. */
const lost = new Set<string>();
/** Members where a file cannot be restricted. */
const odd = new Set<string>();
const sent: { id: string; cmd: string }[] = [];
let onSend: ((id: string, cmd: string) => void) | null = null;

vi.mock('../src/services/strategy.js', () => ({
  getStrategy: (agent: { id: string; host?: string }) => ({
    testConnection: async () => { const wait = slowOnce; slowOnce = null; await wait; if (deadHosts.has(agent.host!)) return { ok: false, latencyMs: 1 }; if (hangs.has(agent.id)) await new Promise(() => {}); return { ok: !away.has(agent.id), latencyMs: 1 }; },
    execCommand: async (cmd: string) => {
      if (away.has(agent.id) || deadHosts.has(agent.host!)) throw new Error(`cannot reach it: ${cmd}`);
      sent.push({ id: agent.id, cmd });
      onSend?.(agent.id, cmd);
      const held = files.get(agent.id) ?? files.set(agent.id, new Map()).get(agent.id)!;
      const stem = /\.fleet-git-credential-([a-z-]+)\./.exec(cmd)?.[1];
      if (stem && cmd.includes('FLEET_GIT_HELPER_SHA256')) {
        if (held.get(stem) === EMPTY_FILE) return { stdout: '', stderr: GIT_HELPER_NO_PASSWORD, code: 1 };
        const token = tokenInSignInWrite(held.get(stem) ?? '');
        return { stdout: token === undefined ? 'FLEET_GIT_HELPER=gone' : `FLEET_GIT_HELPER_SHA256=${crypto.createHash('sha256').update(token).digest('hex')}\n`, stderr: '', code: 0 };
      }
      if (stem && cmd.includes('FLEET_GIT_HELPER=')) return { stdout: `FLEET_GIT_HELPER=${held.has(stem) ? 'there' : 'gone'}\n`, stderr: '', code: 0 };
      if (stem && cmd.startsWith('rm -f')) held.delete(stem);
      else if (stem && tokenInSignInWrite(cmd) !== undefined && !deaf.has(agent.id)) held.set(stem, cmd);
      if (stem && lost.has(agent.id) && tokenInSignInWrite(cmd) !== undefined) throw new Error('connection lost');
      return { stdout: stem && odd.has(agent.id) && tokenInSignInWrite(cmd) !== undefined ? 'FLEET_GIT_HELPER_FILE=unrestricted\n' : '', stderr: '', code: 0 };
    },
    transferFiles: vi.fn(), close: vi.fn(),
  }),
}));
vi.mock('../src/services/auth-socket.js', () => ({ collectOobApiKey: vi.fn().mockResolvedValue({ fallback: '[FAIL] cancelled in test' }) }));

const MARK = crypto.randomBytes(8).toString('hex');
const JOIN = { workspaceId: 'ws-1', deviceId: 'dev-1' };
let dir: string;
let clock: number;
let store: CloudSecretStore;
let signIns: CloudSignIns;
let logs: string[];
let timers: { fn: () => void; ms: number }[];
let member: Agent;

const entry = (over: Partial<CloudSecretEntry> = {}): CloudSecretEntry => ({ id: 's1', name: 'GIT_TOKEN', kind: 'static', valueVersion: 1, expiresAt: null, updatedAt: clock, networkPolicy: 'allow', deviceLinked: true, members: [], ...over });
const timerDeps = { setTimeout: (fn: () => void, ms: number) => { const t = { fn, ms }; timers.push(t); return t; }, clearTimeout: (t: unknown) => { timers = timers.filter((x) => x !== t); } };
const signInOf = (label = 'github', id = member.id) => getAgent(id)?.vcsCredentials?.[label]?.cloudSecret;
const fileOf = (label = 'github', id = member.id) => files.get(id)?.get(label);
const detail = async () => (JSON.parse(await memberDetail({ member_id: member.id, format: 'json' } as any)) as any).vcsCredentials;

/** The cloud's list arrived, with the values of all its secrets. */
async function list(...entries: CloudSecretEntry[]): Promise<void> {
  store.applyManifest(entries, entries.map((e) => e.id));
  for (const e of entries) store.setValue(e.id, e.valueVersion, `v${e.valueVersion}-${MARK}`);
  store.flush();
  signIns.reconcile();
  await signIns.idle();
}
const github = (over: Record<string, unknown> = {}) => provisionVcsAuth({ member_id: member.id, provider: 'github', github_mode: 'pat', token: '{{secret.GIT_TOKEN}}', non_interactive: true, ...over } as any);

function newServer(): void {
  signIns?.stop();
  timers = [];
  store = new CloudSecretStore({ detachFile: path.join(dir, 'd.json'), uploadStateFile: path.join(dir, 'u.json'), secretsFile: path.join(dir, 's.json'), now: () => clock, joined: () => ({ server: 'https://cloud.invalid', ...JOIN }), log: (m) => logs.push(m) });
  store.bindJoin({ server: 'https://cloud.invalid', ...JOIN });
  setActiveCloudSecretStore(store);
  signIns = createCloudSignIns({ store, join: () => JOIN, log: (m) => logs.push(m), now: () => clock, ...timerDeps });
  setCloudSignInsListener(() => signIns.reconcile());
}

beforeEach(async () => {
  backupAndResetRegistry();
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cloud-signins-'));
  clock = Date.now();
  logs = []; files.clear(); away.clear(); hangs.clear(); deaf.clear(); lost.clear(); odd.clear(); deadHosts.clear(); sent.length = 0; onSend = null; joined.ended = null;
  member = makeTestAgent({ friendlyName: 'build-box', os: 'linux' });
  addAgent(member);
  newServer();
  await list(entry());
});

afterEach(() => {
  signIns.stop();
  setCloudSignInsListener(null);
  setActiveCloudSecretStore(null);
  for (const key of Array.from(_getCleanupTimers().keys())) cancelCredentialCleanup(key.split('|')[0]);
  credentialDelete('GIT_TOKEN');
  restoreRegistry();
  fs.rmSync(dir, { recursive: true, force: true });
  fs.rmSync(cloudSecretsPath(), { force: true });
  expect(logs.join('\n')).not.toContain(MARK);
});

describe('provision_vcs_auth with a cloud secret', () => {
  it.each(['deny', 'something-new'])('is refused while its network policy is %s; nothing is sent', async (networkPolicy) => {
    await list(entry({ networkPolicy }));
    sent.length = 0;
    const said = JSON.stringify(await github());
    expect(said).toContain('secret_variable_denied');
    expect(said).not.toContain(MARK);
    expect(sent.some((s) => s.cmd.includes(MARK))).toBe(false);
    expect(signInOf()).toBeUndefined();
  });

  it('works for all three git hosts; the record names the secret, no answer holds the value, gh is not logged in', async () => {
    const answers = [
      await github({ gh_login: true }),
      await provisionVcsAuth({ member_id: member.id, provider: 'bitbucket', workspace: 'w', email: 'a@b.c', api_token: '{{secret.GIT_TOKEN}}', non_interactive: true } as any),
      await provisionVcsAuth({ member_id: member.id, provider: 'azure-devops', org_url: 'https://dev.azure.com/o', pat: '{{secret.GIT_TOKEN}}', non_interactive: true } as any),
    ];
    for (const a of answers) { expect(a.structuredContent).toMatchObject({ ok: true }); expect(JSON.stringify(a)).not.toContain(MARK); }
    expect(answers[0].text).toContain('the token comes from a cloud secret');
    expect(sent.some((s) => /gh(\.exe)? auth login/.test(s.cmd))).toBe(false);
    for (const label of ['github', 'bitbucket', 'azure-devops']) {
      expect(signInOf(label)).toEqual({ id: 's1', name: 'GIT_TOKEN', valueVersion: 1, ...JOIN });
      expect(getAgent(member.id)!.vcsCredentials![label].secretNames).toBeUndefined();
      expect(fileOf(label)).toContain(`v1-${MARK}`);
    }
    expect(JSON.stringify(await detail())).not.toContain(MARK);
    expect((await detail())[0]).toMatchObject({ label: 'github', cloudSecret: 'GIT_TOKEN' });
  });

  it('a local secret, an App and an unused token field leave no trace of the cloud in the record', async () => {
    credentialSet('GIT_TOKEN', 'local-token', true, 'allow');
    await list(entry({ updatedAt: 1 }));
    await github();
    expect(getAgent(member.id)!.vcsCredentials!.github).toMatchObject({ secretNames: ['GIT_TOKEN'] });
    expect(signInOf()).toBeUndefined();
    expect((await detail())[0]).not.toHaveProperty('cloudSecret');
  });

  it('the secret must be the whole value; and it must allow the member', async () => {
    expect((await github({ token: 'x{{secret.GIT_TOKEN}}' })).text).toContain('must be the whole value of the field');
    await list(entry({ deviceLinked: false, members: [] }));
    expect((await github()).structuredContent).toMatchObject({ ok: false });
    expect(files.get(member.id)?.size ?? 0).toBe(0);
    expect(getAgent(member.id)!.vcsCredentials ?? {}).toEqual({});
  });

  it('a deploy that breaks off leaves no file nobody knows of', async () => {
    onSend = (_id, cmd) => { if (cmd.includes('chmod')) { files.set(member.id, new Map([['github', cmd]])); throw new Error('connection lost'); } };
    expect((await github()).structuredContent).toMatchObject({ ok: false });
    onSend = null;
    signIns.reconcile(); await signIns.idle();
    expect(fileOf()).toBeUndefined();
    expect(getAgent(member.id)!.vcsCredentials ?? {}).toEqual({});
  });

  it('withdrawn while it is deployed: it is removed right after', async () => {
    onSend = (_id, cmd) => { if (cmd.includes('chmod')) store.applyManifest([], []); };
    await github();
    await signIns.idle();
    expect(fileOf()).toBeUndefined();
  });
});

describe('the sign-in follows the cloud secret', () => {
  beforeEach(async () => { await github(); await signIns.idle(); sent.length = 0; });

  it('a new value is written again, once, in the same place', async () => {
    await provisionVcsAuth({ member_id: member.id, provider: 'bitbucket', workspace: 'w', email: 'a@b.c', api_token: 'typed', non_interactive: true } as any);
    await list(entry({ valueVersion: 2 }));
    expect(fileOf()).toContain(`v2-${MARK}`);
    expect(signInOf()).toMatchObject({ valueVersion: 2 });
    expect(Object.keys(getAgent(member.id)!.vcsCredentials!)).toEqual(['github', 'bitbucket']);
    sent.length = 0;
    await list(entry({ valueVersion: 2 }));
    expect(sent).toEqual([]);
  });

  it.each([
    ['linux', 'tok\r\ncopy nul ran', 'has a line break in it'], ['windows', 'tok\ncopy nul ran', 'has a line break in it'],
    ['windows', 'tok\uff06copy nul ran', 'no plain ASCII'], ['linux', '\r\n', 'is empty'],
  ] as const)('a new value that cannot be written (%s, %j): nothing is sent, the old sign-in stays, one line; the next version is written', async (osName, value, text) => {
    await github();
    updateAgent(member.id, { os: osName });
    sent.length = 0;
    logs = [];
    store.applyManifest([entry({ valueVersion: 2 })], ['s1']);
    store.setValue('s1', 2, value);
    for (let i = 0; i < 3; i++) { signIns.reconcile(); await signIns.idle(); }
    expect(sent).toEqual([]);
    expect(timers.filter((t) => t.ms === RETRY_FIRST_MS)).toEqual([]);
    expect(signInOf()).toMatchObject({ valueVersion: 1 });
    expect(signInOf()?.removal).toBeUndefined();
    expect(logs).toEqual([expect.stringMatching(new RegExp(`GIT_TOKEN: its new value .*${text}.*"github" of member build-box .*keeps the old value`))]);
    expect(logs.join()).not.toMatch(/tok[^e]|copy/);
    updateAgent(member.id, { os: 'linux' });
    await list(entry({ valueVersion: 3 }));
    expect(signInOf()).toMatchObject({ valueVersion: 3 });
    expect(fileOf()).toContain(`v3-${MARK}`);
  });

  it('a value with line breaks at the end is used without them, first and when renewed', async () => {
    store.setValue('s1', 1, `v1-${MARK}\r\n`);
    expect((await github()).structuredContent.ok).toBe(true);
    expect(fileOf()).toContain(`'password=v1-${MARK}'`);
    store.applyManifest([entry({ valueVersion: 2 })], ['s1']);
    store.setValue('s1', 2, `v2-${MARK}\n`);
    signIns.reconcile();
    await signIns.idle();
    expect(fileOf()).toContain(`'password=v2-${MARK}'`);
    expect(signInOf()).toMatchObject({ valueVersion: 2 });
  });

  it('provisioning a value that cannot be written: refused before anything is sent or recorded; the answer names field and secret', async () => {
    const before = getAgent(member.id)?.vcsCredentials;
    for (const [provider, over, field] of [['github', {}, 'token'], ['bitbucket', { api_token: '{{secret.GIT_TOKEN}}', workspace: 'ws', token: undefined }, 'api_token'], ['azure-devops', { pat: '{{secret.GIT_TOKEN}}', org_url: 'https://dev.azure.com/o', token: undefined }, 'pat']] as const) {
      store.setValue('s1', 1, `${MARK}\r\ncopy nul ran`);
      sent.length = 0;
      const r = await github({ provider, ...over });
      expect(r.structuredContent).toMatchObject({ ok: false, reason: 'credential_assembly_failed' });
      expect(r.text).toContain(`"${field}" (secret "GIT_TOKEN") has a line break in it. Nothing was sent`);
      expect(JSON.stringify(r)).not.toMatch(new RegExp(`${MARK}|copy nul`));
      expect(sent).toEqual([]);
      expect(getAgent(member.id)?.vcsCredentials).toEqual(before);
    }
    // A local secret and a typed token go the same way; a field that is not used is no reason.
    await list();
    sent.length = 0;
    credentialSet('GIT_TOKEN', 'a\nb', true, 'allow');
    expect((await github()).text).toContain('(secret "GIT_TOKEN") has a line break in it');
    expect((await github({ token: 'a\tb' })).text).toContain('"token" has a control character in it');
    expect(sent).toEqual([]);
    expect((await github({ provider: 'bitbucket', api_token: 'good', workspace: 'ws', token: 'a\tb' })).structuredContent.ok).toBe(true);
  });

  it('a write that changed nothing on the member does not count: the version stays, the log says so, and it is tried again', async () => {
    deaf.add(member.id);
    await list(entry({ valueVersion: 2 }));
    expect(signInOf()).toMatchObject({ valueVersion: 1 });
    expect(signIns.open()).toBe(true);
    expect(logs.join('\n')).toContain('could not be written again with the new value');
    expect(logs.join('\n')).not.toContain('was written again with the new value');
    deaf.clear();
    timers.find((t) => t.ms === RETRY_FIRST_MS)!.fn();
    await signIns.idle();
    expect(fileOf()).toContain(`v2-${MARK}`);
    expect(signInOf()).toMatchObject({ valueVersion: 2 });
    expect(signIns.open()).toBe(false);
  });

  it('a member that never answers does not hold up the others', async () => {
    const other = makeTestAgent({ friendlyName: 'other-box', os: 'linux' });
    addAgent(other);
    await provisionVcsAuth({ member_id: other.id, provider: 'github', github_mode: 'pat', token: '{{secret.GIT_TOKEN}}', non_interactive: true } as any);
    await signIns.idle();
    hangs.add(member.id);
    for (const v of [2, 3]) {
      store.applyManifest([entry({ valueVersion: v })]);
      store.setValue('s1', v, `v${v}-${MARK}`);
      signIns.reconcile();
      await vi.waitFor(() => expect(signInOf('github', other.id)).toMatchObject({ valueVersion: v }));
    }
    expect(signInOf()).toMatchObject({ valueVersion: 1 });
  });

  it('a new value reaches the sign-ins of the other two git hosts too, with their own user name and host', async () => {
    await provisionVcsAuth({ member_id: member.id, provider: 'bitbucket', workspace: 'w', email: 'a@b.c', api_token: '{{secret.GIT_TOKEN}}', non_interactive: true } as any);
    await provisionVcsAuth({ member_id: member.id, provider: 'azure-devops', org_url: 'https://dev.azure.com/o', pat: '{{secret.GIT_TOKEN}}', non_interactive: true } as any);
    const before = ['bitbucket', 'azure-devops'].map((l) => fileOf(l)!);
    for (const f of before) expect(f).toContain(`v1-${MARK}`);
    await list(entry({ valueVersion: 2 }));
    expect(['bitbucket', 'azure-devops'].map((l) => fileOf(l))).toEqual(before.map((f) => f.replaceAll(`v1-${MARK}`, `v2-${MARK}`)));
    expect(signInOf('bitbucket')).toMatchObject({ valueVersion: 2 });
    expect(signInOf('azure-devops')).toMatchObject({ valueVersion: 2 });
  });

  it('a new value that cannot be written on a member that answers: the old one stays recorded, and the next tries come later and later', async () => {
    onSend = (_id, cmd) => { if (tokenInSignInWrite(cmd) !== undefined) throw new Error(GIT_HELPER_NOT_WRITTEN); };
    timers = [];
    await list(entry({ valueVersion: 2 }));
    for (const n of [1, 2, 4]) {
      const next = timers.find((t) => t.ms === RETRY_FIRST_MS * n)!;
      expect(next).toBeDefined();
      expect(signInOf()).toMatchObject({ valueVersion: 1 });
      timers = [];
      next.fn(); await signIns.idle();
    }
    expect(logs.filter((l) => l.includes('could not be written again'))).toHaveLength(1);
    onSend = null;
    timers.find((t) => t.ms === RETRY_FIRST_MS * 8)!.fn(); await signIns.idle();
    expect(fileOf()).toContain(`v2-${MARK}`);
  });

  it('upkeep and a call by a person never work on one sign-in at the same time', async () => {
    const order: string[] = [];
    let release!: () => void;
    const step = asVcsUpkeep(member.id, 'github', async () => { order.push('upkeep'); await new Promise<void>((r) => { release = r; }); order.push('upkeep done'); return true; });
    const call = github({ token: 'typed-by-hand' });
    onSend = () => { if (!order.includes('call')) order.push('call'); };
    await new Promise((r) => setTimeout(r, 20));
    expect(order).toEqual(['upkeep']);
    release(); await step; await call;
    expect(order).toEqual(['upkeep', 'upkeep done', 'call']);

    // The other way round: the step is not run and is tried again.
    await github();
    let end!: () => void;
    const held = asPersonsVcsChange(member.id, 'github', () => new Promise<void>((r) => { end = r; }));
    sent.length = 0; timers = [];
    await list(entry({ valueVersion: 2 }));
    expect(sent.filter((s) => tokenInSignInWrite(s.cmd) !== undefined)).toEqual([]);
    end(); await held;
    timers.find((t) => t.ms === RETRY_FIRST_MS)!.fn(); await signIns.idle();
    expect(fileOf()).toContain(`v2-${MARK}`);
  });

  it('a sign-in by hand over it: the cloud one is taken away first; when the new one then fails, nothing of either is left to be mistaken', async () => {
    onSend = (_id, cmd) => { if (tokenInSignInWrite(cmd) !== undefined) throw new Error('connection lost'); };
    expect((await github({ token: 'typed-by-hand' })).structuredContent).toMatchObject({ ok: false });
    onSend = null;
    expect(fileOf()).toBeUndefined();
    expect(getAgent(member.id)!.vcsCredentials ?? {}).toEqual({});
  });

  it('the new one cannot be written: the answer says that the cloud one is gone, not that it is unchanged; over any other sign-in it is unchanged', async () => {
    const text = async () => { onSend = (_id, cmd) => { if (tokenInSignInWrite(cmd) !== undefined) throw new Error(GIT_HELPER_NOT_WRITTEN); }; const r = await github({ token: 'typed-by-hand' }); onSend = null; return r.text; };
    const over = await text();
    expect(fileOf()).toBeUndefined();
    expect(over).toContain('could not be written on the member');
    expect(over).toContain('is already removed: there is none now');
    expect(over).not.toContain('unchanged');
    await github({ token: 'typed-before' });
    expect(await text()).toContain('an earlier file is unchanged');
  });

  it.each([
    ['withdrawn or deleted in the cloud', () => list(), 'was withdrawn or deleted'],
    ['expired', async () => { store.applyManifest([entry({ expiresAt: clock + 1000 })]); signIns.reconcile(); await signIns.idle(); clock += 1000; timers.find((t) => t.ms === 1000)!.fn(); await signIns.idle(); }, 'has expired'],
    ['deleted on this computer', async () => { credentialDelete('GIT_TOKEN'); signIns.reconcile(); await signIns.idle(); }, 'was deleted on this computer'],
  ])('%s: the file and the record go, and the log says so', async (_n, act, text) => {
    await (act as () => Promise<void>)();
    expect(fileOf()).toBeUndefined();
    expect(getAgent(member.id)!.vcsCredentials ?? {}).toEqual({});
    expect(logs.join('\n')).toMatch(new RegExp(`build-box was removed: .*${text}`));
  });

  it('expired while the records cannot be written: looked at again after a while, not at once and without end', async () => {
    store.applyManifest([entry({ expiresAt: clock + 1000 })]); signIns.reconcile(); await signIns.idle();
    clock += 1000;
    const due = timers.find((t) => t.ms === 1000)!;
    timers = [];
    const write = vi.spyOn(fs, 'renameSync').mockImplementation(() => { throw Object.assign(new Error('full'), { code: 'ENOSPC' }); });
    try { due.fn(); await signIns.idle(); } finally { write.mockRestore(); }
    expect(signInOf()?.removal).toBeUndefined();
    expect(timers.length).toBeGreaterThan(0);
    expect(timers.filter((t) => t.ms < RETRY_FIRST_MS)).toEqual([]);
    timers[0].fn(); await signIns.idle();
    expect(fileOf()).toBeUndefined();
  });

  it('shared with nobody any more: removed also from a member whose cloud id is not known', async () => {
    await github();
    await list(entry({ deviceLinked: false, members: [] }));
    expect(fileOf()).toBeUndefined();
  });

  it('no longer shared with this member: removed there, kept on the one that may have it; unknown members remove nothing', async () => {
    const other = makeTestAgent({ friendlyName: 'other-box', os: 'linux' });
    addAgent(other);
    await provisionVcsAuth({ member_id: other.id, provider: 'github', github_mode: 'pat', token: '{{secret.GIT_TOKEN}}', non_interactive: true } as any);
    // Nobody knows the cloud ids of the members yet.
    await list(entry({ deviceLinked: false, members: ['m-other'] }));
    expect([fileOf(), fileOf('github', other.id)].every(Boolean)).toBe(true);
    updateAgent(member.id, { cloudMember: { id: 'm-build', deviceId: 'dev-1' } } as Partial<Agent>);
    updateAgent(other.id, { cloudMember: { id: 'm-other', deviceId: 'dev-1' } } as Partial<Agent>);
    // A list of members that is not understood says nothing.
    await list(entry({ deviceLinked: false, members: 'x' as never }));
    expect(fileOf()).toBeDefined();
    await list(entry({ deviceLinked: false, members: ['m-other'] }));
    expect(fileOf()).toBeUndefined();
    expect(fileOf('github', other.id)).toBeDefined();
  });

  it('a member that is away: not used from that moment, removed when it is back, also after a restart; the log names it once', async () => {
    away.add(member.id);
    await list();
    expect(signInOf()?.removal).toMatchObject({ why: 'withdrawn' });
    // Nothing uses it any more.
    expect(vcsGitHelperRegistrations(getAgent(member.id)!)).toEqual([]);
    const exec = await vcsCredentialExec({ member_id: member.id, label: 'github', command: 'true' } as any);
    expect(JSON.stringify(exec)).toContain('is no longer used: the cloud secret was withdrawn or deleted');
    expect(logs.filter((l) => l.includes('build-box could not be removed (the member cannot be reached)'))).toHaveLength(1);
    expect(timers.map((t) => t.ms)).toContain(RETRY_FIRST_MS);
    // The secret comes back and the server starts again: the removal is still done.
    newServer();
    signIns.reconcile(); await signIns.idle();
    expect(fileOf()).toBeDefined();
    away.clear();
    timers.find((t) => t.ms >= RETRY_FIRST_MS)!.fn();
    await signIns.idle();
    expect(fileOf()).toBeUndefined();
    expect(getAgent(member.id)!.vcsCredentials ?? {}).toEqual({});
    expect(signIns.open()).toBe(false);
  });

  it('member_detail shows a removal that is still open', async () => {
    away.add(member.id);
    await list();
    const held = getAgent(member.id)!;
    away.clear();
    signIns.stop();
    updateAgent(member.id, { vcsCredentials: held.vcsCredentials });
    expect((await detail())[0]).toMatchObject({ cloudSecret: 'GIT_TOKEN', removalPending: { reason: 'the cloud secret was withdrawn or deleted', since: expect.any(String) } });
  });

  it('vcs_credential_exec by URL, when the only sign-in waits for its removal: refused with the reason, and its file is not read', async () => {
    await provisionVcsAuth({ member_id: member.id, provider: 'bitbucket', workspace: 'w', email: 'a@b.c', api_token: 'typed', non_interactive: true } as any);
    away.add(member.id);
    await list();
    away.clear(); sent.length = 0;
    const r = await vcsCredentialExec({ member_id: member.id, url: 'https://github.com/acme/widgets.git', command: 'true' } as any);
    expect(JSON.stringify(r)).toContain('is no longer used: the cloud secret was withdrawn or deleted');
    expect(sent).toEqual([]);
  });

  it('a file that is still there after the remove command keeps the removal open', async () => {
    onSend = (_id, cmd) => { if (cmd.startsWith('rm -f')) throw new Error(`in use ${cmd}`); };
    await list();
    expect(signInOf()?.removal).toBeDefined();
    onSend = null;
    timers.find((t) => t.ms === RETRY_FIRST_MS)!.fn();
    await signIns.idle();
    expect(fileOf()).toBeUndefined();
  });

  it('the label holds a hand-made sign-in since: neither a withdrawal nor a new value touches it', async () => {
    away.add(member.id);
    await list();
    away.clear();
    expect((await github({ token: 'typed-by-hand' })).structuredContent).toMatchObject({ ok: true });
    await signIns.idle();
    sent.length = 0;
    timers.forEach((t) => t.fn());
    await signIns.idle();
    await list(entry({ valueVersion: 3 }));
    expect(fileOf()).toContain('typed-by-hand');
    expect(sent).toEqual([]);
    expect(signInOf()).toBeUndefined();
  });

  it('a change meant for the sign-in of one secret never reaches what the label holds now', async () => {
    expect(updateCloudSignIn(member.id, 'github', 'another-secret', () => null)).toBe(false);
    await github({ token: 'typed-by-hand' });
    expect(updateCloudSignIn(member.id, 'github', 's1', () => null)).toBe(false);
    expect(getAgent(member.id)!.vcsCredentials!.github).toBeDefined();
  });

  it('revoke_vcs_auth ends it: nothing is left to renew or remove', async () => {
    await revokeVcsAuth({ member_id: member.id, provider: 'github' } as any);
    sent.length = 0;
    await list(entry({ valueVersion: 2 }));
    expect(sent).toEqual([]);
    expect(fileOf()).toBeUndefined();
  });

  /** Another program holds the file: the remove command ends well and the file stays. */
  const holdFile = () => { const content = fileOf()!; onSend = (id, cmd) => { if (cmd.includes('FLEET_GIT_HELPER=')) files.get(id)!.set('github', content); }; };

  it.each([['made from a cloud secret', false], ['that may hold a cloud value', true]])('revoke_vcs_auth of a sign-in %s whose file stays: it says so and keeps the record; the next try ends it', async (_n, noted) => {
    if (noted) {
      signIns.stop(); // or the upkeep settles it first
      await github({ token: 'typed-by-hand' });
      lost.add(member.id);
      await github();
      lost.clear();
    }
    const before = getAgent(member.id)!.vcsCredentials!.github;
    expect(!!before.unsettled).toBe(noted);
    holdFile();
    const text = await revokeVcsAuth({ member_id: member.id, provider: 'github' } as any);
    expect(text).toMatch(/^\[FAIL\] .*"github" on "build-box".*could not be removed/);
    expect(getAgent(member.id)!.vcsCredentials!.github).toEqual(before);
    onSend = null;
    expect(await revokeVcsAuth({ member_id: member.id, provider: 'github' } as any)).toMatch(/^\[OK\]/);
    expect(fileOf()).toBeUndefined();
    expect(getAgent(member.id)!.vcsCredentials).toEqual({});
  });

  it('the clean-up at the expiry a person gave: a file that stays keeps the record, and it is tried again until it is gone', async () => {
    const expiresAt = new Date(clock - 1000).toISOString();
    updateAgent(member.id, { vcsCredentials: { github: { ...getAgent(member.id)!.vcsCredentials!.github, expiresAt } } });
    holdFile();
    vi.useFakeTimers();
    try {
      scheduleCredentialCleanup(member.id, 'github', expiresAt);
      await vi.advanceTimersByTimeAsync(5000);
      expect(sent.some((s) => s.cmd.startsWith('rm -f'))).toBe(true);
      expect(signInOf()).toBeDefined();
      onSend = null;
      await vi.advanceTimersByTimeAsync(CLEANUP_RETRY_MS);
      expect(fileOf()).toBeUndefined();
      expect(getAgent(member.id)!.vcsCredentials).toEqual({});
      expect(_getCleanupTimers().size).toBe(0);
    } finally { vi.useRealTimers(); }
  });

  /** The sign-in of `member` has an expiry of its own, and it is past. */
  const expireNow = (): string => {
    const expiresAt = new Date(clock - 1000).toISOString();
    updateAgent(member.id, { vcsCredentials: { github: { ...getAgent(member.id)!.vcsCredentials!.github, expiresAt } } });
    return expiresAt;
  };

  it('provision_vcs_auth while the expired sign-in is being cleaned up: the new file and its record stay', async () => {
    const expiresAt = expireNow();
    const content = fileOf()!;
    let again: Promise<unknown> | null = null;
    onSend = (id, cmd) => {
      // Between two removals: the file is held, and the sign-in is set up again.
      if (again || !cmd.includes('FLEET_GIT_HELPER=')) return;
      files.get(id)!.set('github', content);
      again = github();
    };
    scheduleCredentialCleanup(member.id, 'github', expiresAt);
    await vi.waitFor(() => expect(again).not.toBeNull());
    expect(((await again!) as any).structuredContent).toMatchObject({ ok: true });
    await new Promise((r) => setTimeout(r, 1000));
    expect(fileOf()).toContain(`v1-${MARK}`);
    expect(signInOf()).toMatchObject({ id: 's1' });
    expect(getAgent(member.id)!.vcsCredentials!.github.expiresAt).toBeUndefined();
    expect(_getCleanupTimers().size).toBe(0);
  });

  it('provision_vcs_auth while the clean-up waits for the member to answer: the record is read again, and the new one stays', async () => {
    const expiresAt = expireNow();
    let answer!: () => void;
    slowOnce = new Promise<void>((r) => { answer = r; });
    scheduleCredentialCleanup(member.id, 'github', expiresAt);
    await vi.waitFor(() => expect(slowOnce).toBeNull());
    expect(((await github()) as any).structuredContent).toMatchObject({ ok: true });
    sent.length = 0;
    answer();
    await new Promise((r) => setTimeout(r, 200));
    expect(sent).toEqual([]);
    expect(fileOf()).toContain(`v1-${MARK}`);
    expect(signInOf()).toMatchObject({ id: 's1' });
    expect(_getCleanupTimers().size).toBe(0);
  });

  it('the clean-up of an expired sign-in while a person works on it: nothing is sent, and it is done later', async () => {
    const expiresAt = expireNow();
    let end!: () => void;
    const held = asPersonsVcsChange(member.id, 'github', () => new Promise<void>((r) => { end = r; }));
    sent.length = 0;
    vi.useFakeTimers();
    try {
      scheduleCredentialCleanup(member.id, 'github', expiresAt);
      await vi.advanceTimersByTimeAsync(1000);
      expect(sent).toEqual([]);
      end(); await held;
      await vi.advanceTimersByTimeAsync(CLEANUP_RETRY_MS);
      expect(fileOf()).toBeUndefined();
      expect(getAgent(member.id)!.vcsCredentials).toEqual({});
    } finally { vi.useRealTimers(); }
  });

  it.each([
    ['the member is away', () => { away.add(member.id); }, () => away.clear()],
    ['the command breaks off', () => { onSend = () => { throw new Error('connection lost'); }; }, () => { onSend = null; }],
  ])('the clean-up of an expired sign-in when %s: tried again at growing intervals, at most half an hour, and said once', async (_n, fail, heal) => {
    const expiresAt = expireNow();
    const said = vi.spyOn(console, 'error').mockImplementation(() => {});
    fail();
    vi.useFakeTimers();
    try {
      scheduleCredentialCleanup(member.id, 'github', expiresAt);
      await vi.advanceTimersByTimeAsync(100);
      await vi.advanceTimersByTimeAsync(CLEANUP_RETRY_MS);
      heal(); // the next try comes two minutes after the second
      await vi.advanceTimersByTimeAsync(2 * CLEANUP_RETRY_MS - 1000);
      expect(fileOf()).toBeDefined();
      fail();
      await vi.advanceTimersByTimeAsync(5 * 60 * 60_000);
      expect(signInOf()).toBeDefined();
      heal();
      await vi.advanceTimersByTimeAsync(CLEANUP_RETRY_MAX_MS);
      expect(fileOf()).toBeUndefined();
      expect(getAgent(member.id)!.vcsCredentials).toEqual({});
      expect(said.mock.calls.filter((c) => String(c[0]).includes('could not be removed from the member'))).toHaveLength(1);
    } finally { vi.useRealTimers(); said.mockRestore(); }
  });

  it('after a restart without a list from the cloud nothing is removed; not even with an empty store', async () => {
    fs.rmSync(path.join(dir, 's.json'), { force: true });
    newServer();
    signIns.reconcile(); await signIns.idle();
    expect(fileOf()).toBeDefined();
    expect(signInOf()?.removal).toBeUndefined();
  });

  it('an entry of the list that was not understood is not a withdrawal', async () => {
    store.applyManifest([], ['s1']);
    signIns.reconcile(); await signIns.idle();
    expect(fileOf()).toBeDefined();
  });

  it('held back by a refused credential: nothing is removed; refused for good: all of it is', async () => {
    store.suspend({ credential: 'x', at401: clock });
    signIns.reconcile(); await signIns.idle();
    expect(fileOf()).toBeDefined();
    store.wipe();
    signIns.endAll('refused'); await signIns.idle();
    expect(fileOf()).toBeUndefined();
  });

  it('refused for good while the records cannot be written: tried again until the sign-ins are gone', async () => {
    store.wipe();
    timers = [];
    const write = vi.spyOn(fs, 'renameSync').mockImplementation(() => { throw Object.assign(new Error('full'), { code: 'ENOSPC' }); });
    try { signIns.endAll('refused'); await signIns.idle(); } finally { write.mockRestore(); }
    expect(fileOf()).toBeDefined();
    expect(signIns.open()).toBe(true);
    timers.find((t) => t.ms === RETRY_FIRST_MS)!.fn(); await signIns.idle();
    expect(fileOf()).toBeUndefined();
    expect(logs.join('\n')).toContain('was removed: the cloud no longer accepts this computer');
    // Accepted again: a sign-in that is set up again stays.
    await list(entry());
    await github();
    signIns.reconcile(); await signIns.idle();
    expect(fileOf()).toBeDefined();
    expect(signInOf()?.removal).toBeUndefined();
    // The old reason does not come back when the list is forgotten once more.
    store.wipe();
    signIns.reconcile(); await signIns.idle();
    expect(fileOf()).toBeDefined();
  });

  it('another join: removed', async () => {
    signIns.stop();
    signIns = createCloudSignIns({ store: null, join: () => ({ workspaceId: 'ws-2', deviceId: 'dev-1' }), log: (m) => logs.push(m), ...timerDeps });
    signIns.reconcile(); await signIns.idle();
    expect(fileOf()).toBeUndefined();
  });
});

describe('a deploy from a cloud secret over another sign-in that breaks off', () => {
  const byHand = () => github({ token: 'typed-by-hand' });
  const later = async (ms: number) => { clock += ms; signIns.reconcile(); await signIns.idle(); };

  it('the value arrived, the answer did not: once found there, it follows the secret, and goes with it', async () => {
    await byHand();
    lost.add(member.id);
    expect((await github()).structuredContent).toMatchObject({ ok: false });
    lost.clear();
    const noted = JSON.stringify(getAgent(member.id));
    expect(noted).not.toContain(MARK);
    expect(noted).not.toContain(crypto.createHash('sha256').update(`v1-${MARK}`).digest('hex'));
    await later(0);
    expect(signInOf()).toMatchObject({ id: 's1', valueVersion: 1 });
    await list();
    expect(fileOf()).toBeUndefined();
  });

  it('the same when the secret is withdrawn before the member can be asked', async () => {
    await byHand();
    lost.add(member.id);
    onSend = (_id, cmd) => { if (tokenInSignInWrite(cmd) !== undefined) away.add(member.id); };
    await github();
    onSend = null; lost.clear();
    await list();
    expect(fileOf()).toBeDefined();
    away.clear();
    await later(RETRY_FIRST_MS);
    expect(fileOf()).toBeUndefined();
    expect(getAgent(member.id)!.vcsCredentials ?? {}).toEqual({});
  });

  it.each([['the cloud refused this computer', () => signIns.endAll('refused')], ['withdrawn', () => store.applyManifest([])]])('%s while the member is away: noted for good, also when the secret is listed again before the member is back', async (_n, end) => {
    await byHand();
    lost.add(member.id);
    onSend = (_id, cmd) => { if (tokenInSignInWrite(cmd) !== undefined) away.add(member.id); };
    await github();
    onSend = null; lost.clear();
    end();
    signIns.reconcile();
    await signIns.idle();
    store.applyManifest([entry()]);
    store.setValue('s1', 1, `v1-${MARK}`);
    away.clear();
    await later(RETRY_FIRST_MS);
    expect(fileOf()).toBeUndefined();
  });

  it('the value did not arrive: the sign-in by hand stays, whatever happens to the secret', async () => {
    await byHand();
    onSend = (_id, cmd) => { if (tokenInSignInWrite(cmd) !== undefined) throw new Error('connection lost'); };
    await github();
    onSend = null;
    await list();
    expect(getAgent(member.id)!.vcsCredentials!.github.unsettled).toBeDefined();
    await later(SETTLE_AFTER_MS + 60_000);
    expect(getAgent(member.id)!.vcsCredentials!.github).toEqual({ provider: 'github', scopeUrl: 'https://github.com', memberScoped: true });
    expect(fileOf()).toContain('typed-by-hand');
    expect(signIns.open()).toBe(false);
  });

  it.each([['settled', false], ['taken away with the member', true]])('a file that gives no password does not hold the value: the note is %s', async (_n, remove) => {
    await byHand();
    lost.add(member.id);
    signIns.stop();
    await github();
    lost.clear();
    files.get(member.id)!.set('github', EMPTY_FILE);
    if (remove) { expect(JSON.stringify(await removeMember({ member_id: member.id, force: true } as any))).not.toContain('are still on the member'); return; }
    newServer();
    await later(SETTLE_AFTER_MS + 60_000);
    expect(getAgent(member.id)!.vcsCredentials!.github.unsettled).toBeUndefined();
  });

  it('a renewal is not done while the file gives no password', async () => {
    await github();
    onSend = (id, cmd) => { if (cmd.includes('FLEET_GIT_HELPER_SHA256')) files.get(id)!.set('github', EMPTY_FILE); };
    await list(entry({ valueVersion: 2 }));
    onSend = null;
    expect(signInOf()).toMatchObject({ valueVersion: 1 });
  });

  it('over a sign-in from another cloud secret: the file is removed', async () => {
    await list(entry({ id: 's0', name: 'OLD_TOKEN' }), entry());
    await github({ token: '{{secret.OLD_TOKEN}}' });
    lost.add(member.id);
    await github();
    lost.clear();
    await later(RETRY_FIRST_MS);
    expect(fileOf()).toBeUndefined();
    expect(getAgent(member.id)!.vcsCredentials ?? {}).toEqual({});
  });
});

describe('a member whose home takes no file permissions', () => {
  it.each([['a cloud secret', undefined], ['a typed token', 'typed-by-hand']])('%s: it succeeds, and the answer has the warning; elsewhere there is none', async (_n, token) => {
    const ask = () => github(token ? { token } : {});
    expect((await ask()).structuredContent).toMatchObject({ ok: true, fileWarning: null });
    odd.add(member.id);
    const r = await ask();
    expect(r.structuredContent).toMatchObject({ ok: true, fileWarning: expect.stringContaining('could not be restricted to your user') });
    expect(r.text).toMatch(/\[WARN\] On this member the git sign-in works, but its file could not be restricted.*Use a home folder/);
  });

  it('a new value is written all the same; the log says it once for the member', async () => {
    odd.add(member.id);
    await github();
    for (const v of [2, 3]) await list(entry({ valueVersion: v }));
    expect(signInOf()).toMatchObject({ valueVersion: 3 });
    expect(logs.filter((l) => l.includes('could not be restricted'))).toHaveLength(1);
  });
});

describe('update_member to another host, port or user', () => {
  it.each([{ host: 'other.example' }, { username: 'someone' }, { port: 2222 }])('%j: the cloud sign-ins are taken off the old target first, others stay', async (change) => {
    await github();
    await provisionVcsAuth({ member_id: member.id, provider: 'bitbucket', workspace: 'w', email: 'a@b.c', api_token: 'typed', non_interactive: true } as any);
    const hosts: string[] = [];
    onSend = (_id, cmd) => { if (cmd.startsWith('rm -f') && cmd.includes('credential-github')) hosts.push(getAgent(member.id)!.host + getAgent(member.id)!.username + getAgent(member.id)!.port); };
    const text = String(await updateMember({ member_id: member.id, ...change } as any));
    onSend = null;
    expect(hosts).toEqual([`${member.host}${member.username}${member.port}`]);
    expect(fileOf()).toBeUndefined();
    expect(fileOf('bitbucket')).toBeDefined();
    expect(Object.keys(getAgent(member.id)!.vcsCredentials!)).toEqual(['bitbucket']);
    expect(text).toContain('Run provision_vcs_auth for it again');
    expect(text).not.toContain('could not be removed');
  });

  it('the old target is away: the answer names the file that stays, and nothing is later called removed', async () => {
    await github();
    away.add(member.id);
    expect(String(await updateMember({ member_id: member.id, host: 'other.example' } as any))).toContain('could not be removed from');
    away.clear();
    await list();
    expect(fileOf()).toBeDefined();
    expect(logs.join('\n')).not.toContain('was removed');
  });

  it.each([['made from a cloud secret', false], ['that may hold a cloud value', true]])('the same computer has a new address: a sign-in %s is removed there', async (_n, noted) => {
    if (noted) { signIns.stop(); await github({ token: 'typed-by-hand' }); lost.add(member.id); }
    await github();
    lost.clear();
    expect(fileOf()).toContain(`v1-${MARK}`);
    deadHosts.add(member.host!);
    const text = String(await updateMember({ member_id: member.id, host: 'new-address.example' } as any));
    expect(fileOf()).toBeUndefined();
    expect(text).not.toContain('could not be removed');
    expect(text).toMatch(/taken away at the new address, because .* did not answer: "github" .*If that is another computer, these files may still be there/);
    expect(getAgent(member.id)!.vcsCredentials).toEqual({});
  });

  it('only what the old address left is looked for at the new one: a sign-in that was in order there is not named', async () => {
    signIns.stop();
    await github({ token: 'typed-by-hand', label: 'hand' });
    onSend = (_id, cmd) => { if (tokenInSignInWrite(cmd) !== undefined) throw new Error('connection lost'); };
    await github({ label: 'hand' }); // leaves a note; its file stays the typed one
    onSend = null;
    await github();
    expect(getAgent(member.id)!.vcsCredentials!.hand.unsettled).toBeDefined();
    const content = fileOf()!;
    onSend = (id, cmd) => {
      if (!cmd.includes('credential-github.') || !cmd.includes('FLEET_GIT_HELPER=')) return;
      files.get(id)!.set('github', content); // held by another program
      files.get(id)!.delete('hand'); // looked at already; the new address does not have it
    };
    const text = String(await updateMember({ member_id: member.id, host: 'other.example' } as any));
    onSend = null;
    expect(text).toMatch(/could not be removed from .*"github"/);
    expect(text).not.toContain('"hand"');
  });

  it('another computer at the new address: no file there is no removal, the answer names the one that stays', async () => {
    await github();
    deadHosts.add(member.host!);
    files.delete(member.id);
    expect(String(await updateMember({ member_id: member.id, host: 'other.example' } as any))).toContain('could not be removed from');
    expect(sent.filter((s) => s.cmd.startsWith('rm -f') && s.cmd.includes('credential-github.'))).toEqual([]);
  });

  it('another change of the member leaves them alone', async () => {
    await github();
    await updateMember({ member_id: member.id, host: member.host, friendly_name: 'renamed-box' } as any);
    expect(fileOf()).toBeDefined();
    expect(signInOf()).toBeDefined();
  });
});

describe('remove_member', () => {
  const hand = (id: string) => provisionVcsAuth({ member_id: id, provider: 'bitbucket', workspace: 'w', email: 'a@b.c', api_token: 'typed', non_interactive: true } as any);

  it('a local member: the sign-ins from cloud secrets go with it, the others stay as before', async () => {
    const local = makeTestLocalAgent({ friendlyName: 'here', os: 'linux', workFolder: dir });
    addAgent(local);
    await github({ member_id: local.id });
    await hand(local.id);
    const text = await removeMember({ member_id: local.id, force: false });
    expect(text).toContain('has been removed');
    expect(text).not.toContain('cloud secret');
    expect(fileOf('github', local.id)).toBeUndefined();
    expect(fileOf('bitbucket', local.id)).toBeDefined();
    expect(getAgent(local.id)).toBeUndefined();
  });

  it('a local member whose file cannot be removed: the answer names the sign-in and the file', async () => {
    const local = makeTestLocalAgent({ friendlyName: 'here', os: 'linux', workFolder: dir });
    addAgent(local);
    await github({ member_id: local.id });
    onSend = (_id, cmd) => { if (cmd.startsWith('rm -f')) throw new Error('held'); };
    const text = await removeMember({ member_id: local.id, force: false });
    expect(text).toContain(`"github" (cloud secret GIT_TOKEN, file .fleet-git-credential-github.${local.id})`);
    expect(text).not.toContain(MARK);
  });

  it.each([true, false])('a sign-in by hand under which a deploy broke off: its file goes only when it holds the cloud value (%s)', async (arrived) => {
    const local = makeTestLocalAgent({ friendlyName: 'here', os: 'linux', workFolder: dir });
    addAgent(local);
    await github({ member_id: local.id, token: 'typed-by-hand' });
    signIns.stop();
    if (arrived) lost.add(local.id); else onSend = (_id, cmd) => { if (tokenInSignInWrite(cmd) !== undefined) throw new Error('connection lost'); };
    await github({ member_id: local.id });
    lost.clear(); onSend = null;
    expect(await removeMember({ member_id: local.id, force: false })).not.toContain('cloud secret');
    if (arrived) expect(fileOf('github', local.id)).toBeUndefined();
    else expect(fileOf('github', local.id)).toContain('typed-by-hand');
  });

  it('a member that is away: the answer names the sign-ins that stay there', async () => {
    await github();
    await signIns.idle();
    away.add(member.id);
    const text = await removeMember({ member_id: member.id, force: false });
    expect(text).toContain('"github" (cloud secret GIT_TOKEN, file');
  });
});

describe('with the running sync and a local fake cloud', () => {
  let cloud: FakeCloud;
  let sync: CloudSecretSyncHandle;
  let creds: { server: string; workspaceId: string; deviceId: string; installId: string; credential: string };
  let refuse: (() => Response) | null;
  let left: boolean;
  let textsSwitch: TextsSwitch;
  const pull = async () => { await sync.pull(); await signIns.idle(); };
  const revoked = () => new Response('{"error":{"code":"revoked"}}', { status: 401 });

  beforeEach(async () => {
    cloud = await startFakeCloud();
    refuse = null; left = false;
    textsSwitch = createTextsSwitch({ log: () => {}, dataDir: fs.mkdtempSync(path.join(dir, 'texts-')) });
    textsSwitch.learn(true);
    creds = { server: cloud.server, workspaceId: FAKE_WS, deviceId: 'dev-1', installId: 'i', credential: FAKE_CREDENTIAL };
    cloud.secrets.set('s1', { ...entry(), value: `v1-${MARK}` } as never);
    signIns.stop();
    store = new CloudSecretStore({ detachFile: path.join(dir, 'd2.json'), uploadStateFile: path.join(dir, 'u2.json'), secretsFile: path.join(dir, 's2.json'), now: () => clock, joined: () => creds, log: (m) => logs.push(m) });
    signIns = createCloudSignIns({ store, join: () => creds, log: (m) => logs.push(m), now: () => clock, ...timerDeps });
    // Only what the sync itself connects counts here.
    setCloudSignInsListener(null);
    sync = startCloudSecretSync({
      fetch: (async (u: string, i?: RequestInit) => refuse?.() ?? globalThis.fetch(u, i)) as typeof fetch,
      openSocket: () => ({ send: () => {}, close: () => {} }), readCredentials: () => (left ? null : creds), hasLeft: () => left,
      store, signIns, log: (m) => logs.push(m), now: () => clock, random: () => 0, setInterval: () => 0, clearInterval: () => {}, channels: [], ...timerDeps,
      sprintTexts: textsSwitch,
    });
    await sync.firstPull;
    await github();
    await signIns.idle();
    expect(fileOf()).toContain(`v1-${MARK}`);
  });
  afterEach(async () => { sync.stop(); await cloud.close(); });

  it('a new value is written on the member', async () => {
    cloud.secrets.set('s1', { ...entry({ valueVersion: 2 }), value: `v2-${MARK}` } as never);
    await pull();
    expect(fileOf()).toContain(`v2-${MARK}`);
  });

  it('withdrawn: removed', async () => {
    cloud.secrets.delete('s1');
    await pull();
    expect(fileOf()).toBeUndefined();
  });

  it('deleted on this computer: removed at once, without a pull', async () => {
    credentialDelete('GIT_TOKEN');
    await signIns.idle();
    expect(fileOf()).toBeUndefined();
  });

  it('withdrawn while it was provisioned: removed without another pull', async () => {
    onSend = (_id, cmd) => { if (cmd.includes('chmod')) store.applyManifest([], []); };
    await github();
    await signIns.idle();
    expect(fileOf()).toBeUndefined();
  });

  it('refused once: it stays; refused again some minutes later: removed', async () => {
    refuse = revoked;
    await pull();
    expect(fileOf()).toBeDefined();
    // A passing refusal deletes no recorded sprint text; a lasting one ends the recording.
    expect(textsSwitch.on()).toBe(true);
    clock += CONFIRM_REFUSAL_MS;
    await pull();
    expect(fileOf()).toBeUndefined();
    expect(textsSwitch.on()).toBe(false);
  });

  it('joined to another workspace: removed before the new one has answered', async () => {
    creds = { ...creds, workspaceId: 'ws-other', credential: 'x' };
    refuse = () => { throw new TypeError('fetch failed'); };
    await pull();
    expect(fileOf()).toBeUndefined();
  });

  it('left the workspace: removed, and sprint texts are recorded no more', async () => {
    expect(textsSwitch.on()).toBe(true);
    left = true;
    await pull();
    expect(fileOf()).toBeUndefined();
    expect(textsSwitch.on()).toBe(false);
  });
});

describe('at the start of the server, when cloud secrets are no longer used', () => {
  const start = async (importSignIns = async () => ({ endCloudSecrets: ((w: 'left' | 'off', l: (m: string) => void) => (signIns = endCloudSecrets(w, l, timerDeps))) as typeof endCloudSecrets })) => {
    const load = vi.fn(importSignIns);
    const h = await startCloudServices((m) => logs.push(m), {
      importDevice: async () => ({ realHeartbeatDeps: () => ({}), startDeviceHeartbeat: () => ({ stop: () => {} }) }),
      importSync: async () => ({ startCloudSecretSyncIfEnabled: () => null }), importSignIns: load, usesCloud: () => false,
    } as unknown as CloudStartupDeps);
    await signIns.idle();
    return { h, load };
  };

  it.each(['left', 'off'] as const)('%s: the file is deleted and the sign-ins from it are removed, no other', async (why) => {
    await github();
    await provisionVcsAuth({ member_id: member.id, provider: 'bitbucket', workspace: 'w', email: 'a@b.c', api_token: 'typed', non_interactive: true } as any);
    await signIns.idle(); signIns.stop();
    fs.writeFileSync(cloudSecretsPath(), 'x');
    joined.ended = why;
    const { load } = await start();
    expect(load).toHaveBeenCalledTimes(1);
    expect(fs.existsSync(cloudSecretsPath())).toBe(false);
    expect([fileOf(), !!fileOf('bitbucket')]).toEqual([undefined, true]);
    expect(Object.keys(getAgent(member.id)!.vcsCredentials!)).toEqual(['bitbucket']);
  });

  it('the file cannot be deleted: said once, and tried again until it is gone', async () => {
    fs.mkdirSync(cloudSecretsPath()); // rmSync refuses a folder
    joined.ended = 'off';
    timers = [];
    await start();
    const said = () => logs.filter((l) => l.includes('could not be deleted')).length;
    expect(said()).toBe(1);
    timers.splice(0).filter((t) => t.ms === RETRY_FIRST_MS).forEach((t) => t.fn());
    expect(said()).toBe(1);
    fs.rmdirSync(cloudSecretsPath());
    fs.writeFileSync(cloudSecretsPath(), 'x');
    timers.splice(0).filter((t) => t.ms === RETRY_FIRST_MS).forEach((t) => t.fn());
    expect(fs.existsSync(cloudSecretsPath())).toBe(false);
  });

  it('what is left over cannot be cleaned up: the server starts all the same, and the log has it', async () => {
    fs.writeFileSync(cloudSecretsPath(), 'x');
    joined.ended = 'off';
    const beats = vi.fn(() => ({ stop: () => {} }));
    await startCloudServices((m) => logs.push(m), {
      importDevice: async () => ({ realHeartbeatDeps: () => ({}), startDeviceHeartbeat: beats }),
      importSync: async () => ({ startCloudSecretSyncIfEnabled: () => null }), importSignIns: async () => { throw new Error('boom'); }, usesCloud: () => true,
    } as unknown as CloudStartupDeps);
    expect(beats).toHaveBeenCalledTimes(1);
    expect(logs.join('\n')).toContain('boom');
  });

  it('nothing of a cloud secret is here, or it is not certain that the use has ended: nothing loads and nothing is written', async () => {
    joined.ended = 'off';
    expect((await start()).load).not.toHaveBeenCalled();
    await github(); await signIns.idle();
    fs.writeFileSync(cloudSecretsPath(), 'x');
    joined.ended = null;
    expect((await start()).load).not.toHaveBeenCalled();
    expect(fs.existsSync(cloudSecretsPath())).toBe(true);
    expect(fileOf()).toBeDefined();
  });
});

describe('the commands, run for real in a temp home', () => {
  const win = process.platform === 'win32';
  const shells = win ? [['PowerShell', new WindowsCommands()], ['Git Bash', new WindowsGitBashCommands()]] as const : [['sh', new LinuxCommands()]] as const;
  it.each(shells)('%s: the check tells whether the helper file is there, and never prints it', (name, cmds) => {
    const run = (cmd: string): string => {
      const env = { ...process.env, HOME: dir, USERPROFILE: dir };
      if (name === 'PowerShell') return execFileSync('powershell', ['-NoProfile', '-NonInteractive', '-Command', cmd], { env, encoding: 'utf-8' });
      const bash = win ? 'C:\\Program Files\\Git\\bin\\bash.exe' : 'sh';
      return execFileSync(bash, ['-c', win ? cmd : cmd], { env, encoding: 'utf-8' });
    };
    expect(run(cmds.gitCredentialHelperCheck('lab', 'mem-1')).trim()).toBe(GIT_HELPER_GONE);
    run(cmds.gitCredentialHelperWrite('github.com', 'u', MARK, 'lab', undefined, 'mem-1'));
    expect(run(cmds.gitCredentialHelperCheck('lab', 'mem-1')).trim()).toBe(GIT_HELPER_THERE);
    run(cmds.gitCredentialHelperRemove('github.com', 'lab', undefined, 'mem-1'));
    expect(run(cmds.gitCredentialHelperCheck('lab', 'mem-1')).trim()).toBe(GIT_HELPER_GONE);
  }, 40_000);
});
