/**
 * A live secret in every {{secret.NAME}} caller (docs/secret-variables.md, "Live
 * secrets" and "Supported Fields"). Every helper is a real node script in a
 * temp dir that counts its runs; the member is a stand-in that records commands.
 * No real identity provider, no real SSH, nothing outside the temp dir.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  backupAndResetRegistry, restoreRegistry, makeConfigAwareExec, makeTestAgent, tokenInSignInWrite,
} from './test-helpers.js';
import { addAgent, getAgent } from '../src/services/registry.js';
import {
  credentialDelete, credentialSet, isLiveSecret, prepareLiveSecret, saveLiveSecret, credentialDataDir,
} from '../src/services/credential-store.js';
import { resetLiveTokenCache } from '../src/services/live-secret-cache.js';
import { provisionVcsAuth } from '../src/tools/provision-vcs-auth.js';
import { registerMember } from '../src/tools/register-member.js';
import { updateMember } from '../src/tools/update-member.js';
import { provisionAuth as provisionLlmAuth } from '../src/tools/provision-auth.js';
import { resolveSSHConfig } from '../src/services/ssh.js';
import { resolveSecret } from '../src/providers/email/index.js';
import { mayRenewAccess } from '../src/services/cloud-order-device.js';
import { decodeLiveAppKey, loadAppPrivateKey, LIVE_KEY_NOT_PEM } from '../src/services/github-app-key.js';
import { setupGitApp } from '../src/tools/setup-git-app.js';
import { getVcsCredentials } from '../src/services/vcs-credential-record.js';
import {
  beginLiveVcsDispatch, renewLiveVcsSignIns, resetLiveVcsRenewal, LIVE_VCS_RETRY_MS,
} from '../src/services/live-vcs-renewal.js';
import type { SSHExecResult } from '../src/types.js';

const mockExecCommand = vi.fn<(cmd: string, timeout?: number) => Promise<SSHExecResult>>();
const mockTestConnection = vi.fn();

vi.mock('../src/services/strategy.js', () => ({
  getStrategy: () => ({
    execCommand: mockExecCommand,
    testConnection: mockTestConnection,
    transferFiles: async (paths: string[]) => ({ success: paths, failed: [] }),
    writeSecretFile: async () => '/home/testuser/.apra-fleet-secret',
    removeSecretFile: async () => undefined,
    close: vi.fn(),
  }),
}));
vi.mock('../src/services/sftp.js', () => ({
  uploadContentToHome: async () => ({ success: [], failed: [] }),
}));

const RUN = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 7)}`;
let tmp: string;
let names: string[];

interface Helper { name: string; runs: () => number; tokenOf: (n: number) => string; setExpiry: (ms: number) => void }

/** A live secret whose helper prints token n on its n-th run, expiring when the expiry file says. */
function liveHelper(label: string, opts: { fail?: boolean; body?: string } = {}): Helper {
  const counter = path.join(tmp, `${label}.runs`);
  const expiry = path.join(tmp, `${label}.exp`);
  const js = path.join(tmp, `${label}.js`);
  const tokenOf = (n: number) => `tok-${label}-${n}-${RUN}`;
  fs.writeFileSync(js, `
    const fs = require('fs');
    const f = ${JSON.stringify(counter)};
    const n = (fs.existsSync(f) ? fs.readFileSync(f, 'utf8').length : 0) + 1;
    fs.appendFileSync(f, 'x');
    ${opts.fail ? 'process.stderr.write("helper failed"); process.exit(3);' : ''}
    const e = fs.existsSync(${JSON.stringify(expiry)}) ? fs.readFileSync(${JSON.stringify(expiry)}, 'utf8') : new Date(Date.now() + 3600000).toISOString();
    process.stdout.write(JSON.stringify({ token: ${opts.body ?? `'tok-${label}-' + n + '-${RUN}'`}, expires_at: e }));
  `);
  const name = `${label}_${RUN}`;
  names.push(name);
  saveLiveSecret(prepareLiveSecret(name, { program: process.execPath, args: [js], env: [] }));
  return {
    name,
    runs: () => (fs.existsSync(counter) ? fs.readFileSync(counter, 'utf8').length : 0),
    tokenOf,
    setExpiry: (ms: number) => fs.writeFileSync(expiry, new Date(ms).toISOString()),
  };
}

const savedHome = process.env.HOME;
const savedData = process.env.APRA_FLEET_DATA_DIR;

beforeEach(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'live-callers-'));
  names = [];
  backupAndResetRegistry();
  vi.clearAllMocks();
  mockTestConnection.mockResolvedValue({ ok: true, latencyMs: 5 });
  mockExecCommand.mockImplementation(makeConfigAwareExec());
  resetLiveTokenCache();
  resetLiveVcsRenewal();
});

afterEach(() => {
  resetLiveVcsRenewal();
  vi.restoreAllMocks();
  vi.useRealTimers();
  for (const n of names) {
    try { credentialDelete(n); } catch { /* already removed */ }
  }
  restoreRegistry();
  if (savedHome === undefined) delete process.env.HOME; else process.env.HOME = savedHome;
  if (savedData === undefined) delete process.env.APRA_FLEET_DATA_DIR; else process.env.APRA_FLEET_DATA_DIR = savedData;
  fs.rmSync(tmp, { recursive: true, force: true });
});

