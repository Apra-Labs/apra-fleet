/**
 * {{secret.NAME}} resolution with cloud device sync (cloud-secret-store.ts
 * overlay in credential-store.ts): newer wins, local policy kept, redaction of
 * cloud values in execute_command output, long_running task state and
 * monitor_task logTail, cloud delete, local detach. And the off path: with no
 * active cloud store, resolution and delete are what they were.
 *
 * Fake values only; the data dir is the per-run test sandbox.
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import type { SSHExecResult } from '../src/types.js';
import { makeTestAgent, backupAndResetRegistry, restoreRegistry, resultText } from './test-helpers.js';
import { addAgent, getAllAgents } from '../src/services/registry.js';
import { decryptPassword } from '../src/utils/crypto.js';

const { mockExecCommand } = vi.hoisted(() => ({
  mockExecCommand: vi.fn<(cmd: string, timeout?: number) => Promise<SSHExecResult>>(),
}));
vi.mock('../src/services/strategy.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/services/strategy.js')>();
  return {
    ...actual,
    getStrategy: () => ({ execCommand: mockExecCommand, testConnection: vi.fn().mockResolvedValue({ ok: true }), transferFiles: vi.fn(), close: vi.fn() }),
  };
});
vi.mock('../src/services/cloud/lifecycle.js', () => ({
  ensureCloudReady: vi.fn((member: unknown) => Promise.resolve(member)),
}));

import { executeCommand } from '../src/tools/execute-command.js';
import { credentialStoreList } from '../src/tools/credential-store-list.js';
import { monitorTask } from '../src/tools/monitor-task.js';
import {
  credentialDelete,
  credentialResolve,
  credentialSet,
  getTaskCredentials,
  getTaskSecretChanges,
  lookupServerSecret,
  stricterNetworkPolicy,
  intersectMembers,
} from '../src/services/credential-store.js';
import { resolveCommandSecret } from '../src/services/live-secret-cache.js';
import {
  CLOUD_DETACHED_FILE,
  CloudSecretStore,
  cloudDetachedPath,
  setActiveCloudSecretStore,
  type CloudSecretEntry,
} from '../src/services/cloud-secret-store.js';
import { blockSecretsWithoutCloudStore, resetCloudSecretsBlock } from '../src/services/cloud-secret-gate.js';
import { getActiveLogFile } from '../src/utils/log-helpers.js';

const MARK = crypto.randomBytes(16).toString('hex');
const CLOUD_VALUE = `cloud-it's "fake"-${MARK}`;
const LOCAL_VALUE = 'local-fake-value';

let seq = 0;
let name: string;
let store: CloudSecretStore;
const detachFile = () => cloudDetachedPath();

function entry(over: Partial<CloudSecretEntry> = {}): CloudSecretEntry {
  return { id: `sid-${name}`, name, kind: 'static', valueVersion: 1, expiresAt: null, updatedAt: Date.now(), networkPolicy: 'confirm', deviceLinked: true, members: [], ...over };
}

/** Makes `e` the cloud manifest and holds `value` for it. */
function cloudHas(e: CloudSecretEntry, value = CLOUD_VALUE): void {
  store.applyManifest([e]);
  store.setValue(e.id, e.valueVersion, value);
}

beforeEach(() => {
  backupAndResetRegistry();
  mockExecCommand.mockReset();
  name = `cloudov${Date.now().toString(36)}${seq++}`;
  fs.rmSync(detachFile(), { force: true });
  store = new CloudSecretStore();
});

afterEach(() => {
  setActiveCloudSecretStore(null);
  try { credentialDelete(name); } catch { /* not there */ }
  fs.rmSync(detachFile(), { force: true });
  restoreRegistry();
});