function everyCommand(): string[] {
  return mockExecCommand.mock.calls.map(([c]) => c as string);
}

function signInTokens(): string[] {
  return everyCommand().map(tokenInSignInWrite).filter((t): t is string => t !== undefined);
}

function dataDirText(): string {
  const dir = credentialDataDir();
  const out: string[] = [];
  const walk = (d: string) => {
    for (const e of fs.readdirSync(d, { withFileTypes: true })) {
      const p = path.join(d, e.name);
      if (e.isDirectory()) walk(p); else out.push(fs.readFileSync(p, 'utf-8'));
    }
  };
  if (fs.existsSync(dir)) walk(dir);
  return out.join('\n');
}

async function vcs(member: string, secret: string, extra: Record<string, unknown> = {}) {
  return provisionVcsAuth({ member_id: member, provider: 'github', github_mode: 'pat', token: `{{secret.${secret}}}`, ...extra } as never);
}

describe('provision_vcs_auth with a live token', () => {
  it('mints, deploys that token, and records the name and refreshAt but never the value', async () => {
    const h = liveHelper('vcs');
    const member = makeTestAgent({ friendlyName: `vcs-${RUN}` });
    addAgent(member);
    const r = await vcs(member.id, h.name, { label: 'lbl' });
    expect(r.structuredContent.ok).toBe(true);
    expect(signInTokens()).toEqual([h.tokenOf(1)]);
    expect(h.runs()).toBe(1);
    const rec = getVcsCredentials(getAgent(member.id)!).lbl;
    expect(rec.liveSecret?.name).toBe(h.name);
    expect(rec.liveSecret?.field).toBe('token');
    expect(Date.parse(rec.liveSecret!.refreshAt)).toBeGreaterThan(Date.now());
    expect(rec.expiresAt).toBeDefined();
    const everything = JSON.stringify([r, rec]);
    expect(everything).not.toContain(h.tokenOf(1));
    expect(dataDirText()).not.toContain(h.tokenOf(1));
    expect(JSON.stringify(getAgent(member.id))).not.toContain(h.tokenOf(1));
  });

  it('refuses text around the placeholder and runs no helper', async () => {
    const h = liveHelper('mixed');
    const member = makeTestAgent({ friendlyName: `mixed-${RUN}` });
    addAgent(member);
    const r = await vcs(member.id, h.name, { token: `pre-{{secret.${h.name}}}` });
    expect(r.structuredContent.ok).toBe(false);
    expect(r.structuredContent.reason).toBe('secret_variable_denied');
    expect(r.text).toContain('whole value');
    expect(signInTokens()).toEqual([]);
  });

  it('a failing helper is live_secret_failed with the leak-free text and nothing deployed', async () => {
    const h = liveHelper('bad', { fail: true });
    const member = makeTestAgent({ friendlyName: `bad-${RUN}` });
    addAgent(member);
    const r = await vcs(member.id, h.name);
    expect(r.structuredContent.reason).toBe('live_secret_failed');
    expect(r.text).toContain('E-LIVE-SECRET');
    expect(r.text).not.toContain('helper failed');
    expect(signInTokens()).toEqual([]);
  });

  it('a member the secret is not shared with causes no helper run', async () => {
    const h = liveHelper('scoped');
    // Re-register the helper with a member list that excludes the member.
    const js = path.join(tmp, 'scoped.js');
    const name = `scoped2_${RUN}`; names.push(name);
    saveLiveSecret({ ...prepareLiveSecret(name, { program: process.execPath, args: [js], env: [] }), allowedMembers: ['someone-else'] });
    const member = makeTestAgent({ friendlyName: `scoped-${RUN}` });
    addAgent(member);
    const r = await vcs(member.id, name);
    expect(r.structuredContent.reason).toBe('secret_variable_denied');
    expect(h.runs()).toBe(0);
  });
});

describe('renewal of a live-token sign-in', () => {
  async function provisioned(label: string) {
    const h = liveHelper(label);
    const member = makeTestAgent({ friendlyName: `${label}-${RUN}` });
    addAgent(member);
    const r = await vcs(member.id, h.name, { label: 'lbl' });
    expect(r.structuredContent.ok).toBe(true);
    mockExecCommand.mockClear();
    return { h, member };
  }

  it('at dispatch start rewrites the helper file when refreshAt has passed, after expiry a new token', async () => {
    const { h, member } = await provisioned('due');
    // The fresh record: no write, no mint.
    expect(await renewLiveVcsSignIns(getAgent(member.id)!)).toEqual([]);
    expect(everyCommand()).toEqual([]);
    expect(h.runs()).toBe(1);

    const { updateAgent } = await import('../src/services/registry.js');
    const later = Date.now() + 2 * 3600_000;
    const realNow = Date.now();
    const map = getVcsCredentials(getAgent(member.id)!);
    updateAgent(member.id, { vcsCredentials: { ...map, lbl: { ...map.lbl, liveSecret: { ...map.lbl.liveSecret!, refreshAt: new Date(realNow - 1000).toISOString() } } } });
    h.setExpiry(later + 3600_000);
    const nowSpy = vi.spyOn(Date, 'now').mockReturnValue(later);
    const warnings = await renewLiveVcsSignIns(getAgent(member.id)!);
    nowSpy.mockRestore();
    expect(warnings).toEqual([]);
    expect(h.runs()).toBe(2);
    expect(signInTokens()).toEqual([h.tokenOf(2)]);
    const rec = getVcsCredentials(getAgent(member.id)!).lbl;
    expect(Date.parse(rec.liveSecret!.refreshAt)).toBeGreaterThan(realNow);
    expect(JSON.stringify(getAgent(member.id))).not.toContain(h.tokenOf(2));
  });

  it('a failed renewal warns with the expiry, keeps the record and does not throw', async () => {
    const { h, member } = await provisioned('fail');
    const { updateAgent } = await import('../src/services/registry.js');
    const map = getVcsCredentials(getAgent(member.id)!);
    const due = new Date(Date.now() - 1000).toISOString();
    updateAgent(member.id, { vcsCredentials: { ...map, lbl: { ...map.lbl, liveSecret: { ...map.lbl.liveSecret!, refreshAt: due } } } });
    credentialDelete(h.name);
    const warnings = await renewLiveVcsSignIns(getAgent(member.id)!);
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain('VCS sign-in lbl could not be renewed');
    expect(warnings[0]).toContain('git on the member may fail once the current token expires');
    expect(signInTokens()).toEqual([]);
    expect(getVcsCredentials(getAgent(member.id)!).lbl.liveSecret?.refreshAt).toBe(due);
  });

  it('a timer renews at refreshAt while a dispatch runs, retries after a minute, and stops with the last dispatch', async () => {
    const { h, member } = await provisioned('timer');
    const { updateAgent } = await import('../src/services/registry.js');
    const setRefresh = (ms: number) => {
      const map = getVcsCredentials(getAgent(member.id)!);
      updateAgent(member.id, { vcsCredentials: { ...map, lbl: { ...map.lbl, liveSecret: { ...map.lbl.liveSecret!, refreshAt: new Date(ms).toISOString() } } } });
    };
    // Due in 50 ms: the first renewal fires on the real clock.
    setRefresh(Date.now() + 50);
    resetLiveTokenCache(); // the cached token is gone, so the renewal mints a new one
    const end = beginLiveVcsDispatch(member.id);
    await vi.waitFor(() => expect(signInTokens().length).toBe(1), { timeout: 10_000, interval: 50 });
    expect(h.runs()).toBe(2);
    expect(signInTokens()).toEqual([h.tokenOf(2)]);
    end();
    // Ended: a timer due now never fires.
    mockExecCommand.mockClear();
    setRefresh(Date.now() + 50);
    await new Promise((r) => setTimeout(r, 400));
    expect(signInTokens()).toEqual([]);
    expect(LIVE_VCS_RETRY_MS).toBe(60_000);
  });

  it('revoke and remove drop the record, so nothing renews', async () => {
    const { member } = await provisioned('gone');
    const { updateAgent } = await import('../src/services/registry.js');
    const { stopLiveVcsRenewal } = await import('../src/services/live-vcs-renewal.js');
    const end = beginLiveVcsDispatch(member.id);
    stopLiveVcsRenewal(member.id, 'lbl');
    updateAgent(member.id, { vcsCredentials: {} });
    expect(await renewLiveVcsSignIns(getAgent(member.id)!)).toEqual([]);
    end();
    expect(signInTokens()).toEqual([]);
  });
});

describe('register_member and update_member with a live password', () => {
  const base = (name: string) => ({
    friendly_name: name, member_type: 'remote' as const, host: '192.168.1.110', username: 'akhil',
    work_folder: `/home/testuser/git/${name}`, auth_type: 'password' as const,
  });

  it('stores only the name; every connect mints, and a reconnect after the refresh time mints again', async () => {
    const h = liveHelper('pw');
    const name = `pw-${RUN}`;
    const result = await registerMember({ ...base(name), password: `{{secret.${h.name}}}` } as never);
    expect(String(result)).toContain('Member registered successfully');
    const stored = (await import('../src/services/registry.js')).getAllAgents().find((a) => a.friendlyName === name)!;
    expect(stored.passwordSecret).toBe(h.name);
    expect(stored.encryptedPassword).toBeUndefined();
    const runsAfterRegistration = h.runs();
    expect(runsAfterRegistration).toBeGreaterThanOrEqual(1);
    expect((await resolveSSHConfig(stored)).password).toBe(h.tokenOf(1));
    expect(h.runs()).toBe(runsAfterRegistration); // cached
    const later = Date.now() + 2 * 3600_000;
    h.setExpiry(later + 3600_000);
    const nowSpy = vi.spyOn(Date, 'now').mockReturnValue(later);
    expect((await resolveSSHConfig(stored)).password).toBe(h.tokenOf(runsAfterRegistration + 1));
    nowSpy.mockRestore();
    expect(JSON.stringify(stored)).not.toContain(h.tokenOf(1));
  });

  it('refuses text around the placeholder, and a failing helper, and saves nothing', async () => {
    const good = liveHelper('pwmixed');
    const mixed = `pwm-${RUN}`;
    const text = (r: unknown): string => (typeof r === 'string' ? r : (r as { text: string }).text);
    const a = text(await registerMember({ ...base(mixed), password: `x{{secret.${good.name}}}` } as never));
    expect(a).toContain('whole value');
    const bad = liveHelper('pwbad', { fail: true });
    const failing = `pwf-${RUN}`;
    const b = text(await registerMember({ ...base(failing), password: `{{secret.${bad.name}}}` } as never));
    expect(b).toContain('E-LIVE-SECRET');
    expect(b).not.toContain('helper failed');
    const all = (await import('../src/services/registry.js')).getAllAgents();
    expect(all.find((x) => x.friendlyName === mixed || x.friendlyName === failing)).toBeUndefined();
  });

  it('update_member switches static -> live -> static and clears the other field each time', async () => {
    const h = liveHelper('pwupd');
    const member = makeTestAgent({ friendlyName: `upd-${RUN}`, encryptedPassword: 'fake-encrypted' });
    addAgent(member);
    await updateMember({ member_id: member.id, password: `{{secret.${h.name}}}` } as never);
    let now = getAgent(member.id)!;
    expect(now.passwordSecret).toBe(h.name);
    expect(now.encryptedPassword).toBeUndefined();
    const st = `stat_${RUN}`; names.push(st);
    credentialSet(st, 'static-password-value', true, 'allow');
    await updateMember({ member_id: member.id, password: `{{secret.${st}}}` } as never);
    now = getAgent(member.id)!;
    expect(now.passwordSecret).toBeUndefined();
    expect(now.encryptedPassword).toBeDefined();
  });
});