describe('off path: no active cloud store (not joined, or cloud.deviceSync off)', () => {
  it('resolution is the local store alone, even with a populated store that is not active', () => {
    cloudHas(entry({ updatedAt: Date.now() + 60_000 }));
    expect(credentialResolve(name)).toBeNull();
    expect(lookupServerSecret(name)).toEqual({ status: 'missing' });
    credentialSet(name, LOCAL_VALUE, true, 'deny', ['m1']);
    const r = credentialResolve(name) as { plaintext: string; meta: Record<string, unknown> };
    expect(r.plaintext).toBe(LOCAL_VALUE);
    expect(r.meta.scope).toBe('persistent');
    expect(r.meta.source).toBeUndefined();
    expect(credentialResolve(name, 'm2')).toEqual({ denied: `Credential '${name}' is not accessible to member 'm2'. Allowed: m1` });
  });

  it('an active but empty store answers exactly as no store does', async () => {
    credentialSet(name, LOCAL_VALUE, false, 'allow', '*', 3600);
    const before = [credentialResolve(name), credentialResolve(name, 'x'), credentialResolve('nope-' + name), lookupServerSecret(name), await resolveCommandSecret(name, 'x')];
    setActiveCloudSecretStore(store);
    const after = [credentialResolve(name), credentialResolve(name, 'x'), credentialResolve('nope-' + name), lookupServerSecret(name), await resolveCommandSecret(name, 'x')];
    expect(after).toEqual(before);
  });

  it('a local delete writes no detach file and answers as before', () => {
    credentialSet(name, LOCAL_VALUE, true, 'allow');
    expect(credentialDelete(name)).toBe(true);
    expect(credentialDelete(name)).toBe(false);
    expect(fs.existsSync(detachFile())).toBe(false);
  });
});