describe('setup_git_app with a live private key', () => {
  const PEM = '-----BEGIN PRIVATE KEY-----\nabc\n-----END PRIVATE KEY-----';

  it('decodes a base64 PEM and refuses anything else with a fixed text that never quotes the token', () => {
    expect(decodeLiveAppKey('k', Buffer.from(PEM).toString('base64'))).toBe(PEM);
    expect(() => decodeLiveAppKey('k', 'not-a-pem-token-CANARY')).toThrow(LIVE_KEY_NOT_PEM('k'));
    try { decodeLiveAppKey('k', 'not-a-pem-token-CANARY'); } catch (e: any) { expect(e.message).not.toContain('CANARY'); }
  });

  it('the reader mints per use when the config names a secret, and reads the file otherwise', async () => {
    const h = liveHelper('key', { body: `Buffer.from(${JSON.stringify(PEM)}).toString('base64')` });
    expect(await loadAppPrivateKey({ privateKeyPath: '', privateKeySecret: h.name })).toBe(PEM);
    expect(h.runs()).toBe(1);
    expect(await loadAppPrivateKey({ privateKeyPath: '', privateKeySecret: h.name })).toBe(PEM); // cached
    const file = path.join(tmp, 'k.pem');
    fs.writeFileSync(file, PEM + '\n');
    expect(await loadAppPrivateKey({ privateKeyPath: file })).toBe(PEM);
  });

  it('refuses text around the placeholder and a helper that does not return a PEM; writes no key file', async () => {
    const h = liveHelper('badkey', { body: `'Zm9vYmFy'` });
    const mixed = await setupGitApp({ app_id: '1', private_key_path: `x{{secret.${h.name}}}`, installation_id: 2 });
    expect(JSON.stringify(mixed)).toContain('whole value');
    const notPem = await setupGitApp({ app_id: '1', private_key_path: `{{secret.${h.name}}}`, installation_id: 2 });
    const text = typeof notPem === 'string' ? notPem : notPem.text;
    expect(text).toContain(LIVE_KEY_NOT_PEM(h.name));
    expect(text).not.toContain('Zm9vYmFy');
  });
});

describe('a failed helper: the code is in each message exactly once', () => {
  const ssh = (extra: Record<string, unknown>) => makeTestAgent({ friendlyName: `once-${RUN}`, authType: 'password', encryptedPassword: 'fake-encrypted', ...extra } as never);
  const message = async (p: Promise<unknown>) => p.then(() => 'no error', (e: Error) => e.message);
  const cases: [string, (name: string) => Promise<unknown>][] = [
    ['provision_vcs_auth', async (name) => { const m = ssh({}); addAgent(m); return vcs(m.id, name); }],
    ['register_member', (name) => registerMember({ member_type: 'remote', friendly_name: `reg-${RUN}`, host: '192.0.2.9', port: 22, username: 'u', auth_type: 'password', work_folder: '/w/once', llm_provider: 'none', password: `{{secret.${name}}}` } as never)],
    ['update_member', async (name) => { const m = ssh({}); addAgent(m); return updateMember({ member_id: m.id, password: `{{secret.${name}}}` } as never); }],
    ['an SSH connection', (name) => message(resolveSSHConfig(ssh({ encryptedPassword: undefined, passwordSecret: name })))],
    ['send_email', (name) => message(resolveSecret(name, '*'))],
    ['the GitHub App key', (name) => message(loadAppPrivateKey({ privateKeyPath: '', privateKeySecret: name }))],
    ['execute_command', async (name) => {
      const { executeCommand } = await import('../src/tools/execute-command.js');
      const m = ssh({}); addAgent(m);
      const r = await executeCommand({ member_id: m.id, command: `echo {{secret.${name}}}` } as never) as { structuredContent: { code: string; stderr: string } };
      expect(r.structuredContent.code).toBe('E-LIVE-SECRET');
      expect(r.structuredContent.stderr.split('E-LIVE-SECRET')).toHaveLength(2);
      return r;
    }],
    ['the renewal of a git sign-in', async (name) => {
      const m = ssh({ vcsCredentials: { lbl: { provider: 'github', scopeUrl: 'https://github.com', memberScoped: true, liveSecret: { name, field: 'token', refreshAt: new Date(0).toISOString(), inputs: {} } } } });
      addAgent(m);
      return (await renewLiveVcsSignIns(getAgent(m.id)!)).join('\n');
    }],
  ];
  it.each(cases)('%s', async (_who, run) => {
    const h = liveHelper('once', { fail: true });
    const r = await run(h.name);
    const text = typeof r === 'string' ? r : (r as { text: string }).text;
    expect(text).toContain(`E-LIVE-SECRET: live secret '${h.name}' failed: exit code 3`);
    expect(text.split('E-LIVE-SECRET')).toHaveLength(2);
  });

  it.each(cases.slice(0, 3))('%s: a full stop ends the cause, for a failed helper and for a member without access', async (_who, run) => {
    const end = /[^.]\. (Member was NOT (registered|updated)|Nothing was deployed)\./;
    const h = liveHelper('stop', { fail: true });
    expect((await run(h.name) as { text: string }).text).toMatch(end);
    if (_who === 'provision_vcs_auth') return; // its refusal for a member without access has no second sentence
    const name = `stopdenied_${RUN}`; names.push(name);
    saveLiveSecret({ ...prepareLiveSecret(name, { program: process.execPath, args: [path.join(tmp, 'stop.js')], env: [] }), allowedMembers: ['someone-else'] });
    restoreRegistry(); backupAndResetRegistry();
    expect((await run(name) as { text: string }).text).toMatch(/Allowed: someone-else\. Member was NOT/);
  });
});