describe('cloud and local: the newer wins', () => {
  beforeEach(() => setActiveCloudSecretStore(store));
  /** {{secret.NAME}} for execute_command. */
  const cmd = (n: string, member = 'any-member') => resolveCommandSecret(n, member);
  const plain = async (n: string) => ((await cmd(n)) as { plaintext: string }).plaintext;

  it('a cloud-only secret resolves for commands: scope session (memory), confirm (runs as allow), all members of a device-linked secret', async () => {
    cloudHas(entry());
    const r = (await cmd(name)) as { plaintext: string; meta: Record<string, unknown> };
    expect(r.plaintext).toBe(CLOUD_VALUE);
    expect(r.meta).toMatchObject({ scope: 'session', network_policy: 'allow', migratedFrom: 'confirm', allowedMembers: '*', source: 'cloud' });
    expect(lookupServerSecret(name)).toMatchObject({ status: 'ok', value: CLOUD_VALUE });
  });

  it('a cloud entry without policy or scope fields fails closed: deny, and no member may use it', async () => {
    cloudHas(entry({ networkPolicy: undefined, deviceLinked: undefined, members: undefined }));
    expect(await resolveCommandSecret(name, 'm1')).toEqual({ denied: expect.stringContaining('Allowed: none') });
    cloudHas(entry({ networkPolicy: undefined }));
    expect(await resolveCommandSecret(name, 'm1')).toMatchObject({ meta: { network_policy: 'deny' } });
  });

  it('local newer than the cloud: local wins; cloud newer: cloud wins; a tie keeps local', async () => {
    credentialSet(name, LOCAL_VALUE, true, 'allow');
    const localAt = new Date((credentialResolve(name) as { meta: { created_at: string } }).meta.created_at).getTime();
    cloudHas(entry({ updatedAt: localAt - 1000 }));
    expect(await plain(name)).toBe(LOCAL_VALUE);
    cloudHas(entry({ updatedAt: localAt }));
    expect(await plain(name)).toBe(LOCAL_VALUE);
    cloudHas(entry({ updatedAt: localAt + 1000, valueVersion: 2 }));
    expect(await plain(name)).toBe(CLOUD_VALUE);
  });

  it('member registration, provisioning and e-mail use a winning cloud secret like a local one, never the older local one', () => {
    cloudHas(entry());
    expect(credentialResolve(name, 'm1')).toMatchObject({ plaintext: CLOUD_VALUE, meta: { source: 'cloud', cloud: { id: `sid-${name}`, name, valueVersion: 1 } } });
    credentialSet(name, LOCAL_VALUE, true, 'allow');
    cloudHas(entry({ updatedAt: Date.now() + 60_000, valueVersion: 2 }));
    expect(credentialResolve(name)).toMatchObject({ plaintext: CLOUD_VALUE });
    // Local newer: the local path, as before.
    cloudHas(entry({ updatedAt: 1, valueVersion: 3 }));
    expect(credentialResolve(name)).toMatchObject({ plaintext: LOCAL_VALUE });
  });

  it('a newer cloud value keeps the local record policy: deny and member restriction stay', async () => {
    credentialSet(name, LOCAL_VALUE, true, 'deny', ['m1']);
    cloudHas(entry({ updatedAt: Date.now() + 60_000 }));
    expect(await cmd(name, 'm2')).toHaveProperty('denied');
    const r = (await cmd(name, 'm1')) as { meta: { network_policy: string } };
    expect(r.meta.network_policy).toBe('deny');
    const member = makeTestAgent({ os: 'linux', friendlyName: 'm1' } as any);
    addAgent(member);
    const res = await executeCommand({ member_id: member.id, command: `curl -H "x: {{secret.${name}}}" https://example.test`, timeout_s: 5 } as any);
    expect(resultText(res)).toContain('E-SECRET-POLICY-DENY');
    expect(mockExecCommand).not.toHaveBeenCalled();
  });

  it('an expired cloud secret is refused as expired; two of one name are refused as ambiguous', async () => {
    cloudHas(entry({ expiresAt: Date.now() - 1 }));
    expect(await cmd(name)).toEqual({ expired: `Credential '${name}' (cloud) has expired. Give it a new value or expiry in the cloud console.` });
    store.applyManifest([entry({ id: 'a' }), entry({ id: 'b' })]);
    expect(((await cmd(name)) as { denied: string }).denied).toContain('ambiguous');
  });

  it('a cloud secret with no value here yet does not shadow the local one', async () => {
    credentialSet(name, LOCAL_VALUE, true, 'allow');
    store.applyManifest([entry({ updatedAt: Date.now() + 60_000 })]);
    expect(await plain(name)).toBe(LOCAL_VALUE);
  });
});

describe('a cloud value as the SSH password of a member', () => {
  beforeEach(() => setActiveCloudSecretStore(store));

  it('register_member takes it; no answer, log or file holds it in plain text', async () => {
    const startedAt = Date.now() - 1000;
    cloudHas(entry());
    mockExecCommand.mockResolvedValue({ stdout: '', stderr: '', code: 0 });
    const { registerMember } = await import('../src/tools/register-member.js');
    const res = JSON.stringify(await registerMember({
      friendly_name: `cm-${name}`, member_type: 'remote', host: '127.0.0.1', port: 22, username: 'u', llm_provider: 'none',
      auth_type: 'password', password: `{{secret.${name}}}`, work_folder: '/tmp/x',
    } as any));
    expect(res).not.toContain(MARK);
    const agent = getAllAgents().find((a) => a.friendlyName === `cm-${name}`)!;
    expect(decryptPassword(agent.encryptedPassword!)).toBe(CLOUD_VALUE);
    expect(filesHolding(MARK, startedAt)).toEqual([]);
    // The copy is not renewed; the log can name it.
    store.applyManifest([entry({ valueVersion: 2 })]);
    expect(store.takeCopyChanges()).toEqual([{ note: { id: `sid-${name}`, name, valueVersion: 1, use: 'ssh-password', memberId: agent.id }, member: `cm-${name}`, gone: false }]);
    expect(store.takeCopyChanges()).toEqual([]);
  });
});

function filesHolding(mark: string, since: number): string[] {
  const roots = [process.env.APRA_FLEET_DATA_DIR!];
  const log = getActiveLogFile();
  if (log) roots.push(path.dirname(log));
  const hits: string[] = [];
  const walk = (dir: string, depth: number) => {
    if (depth > 6 || !fs.existsSync(dir)) return;
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      const p = path.join(dir, e.name);
      if (e.isDirectory()) { if (e.name !== 'node_modules') walk(p, depth + 1); continue; }
      if (!e.isFile()) continue;
      const st = fs.statSync(p);
      if (st.size > 5_000_000 || st.mtimeMs < since) continue;
      if (fs.readFileSync(p, 'utf-8').includes(mark)) hits.push(p);
    }
  };
  for (const r of roots) walk(r, 0);
  return hits;
}

describe('redaction of cloud values', () => {
  beforeEach(() => setActiveCloudSecretStore(store));

  it('execute_command substitutes the cloud value and redacts it from output and error text', async () => {
    cloudHas(entry());
    const member = makeTestAgent({ os: 'linux' });
    addAgent(member);
    mockExecCommand.mockResolvedValueOnce({ stdout: `echoed ${CLOUD_VALUE}`, stderr: `err ${CLOUD_VALUE}`, code: 0 });
    const out = JSON.stringify(await executeCommand({ member_id: member.id, command: `echo {{secret.${name}}}`, timeout_s: 5 } as any));
    expect(out).not.toContain(MARK);
    expect(out).toContain('[REDACTED]');
    expect(mockExecCommand.mock.calls[0][0]).toContain(MARK); // it did reach the member
    mockExecCommand.mockRejectedValueOnce(new Error(`transport failed near ${CLOUD_VALUE}`));
    const err = JSON.stringify(await executeCommand({ member_id: member.id, command: `echo {{secret.${name}}}`, timeout_s: 5 } as any));
    expect(err).not.toContain(MARK);
  });

  it('long_running registers the cloud value for redaction; logTail is redacted; no false rotation', async () => {
    cloudHas(entry());
    const member = makeTestAgent({ os: 'linux' });
    addAgent(member);
    mockExecCommand.mockResolvedValueOnce({ stdout: 'TASK_PID:1\nFLEET_TASK_READY\n', stderr: '', code: 0 });
    const launched = resultText(await executeCommand({ member_id: member.id, command: `echo {{secret.${name}}}`, long_running: true, timeout_s: 5 } as any));
    expect(launched).not.toContain(MARK);
    const taskId = launched.match(/task-[a-z0-9]+/)![0];
    expect(getTaskCredentials(taskId).map((c) => c.plaintext)).toEqual([CLOUD_VALUE]);
    expect(getTaskSecretChanges(taskId)).toEqual([]);
    mockExecCommand.mockImplementation(async (cmd: string) => {
      if (cmd.includes('task.log')) return { stdout: `line ${CLOUD_VALUE}`, stderr: '', code: 0 };
      if (cmd.includes('status.json')) return { stdout: '{"status":"running"}', stderr: '', code: 0 };
      return { stdout: 'alive', stderr: '', code: 0 };
    });
    const mon = await monitorTask({ member_id: member.id, task_id: taskId } as any);
    expect(mon).not.toContain(MARK);
    expect(mon).toContain('[REDACTED]');
    // A cloud delete now reads as deleted for the task.
    store.applyManifest([]);
    expect(getTaskSecretChanges(taskId)).toEqual([{ name, change: 'deleted' }]);
  });
});