describe('e-mail credential, mayRenewAccess, and the callers that stay refused', () => {
  it('send_email resolves a live credential by minting per use; deny refuses before any helper run', async () => {
    const h = liveHelper('mail');
    expect(await resolveSecret(h.name, '*')).toBe(h.tokenOf(1));
    const denied = `maildeny_${RUN}`; names.push(denied);
    const counter = path.join(tmp, 'deny.runs');
    const js = path.join(tmp, 'deny.js');
    fs.writeFileSync(js, `require('fs').appendFileSync(${JSON.stringify(counter)},'x');process.stdout.write(JSON.stringify({token:'t',expires_at:new Date(Date.now()+3600000).toISOString()}));`);
    saveLiveSecret({ ...prepareLiveSecret(denied, { program: process.execPath, args: [js], env: [] }), network_policy: 'deny' });
    await expect(resolveSecret(denied, '*')).rejects.toThrow(/network_policy=deny/);
    expect(fs.existsSync(counter)).toBe(false);
  });

  it('mayRenewAccess counts a live stored token shared with the member, with no helper run', () => {
    const h = liveHelper('azpat');
    // The stored token name for azure-devops is fixed: register the live secret under it.
    const fixed = 'azdevops_pat';
    const had = isLiveSecret(fixed);
    if (had) return; // never replace a real secret of the developer's machine
    names.push(fixed);
    const js = path.join(tmp, 'azpat.js');
    saveLiveSecret(prepareLiveSecret(fixed, { program: process.execPath, args: [js], env: [] }));
    const member = makeTestAgent({ friendlyName: `az-${RUN}`, vcsProvider: 'azure-devops' });
    expect(mayRenewAccess(member, null)).toBe(true);
    expect(h.runs()).toBe(0);
  });

  it('provision_llm_auth with a live api_key is refused with the specific reason and changes nothing', async () => {
    const h = liveHelper('llm');
    const member = makeTestAgent({ friendlyName: `llm-${RUN}` });
    addAgent(member);
    const r = await provisionLlmAuth({ member_id: member.id, api_key: `{{secret.${h.name}}}` } as never);
    expect(r.structuredContent.reason).toBe('secret_variable_denied');
    expect(r.text).toContain('stores the key on the member');
    expect(h.runs()).toBe(0);
  });
});