describe('removal', () => {
  beforeEach(() => setActiveCloudSecretStore(store));

  it('a cloud delete (the id leaves the manifest) removes the value here', () => {
    cloudHas(entry());
    store.applyManifest([]);
    expect(credentialResolve(name)).toBeNull();
    expect(store.heldValueCount()).toBe(0);
  });

  it('a local delete detaches the cloud secret here; it stays detached across manifests and a restart; the file holds no value', () => {
    cloudHas(entry());
    expect(credentialDelete(name)).toBe(true);
    expect(credentialResolve(name)).toBeNull();
    // The cloud copy is still in the manifest; it stays detached.
    store.applyManifest([entry()]);
    expect(store.missingValues()).toEqual([]);
    expect(credentialResolve(name)).toBeNull();
    const restarted = new CloudSecretStore();
    setActiveCloudSecretStore(restarted);
    restarted.applyManifest([entry()]);
    expect(restarted.missingValues()).toEqual([]);
    expect(credentialResolve(name)).toBeNull();
    const file = fs.readFileSync(detachFile(), 'utf-8');
    expect(file).toContain(`sid-${name}`);
    expect(file).not.toContain(MARK);
    // Once the cloud drops the id, the detach record goes with it.
    restarted.applyManifest([]);
    expect(fs.readFileSync(detachFile(), 'utf-8')).not.toContain(`sid-${name}`);
  });

  it('a local delete of a name held locally and in the cloud removes both here', () => {
    credentialSet(name, LOCAL_VALUE, true, 'allow');
    cloudHas(entry());
    expect(credentialDelete(name)).toBe(true);
    expect(credentialResolve(name)).toBeNull();
  });

  it('a name-only detach (written by the CLI) binds to the cloud id at the next manifest', () => {
    fs.writeFileSync(detachFile(), JSON.stringify({ version: 1, detached: [{ name, at: Date.now() }] }));
    cloudHas(entry());
    expect(store.lookup(name).status).toBe('none');
    expect(credentialResolve(name)).toBeNull();
    expect(JSON.parse(fs.readFileSync(detachFile(), 'utf-8')).detached).toEqual([expect.objectContaining({ id: `sid-${name}`, name })]);
  });
});

describe('no cloud value on disk or in logs', () => {
  it('after resolve, execute_command, long_running and delete, no file under the data dir holds the value', async () => {
    const startedAt = Date.now() - 1000;
    setActiveCloudSecretStore(store);
    cloudHas(entry());
    const member = makeTestAgent({ os: 'linux' });
    addAgent(member);
    mockExecCommand.mockResolvedValue({ stdout: `out ${CLOUD_VALUE}`, stderr: '', code: 0 });
    await executeCommand({ member_id: member.id, command: `echo {{secret.${name}}}`, timeout_s: 5 } as any);
    mockExecCommand.mockResolvedValue({ stdout: 'TASK_PID:1\nFLEET_TASK_READY\n', stderr: '', code: 0 });
    await executeCommand({ member_id: member.id, command: `echo {{secret.${name}}}`, long_running: true, timeout_s: 5 } as any);
    credentialDelete(name);

    const dataDir = process.env.APRA_FLEET_DATA_DIR!;
    expect(filesHolding(MARK, startedAt)).toEqual([]);
    expect(fs.existsSync(path.join(dataDir, CLOUD_DETACHED_FILE))).toBe(true);
  });
});

describe('a newer cloud value: stricter policy of local and cloud, intersection of members', () => {
  const POLICIES = ['allow', 'confirm', 'deny'] as const;

  it('stricterNetworkPolicy: deny > confirm > allow for every combination; confirm runs as allow with the confirm marker', () => {
    const rank = { allow: 0, confirm: 1, deny: 2 } as const;
    const asDevice = (p: 'allow' | 'confirm' | 'deny') => (p === 'deny' ? { network_policy: 'deny' } : p === 'confirm' ? { network_policy: 'allow', migratedFrom: 'confirm' } : { network_policy: 'allow' });
    const locals: ({ network_policy: 'allow' | 'deny'; migratedFrom?: 'confirm' } | null)[] = [null, { network_policy: 'allow' }, { network_policy: 'allow', migratedFrom: 'confirm' }, { network_policy: 'deny' }];
    const localRank = (l: (typeof locals)[number]) => (l === null ? 'allow' : l.network_policy === 'deny' ? 'deny' : l.migratedFrom ? 'confirm' : 'allow');
    for (const l of locals) {
      for (const c of [undefined, ...POLICIES]) {
        const lr = localRank(l);
        const want = c === undefined || rank[lr] >= rank[c] ? lr : c;
        expect(stricterNetworkPolicy(l, c), `${JSON.stringify(l)} + ${c}`).toEqual(asDevice(want));
      }
    }
    expect(stricterNetworkPolicy({ network_policy: 'allow' }, 'bogus')).toEqual({ network_policy: 'allow' });
  });

  it('intersectMembers: * is everything; lists intersect', () => {
    expect(intersectMembers('*', '*')).toBe('*');
    expect(intersectMembers('*', ['a'])).toEqual(['a']);
    expect(intersectMembers(['a', 'b'], '*')).toEqual(['a', 'b']);
    expect(intersectMembers(['a', 'b'], ['b', 'c'])).toEqual(['b']);
    expect(intersectMembers(['a'], ['c'])).toEqual([]);
  });

  it('local allow + uploaded cloud deny -> deny; local deny + cloud allow -> deny (never loosened)', async () => {
    credentialSet(name, LOCAL_VALUE, true, 'allow');
    const e = entry({ updatedAt: Date.now() + 60_000 });
    cloudHas(e);
    store.rememberUploaded(e.id, { name, networkPolicy: 'deny', members: '*' });
    setActiveCloudSecretStore(store);
    expect(((await resolveCommandSecret(name, 'x')) as { meta: { network_policy: string } }).meta.network_policy).toBe('deny');
    credentialSet(name, LOCAL_VALUE, true, 'deny');
    const e2 = entry({ id: 'other', updatedAt: Date.now() + 60_000 });
    cloudHas(e2);
    store.rememberUploaded(e2.id, { name, networkPolicy: 'allow', members: '*' });
    expect(((await resolveCommandSecret(name, 'x')) as { meta: { network_policy: string } }).meta.network_policy).toBe('deny');
  });

  it('a manifest networkPolicy, when the cloud sends one, counts as the cloud side (confirm -> allow + marker)', async () => {
    const e = { ...entry({ updatedAt: Date.now() + 60_000 }), networkPolicy: 'confirm' };
    cloudHas(e);
    setActiveCloudSecretStore(store);
    expect((await resolveCommandSecret(name, 'x')) as unknown).toMatchObject({ meta: { network_policy: 'allow', migratedFrom: 'confirm' } });
  });

  it('members: local [a,b] and uploaded [b,c] -> only b; an empty intersection refuses everyone', async () => {
    credentialSet(name, LOCAL_VALUE, true, 'allow', ['a', 'b']);
    const e = entry({ updatedAt: Date.now() + 60_000 });
    cloudHas(e);
    store.rememberUploaded(e.id, { name, networkPolicy: 'allow', members: ['b', 'c'] });
    setActiveCloudSecretStore(store);
    expect(await resolveCommandSecret(name, 'b')).toMatchObject({ plaintext: CLOUD_VALUE, meta: { allowedMembers: ['b'] } });
    expect(await resolveCommandSecret(name, 'a')).toEqual({ denied: `Credential '${name}' is not accessible to member 'a'. Allowed: b` });
    expect(await resolveCommandSecret(name, 'c')).toEqual({ denied: `Credential '${name}' is not accessible to member 'c'. Allowed: b` });
    store.rememberUploaded(e.id, { name, networkPolicy: 'allow', members: ['z'] });
    expect(await resolveCommandSecret(name, 'b')).toEqual({ denied: `Credential '${name}' is not accessible to member 'b'. Allowed: none` });
  });

  it('local older and cloud with no policy on record: the local policy and members stay (unchanged rule)', async () => {
    credentialSet(name, LOCAL_VALUE, true, 'deny', ['m1']);
    cloudHas(entry({ updatedAt: Date.now() + 60_000 }));
    setActiveCloudSecretStore(store);
    expect(await resolveCommandSecret(name, 'm1')).toMatchObject({ meta: { network_policy: 'deny', allowedMembers: ['m1'] } });
  });
});