describe('dispatch-start renewal through the tools that dispatch', () => {
  const MARK = `mark-${RUN}`;
  type Setup = { h: Helper; member: ReturnType<typeof makeTestAgent> };

  /** A member with a live-token sign-in on label lbl; `due` puts its refreshAt in the past. */
  async function signedIn(label: string, due: boolean, extra: Partial<ReturnType<typeof makeTestAgent>> = {}): Promise<Setup> {
    const h = liveHelper(label);
    const member = makeTestAgent({ friendlyName: `${label}-${RUN}`, os: 'linux', ...extra } as never);
    addAgent(member);
    const r = await vcs(member.id, h.name, { label: 'lbl' });
    expect(r.structuredContent.ok).toBe(true);
    const { updateAgent } = await import('../src/services/registry.js');
    const map = getVcsCredentials(getAgent(member.id)!);
    const refreshAt = due ? Date.now() - 1000 : Date.now() + 3600_000;
    updateAgent(member.id, { vcsCredentials: { ...map, lbl: { ...map.lbl, liveSecret: { ...map.lbl.liveSecret!, refreshAt: new Date(refreshAt).toISOString() } } } });
    resetLiveTokenCache(); // a due renewal mints a new token
    mockExecCommand.mockClear();
    return { h, member };
  }

  /** Index of the first sign-in write and of the first command matching `isExec`. */
  function order(isExec: (cmd: string) => boolean): { write: number; exec: number } {
    const cmds = everyCommand();
    return { write: cmds.findIndex((c) => tokenInSignInWrite(c) !== undefined), exec: cmds.findIndex(isExec) };
  }

  const runExecuteCommand = async (member: string) => {
    const { executeCommand } = await import('../src/tools/execute-command.js');
    const r = await executeCommand({ member_id: member, command: `echo ${MARK}` } as never);
    return typeof r === 'string' ? r : JSON.stringify(r);
  };

  const runVcsExec = async (member: string) => {
    const { vcsCredentialExec } = await import('../src/tools/vcs-credential-exec.js');
    const { getOsCommands } = await import('../src/os/index.js');
    const read = getOsCommands('linux').gitCredentialHelperRead('lbl', member).command;
    const base = makeConfigAwareExec();
    mockExecCommand.mockImplementation(async (cmd: string) => (cmd === read
      ? { stdout: 'username=x-access-token\npassword=tok-on-member\n', stderr: '', code: 0 }
      : base(cmd)));
    return vcsCredentialExec({ member_id: member, label: 'lbl', command: `echo ${MARK} {{vcs_token}}` } as never);
  };

  const runExecutePrompt = async (member: string) => {
    const { executePrompt } = await import('../src/tools/execute-prompt.js');
    const base = makeConfigAwareExec();
    mockExecCommand.mockImplementation(async (cmd: string) => (/--output-format/.test(cmd)
      ? { stdout: JSON.stringify({ result: 'done', session_id: 'sess-live' }), stderr: '', code: 0 }
      : base(cmd)));
    return executePrompt({ member_id: member, prompt: MARK, resume: false, timeout_s: 5 } as never);
  };

  it('execute_command writes the due sign-in before its command runs; a fresh record writes nothing', async () => {
    const { h, member } = await signedIn('ecdue', true);
    const text = await runExecuteCommand(member.id);
    const o = order((c) => c.includes(MARK));
    expect(o.write).toBeGreaterThanOrEqual(0);
    expect(o.exec).toBeGreaterThan(o.write);
    expect(signInTokens()).toEqual([h.tokenOf(2)]);
    expect(text).not.toContain(h.tokenOf(2));

    const fresh = await signedIn('ecfresh', false);
    await runExecuteCommand(fresh.member.id);
    expect(signInTokens()).toEqual([]);
    expect(fresh.h.runs()).toBe(1);
  });

  it('vcs_credential_exec writes the due sign-in before it reads the helper and runs', async () => {
    const { h, member } = await signedIn('vxdue', true);
    const r = await runVcsExec(member.id);
    expect(r.structuredContent.reason).toBe('ok');
    const o = order((c) => c.includes(MARK));
    expect(o.write).toBeGreaterThanOrEqual(0);
    expect(o.exec).toBeGreaterThan(o.write);
    expect(signInTokens()).toEqual([h.tokenOf(2)]);
    expect(r.structuredContent.warnings).toBeUndefined();
    expect(JSON.stringify(r)).not.toContain(h.tokenOf(2));
  });

  it('execute_prompt writes the due sign-in before the LLM launch', async () => {
    const { h, member } = await signedIn('epdue', true);
    const r = await runExecutePrompt(member.id) as { text: string; structuredContent?: Record<string, unknown> };
    const o = order((c) => /--output-format/.test(c));
    expect(o.write).toBeGreaterThanOrEqual(0);
    expect(o.exec).toBeGreaterThan(o.write);
    expect(signInTokens()).toEqual([h.tokenOf(2)]);
    expect(r.structuredContent?.warnings).toBeUndefined();
    expect(JSON.stringify(r)).not.toContain(h.tokenOf(2));
  });

  it('a failed renewal still runs each command and the result carries the warning line', async () => {
    const warning = 'VCS sign-in lbl could not be renewed';

    const ec = await signedIn('ecfail', true);
    credentialDelete(ec.h.name);
    const ecText = await runExecuteCommand(ec.member.id);
    expect(everyCommand().some((c) => c.includes(MARK))).toBe(true);
    expect(ecText).toContain(warning);

    const vx = await signedIn('vxfail', true);
    credentialDelete(vx.h.name);
    const vxr = await runVcsExec(vx.member.id);
    expect(vxr.structuredContent.reason).toBe('ok');
    expect(vxr.text).toContain(warning);
    expect((vxr.structuredContent.warnings as string[])[0]).toContain(warning);

    const ep = await signedIn('epfail', true);
    credentialDelete(ep.h.name);
    const epr = await runExecutePrompt(ep.member.id) as { text: string; structuredContent?: Record<string, unknown> };
    expect(everyCommand().some((c) => /--output-format/.test(c))).toBe(true);
    expect(epr.text).toContain(warning);
    expect((epr.structuredContent?.warnings as string[])[0]).toContain(warning);

    expect(signInTokens()).toEqual([]);
  });

  // The tool waits for the helper of a due sign-in, which is revoked meanwhile.
  it.each([
    ['execute_command', runExecuteCommand, (c: string) => c.includes(MARK)],
    ['execute_command long_running', async (member: string) => {
      const { executeCommand } = await import('../src/tools/execute-command.js');
      return executeCommand({ member_id: member, command: `echo ${MARK}`, long_running: true, timeout_s: 1 } as never);
    }, (c: string) => c.includes('run.sh')],
    ['vcs_credential_exec', runVcsExec, (c: string) => c.includes(MARK)],
    ['execute_prompt', runExecutePrompt, (c: string) => /--output-format/.test(c)],
  ] as [string, (member: string) => Promise<unknown>, (cmd: string) => boolean][])('%s does not point git at a sign-in revoked while the renewal waited', async (tool, run, isExec) => {
    const { revokeVcsAuth } = await import('../src/tools/revoke-vcs-auth.js');
    const label = `race${tool.replace(/\W/g, '')}`;
    // What the dispatch sends, with its base64 parts (the long_running script, and the command in it) readable.
    const readable = (c: string): string => c + [...c.matchAll(/[A-Za-z0-9+/]{200,}={0,2}/g)].map((m) => readable(Buffer.from(m[0], 'base64').toString('utf-8'))).join('\n');
    const sent = () => everyCommand().filter(isExec).map(readable).join('\n');

    const control = await signedIn(`${label}ok`, true);
    await run(control.member.id);
    expect(sent()).toContain('.fleet-git-credential-lbl');

    const { h, member } = await signedIn(label, true);
    const js = path.join(tmp, `${label}.js`);
    const hold = path.join(tmp, `${label}.hold`);
    const started = path.join(tmp, `${label}.started`);
    fs.writeFileSync(hold, '');
    fs.writeFileSync(js, `
      const fs = require('fs');
      fs.writeFileSync(${JSON.stringify(started)}, '');
      const t = setInterval(() => {
        if (fs.existsSync(${JSON.stringify(hold)})) return;
        clearInterval(t);
        process.stdout.write(JSON.stringify({ token: ${JSON.stringify(h.tokenOf(2))}, expires_at: new Date(Date.now() + 3600000).toISOString() }));
      }, 20);
    `);
    const running = run(member.id);
    await vi.waitFor(() => expect(fs.existsSync(started)).toBe(true), { timeout: 10_000, interval: 20 });
    expect(await revokeVcsAuth({ member_id: member.id, provider: 'github', label: 'lbl' } as never)).toContain('[OK]');
    mockExecCommand.mockClear();
    fs.rmSync(hold);
    await running;
    expect(sent()).not.toBe('');
    expect(sent()).not.toContain('.fleet-git-credential-lbl');
  }, 30_000);
});