describe('credential_store_list', () => {
  const list = async (): Promise<any[]> => { const text = await credentialStoreList(); expect(text).not.toContain(MARK); return JSON.parse(text).filter((e: any) => e.name === name); };
  const later = () => Date.now() + 60_000;

  it('no cloud store, or one without a secret: the text is the same byte for byte, also for a local secret', async () => {
    credentialSet(name, LOCAL_VALUE, true, 'allow', ['a', 'b']);
    const before = await credentialStoreList();
    expect((await list())[0]).toEqual({ name, scope: 'persistent', network_policy: 'allow', created_at: expect.any(String), members: 'a, b', expiry: 'none' });
    cloudHas(entry());
    expect(await credentialStoreList()).toBe(before);
    setActiveCloudSecretStore(new CloudSecretStore());
    expect(await credentialStoreList()).toBe(before);
  });

  it('a cloud secret: name, policy, members, expiry and that it is of the cloud', async () => {
    const e = entry({ networkPolicy: 'deny', expiresAt: Date.now() + 90 * 60_000, updatedAt: 1_700_000_000_000 });
    cloudHas(e);
    store.rememberUploaded(e.id, { name, networkPolicy: 'allow', members: ['b'] });
    setActiveCloudSecretStore(store);
    expect(await list()).toEqual([{ name, scope: 'cloud', network_policy: 'deny', created_at: new Date(e.updatedAt).toISOString(), members: 'b', expiry: expect.stringMatching(/^1h (29|30)m remaining$/) }]);
  });

  it.each([['cloud', 60_000, CLOUD_VALUE], ['local', -60_000, LOCAL_VALUE]])('a local secret of the same name: both are listed, and %s wins, as in a command', async (wins, ms, value) => {
    credentialSet(name, LOCAL_VALUE, true, 'deny', ['a']);
    cloudHas(entry({ networkPolicy: 'allow', updatedAt: Date.now() + ms }));
    setActiveCloudSecretStore(store);
    const got = await list();
    expect(got.map((e) => [e.scope, e.wins])).toEqual([['persistent', wins], ['cloud', wins]]);
    expect(await resolveCommandSecret(name, 'a')).toMatchObject({ plaintext: value });
    // What is enforced: a cloud value that wins keeps the limits of the local record.
    expect([got[1].network_policy, got[1].members]).toEqual(wins === 'cloud' ? ['deny', 'a'] : ['allow', '*']);
  });

  it('the sync could not start: every secret is refused, and the list says so', async () => {
    credentialSet(name, LOCAL_VALUE, true, 'allow');
    try {
      blockSecretsWithoutCloudStore(() => true);
      expect((await list())[0].unavailable).toContain('could not start');
    } finally { resetCloudSecretsBlock(); }
    expect((await list())[0]).not.toHaveProperty('unavailable');
  });

  it('one without a value here, two of one name, a detached one', async () => {
    store.applyManifest([entry({ updatedAt: later() })]);
    setActiveCloudSecretStore(store);
    expect(await list()).toEqual([expect.objectContaining({ scope: 'cloud', unavailable: expect.stringContaining('its value has not been fetched yet') })]);
    store.applyManifest([entry(), entry({ id: 'second' })]);
    store.setValue('second', 1, CLOUD_VALUE);
    expect((await list()).map((e) => e.unavailable)).toEqual([expect.stringContaining('two cloud secrets'), expect.stringContaining('two cloud secrets')]);
    cloudHas(entry());
    credentialDelete(name);
    expect(await list()).toEqual([]);
  });
});