describe('a long_running task keeps the renewal timer armed while it runs', () => {
  async function launch(member: string, alive: () => string) {
    const { executeCommand } = await import('../src/tools/execute-command.js');
    const base = makeConfigAwareExec();
    mockExecCommand.mockImplementation(async (cmd: string) => {
      if (cmd.includes('run.sh') && cmd.includes('nohup')) return { stdout: 'TASK_PID:1\nFLEET_TASK_READY\n', stderr: '', code: 0 };
      if (cmd.includes('task.pid') && cmd.includes('kill -0')) return { stdout: `${alive()}\n`, stderr: '', code: 0 };
      return base(cmd);
    });
    const r = await executeCommand({ member_id: member, command: 'sleep 600', long_running: true } as never);
    const text = typeof r === 'string' ? r : JSON.stringify(r);
    const id = /task_id=(task-[a-z0-9]+)/.exec(text)?.[1];
    expect(id, text).toBeDefined();
    return id!;
  }

  async function signedIn(label: string) {
    const h = liveHelper(label);
    const member = makeTestAgent({ friendlyName: `${label}-${RUN}`, os: 'linux' } as never);
    addAgent(member);
    expect((await vcs(member.id, h.name, { label: 'lbl' })).structuredContent.ok).toBe(true);
    const { updateAgent } = await import('../src/services/registry.js');
    const setRefresh = (ms: number) => {
      const map = getVcsCredentials(getAgent(member.id)!);
      updateAgent(member.id, { vcsCredentials: { ...map, lbl: { ...map.lbl, liveSecret: { ...map.lbl.liveSecret!, refreshAt: new Date(ms).toISOString() } } } });
    };
    resetLiveTokenCache();
    return { h, member, setRefresh };
  }

  it('renews from the timer while the task runs and stops once monitor_task sees it finish', async () => {
    const { liveVcsTasksOf } = await import('../src/services/live-vcs-renewal.js');
    const { monitorTask } = await import('../src/tools/monitor-task.js');
    const { h, member, setRefresh } = await signedIn('lrtimer');
    // Fresh at launch (no dispatch-start write), due 300 ms later while the task runs.
    setRefresh(Date.now() + 300);
    mockExecCommand.mockClear();
    const taskId = await launch(member.id, () => 'alive');
    expect(signInTokens()).toEqual([]);
    expect(liveVcsTasksOf(member.id)).toEqual([taskId]);
    await vi.waitFor(() => expect(signInTokens().length).toBe(1), { timeout: 10_000, interval: 50 });
    expect(signInTokens()).toEqual([h.tokenOf(2)]);

    // monitor_task reads a finished task: the timer stops.
    const base = makeConfigAwareExec();
    mockExecCommand.mockImplementation(async (cmd: string) => {
      if (cmd.includes('status.json')) return { stdout: JSON.stringify({ status: 'completed', exitCode: 0 }), stderr: '', code: 0 };
      if (cmd.includes('kill -0')) return { stdout: 'dead\n', stderr: '', code: 0 };
      return base(cmd);
    });
    await monitorTask({ member_id: member.id, task_id: taskId } as never);
    expect(liveVcsTasksOf(member.id)).toEqual([]);
    mockExecCommand.mockClear();
    resetLiveTokenCache();
    setRefresh(Date.now() + 50);
    await new Promise((r) => setTimeout(r, 400));
    expect(signInTokens()).toEqual([]);
  });

  it('a timer that finds the task wrapper gone ends the task and writes nothing', async () => {
    const { liveVcsTasksOf } = await import('../src/services/live-vcs-renewal.js');
    const { member, setRefresh } = await signedIn('lrgone');
    setRefresh(Date.now() + 300);
    let state = 'alive';
    mockExecCommand.mockClear();
    const taskId = await launch(member.id, () => state);
    expect(liveVcsTasksOf(member.id)).toEqual([taskId]);
    state = 'dead';
    await vi.waitFor(() => expect(liveVcsTasksOf(member.id)).toEqual([]), { timeout: 10_000, interval: 50 });
    expect(everyCommand().some((c) => c.includes('kill -0'))).toBe(true);
    expect(signInTokens()).toEqual([]);
  });

  it('a member with no live-secret sign-in registers no task', async () => {
    const { liveVcsTasksOf } = await import('../src/services/live-vcs-renewal.js');
    const member = makeTestAgent({ friendlyName: `lrnone-${RUN}`, os: 'linux' } as never);
    addAgent(member);
    await launch(member.id, () => 'alive');
    expect(liveVcsTasksOf(member.id)).toEqual([]);
  });
});

describe('apra-fleet auth with a live secret', () => {
  it('refuses with the specific text, exits 1, runs no helper and writes nothing', async () => {
    const { runAuth } = await import('../src/cli/auth.js');
    const h = liveHelper('cliauth');
    process.env.HOME = tmp;
    const before = fs.readdirSync(tmp).sort();
    const exitSpy = vi.spyOn(process, 'exit').mockImplementation(() => { throw new Error('exit'); });
    const errors: string[] = [];
    vi.spyOn(console, 'error').mockImplementation((...a: unknown[]) => { errors.push(a.map(String).join(' ')); });
    for (const args of [['--api-key', '--llm', 'claude', `secret.${h.name}`], ['--oauth', '--llm', 'claude', '--secret', h.name]]) {
      await expect(runAuth(args)).rejects.toThrow('exit');
    }
    expect(exitSpy).toHaveBeenCalledWith(1);
    expect(errors.filter((e) => e.includes('is a live secret: apra-fleet auth writes the token'))).toHaveLength(2);
    expect(errors.join('\n')).not.toContain(h.name);
    expect(h.runs()).toBe(0);
    expect(fs.readdirSync(tmp).sort()).toEqual(before);
  });
});

describe('guard: every {{secret.NAME}} consumer is accounted for', () => {
  // The matching lines each file is allowed to have. A new consumer fails here: decide
  // how it takes a live secret, then list it.
  const GREP = /credentialResolve\(|resolveCommandSecret\(|lookupLiveSecret\(|findSecretTokens\(|hasSecretToken\(/;
  const ALLOWED: Record<string, number> = {
    'src/cli/auth.ts': 1, // refused with its own text before credentialResolve
    'src/providers/email/index.ts': 3, // resolve per use
    'src/services/cloud-order-device.ts': 2, // existence check, no mint
    'src/services/credential-store.ts': 6, // definitions and the live secret's own parsing
    'src/services/github-app-key.ts': 1, // the key reader mints per use
    'src/services/knowledge/http-provider.ts': 1,
    'src/services/knowledge/kb-config.ts': 1,
    'src/services/live-secret-cache.ts': 3, // the live-aware resolver
    'src/services/live-vcs-renewal.ts': 2, // renewal mints; why the last mint failed
    'src/services/provision-auth-kinds.ts': 2,
    'src/services/secret-token.ts': 2, // the placeholder grammar
    'src/services/ssh.ts': 1, // resolve per connect
    'src/tools/check-status.ts': 1, // metadata only
    'src/tools/credential-store-list.ts': 1, // metadata only
    'src/tools/credential-store-update.ts': 1, // refuses a live name
    'src/tools/execute-command.ts': 4,
    'src/tools/execute-prompt.ts': 1, // refuses any placeholder in a prompt
    'src/tools/kb-setup.ts': 3, // policy check
    'src/tools/provision-auth.ts': 2, // refused with its own text
    'src/tools/provision-vcs-auth.ts': 2,
    'src/tools/register-member.ts': 3,
    'src/tools/setup-git-app.ts': 2,
    'src/tools/update-member.ts': 3,
  };

  it('the grep finds exactly the allow-listed consumers', () => {
    const root = path.resolve(__dirname, '..');
    const found: Record<string, number> = {};
    const walk = (dir: string) => {
      for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
        const p = path.join(dir, e.name);
        if (e.isDirectory()) walk(p);
        else if (e.name.endsWith('.ts')) {
          const n = fs.readFileSync(p, 'utf-8').split('\n').filter((l) => GREP.test(l)).length;
          if (n > 0) found[path.relative(root, p).split(path.sep).join('/')] = n;
        }
      }
    };
    walk(path.join(root, 'src'));
    expect(found).toEqual(ALLOWED);
  });
});
