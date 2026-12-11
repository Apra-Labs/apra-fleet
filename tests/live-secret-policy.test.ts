/**
 * execute_command with a live secret: network policy is decided before a mint, so
 * a refused secret never runs its script, and every token sent is redacted. The
 * script is real and the store is real; the member shell is a mock, so the network
 * commands here never run.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const { mockExecCommand } = vi.hoisted(() => ({
  mockExecCommand: vi.fn(),
}));

vi.mock('../src/services/strategy.js', () => ({
  getStrategy: () => ({ execCommand: mockExecCommand, testConnection: vi.fn().mockResolvedValue({ ok: true }) }),
}));

// Calls through by default; a test can force two different tokens on two resolves.
vi.mock('../src/services/live-secret-cache.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/services/live-secret-cache.js')>();
  return { ...actual, resolveCommandSecret: vi.fn(actual.resolveCommandSecret) };
});

import { credentialDelete, credentialSet, credentialUpdate, lookupLiveSecret, prepareLiveSecret, saveLiveSecret, strictestLivePolicy } from '../src/services/credential-store.js';
import { resetLiveTokenCache, resolveCommandSecret } from '../src/services/live-secret-cache.js';
import { executeCommand } from '../src/tools/execute-command.js';
import { addAgent } from '../src/services/registry.js';
import { backupAndResetRegistry, makeTestLocalAgent, restoreRegistry, resultText } from './test-helpers.js';

const RUN = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 7)}`;

let tmp: string;
let names: string[];
let member: ReturnType<typeof makeTestLocalAgent>;

function liveSecret(label: string, policy: 'allow' | 'deny', members?: string): { name: string; runs: () => number } {
  const name = `${label}_${RUN}`;
  names.push(name);
  const counter = path.join(tmp, `${label}.runs`);
  const js = path.join(tmp, `${label}.js`);
  fs.writeFileSync(js, `require('fs').appendFileSync(${JSON.stringify(counter)}, 'x');
    process.stdout.write(JSON.stringify({ token: 'plain-token-value', expires_at: new Date(Date.now() + 3600000).toISOString() }));`);
  saveLiveSecret(prepareLiveSecret(name, { program: process.execPath, args: [js], env: [] }));
  credentialUpdate(name, { network_policy: policy, ...(members ? { members } : {}) });
  return { name, runs: () => (fs.existsSync(counter) ? fs.readFileSync(counter, 'utf8').length : 0) };
}

async function run(command: string, restart_command?: string): Promise<string> {
  return resultText(await executeCommand({
    member_id: member.id, command, restart_command, timeout_s: 30, long_running: false, max_retries: 0,
  } as never));
}

beforeEach(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'live-policy-'));
  names = [];
  backupAndResetRegistry();
  member = makeTestLocalAgent({ friendlyName: `live-policy-${RUN}`, workFolder: tmp });
  addAgent(member);
  resetLiveTokenCache();
  mockExecCommand.mockReset();
  mockExecCommand.mockResolvedValue({ stdout: 'ran', stderr: '', code: 0 });
});

afterEach(() => {
  for (const n of names) {
    try { credentialDelete(n); } catch { /* already removed */ }
  }
  restoreRegistry();
  fs.rmSync(tmp, { recursive: true, force: true });
});

describe('network policy comes before the mint', () => {
  it('deny: a network command is blocked and the script never runs', async () => {
    const s = liveSecret('deny', 'deny');
    const out = await run(`curl https://example.test -H {{secret.${s.name}}}`);
    expect(out).toContain('network_policy=deny');
    expect(s.runs()).toBe(0);
    expect(mockExecCommand).not.toHaveBeenCalled();
  });

  it('deny on a secret used only in restart_command also stops the mint', async () => {
    const s = liveSecret('denyrestart', 'deny');
    const out = await run('curl https://example.test', `echo {{secret.${s.name}}}`);
    expect(out).toContain('network_policy=deny');
    expect(s.runs()).toBe(0);
  });

  it('deny: a git network subcommand alone (no network word) is blocked before the mint', async () => {
    const s = liveSecret('denygitpush', 'deny');
    const out = await run(`git push https://x:{{secret.${s.name}}}@example.test/r.git main`);
    expect(out).toContain('network_policy=deny');
    expect(s.runs()).toBe(0);
    expect(mockExecCommand).not.toHaveBeenCalled();
  });

  it('deny: a network word only in restart_command is blocked before the mint', async () => {
    const s = liveSecret('denyrestartonly', 'deny');
    const out = await run(`echo {{secret.${s.name}}}`, `curl https://example.test -H {{secret.${s.name}}}`);
    expect(out).toContain('network_policy=deny');
    expect(s.runs()).toBe(0);
    expect(mockExecCommand).not.toHaveBeenCalled();
  });

  it('a secret name holding a network word is not a network tool: no refusal', async () => {
    const denied = liveSecret('kb-http-token', 'deny');
    await run(`myapp --token {{secret.${denied.name}}}`);
    expect(denied.runs()).toBe(1);
    expect(mockExecCommand).toHaveBeenCalledTimes(1);
  });

  it('a real network tool beside such a name is still blocked', async () => {
    const s = liveSecret('kb-http-other', 'deny');
    const out = await run(`curl https://example.test -H {{secret.${s.name}}}`);
    expect(out).toContain('network_policy=deny');
    expect(s.runs()).toBe(0);
  });

  it('deny does not apply to a command with no network tool, which still mints', async () => {
    const s = liveSecret('denylocal', 'deny');
    await run(`echo {{secret.${s.name}}}`);
    expect(s.runs()).toBe(1);
    expect(mockExecCommand).toHaveBeenCalledTimes(1);
  });

  it('allow: it mints once and the network command runs', async () => {
    const s = liveSecret('allowed', 'allow');
    await run(`curl https://example.test -H {{secret.${s.name}}}`, `curl https://example.test -H {{secret.${s.name}}}`);
    expect(s.runs()).toBe(1);
    expect(mockExecCommand).toHaveBeenCalledTimes(1);
  });

  it('a member it is not shared with is refused without a mint', async () => {
    const s = liveSecret('notyours', 'deny', 'someone-else');
    const out = await run(`curl https://example.test -H {{secret.${s.name}}}`);
    expect(out).toContain('not accessible to member');
    expect(s.runs()).toBe(0);
  });

  it('a static secret with deny is blocked after it resolves', async () => {
    const name = `static_${RUN}`;
    names.push(name);
    credentialSet(name, 'static-value', true, 'deny');
    const out = await run(`curl https://example.test -H {{secret.${name}}}`);
    expect(out).toContain('network_policy=deny');
    expect(mockExecCommand).not.toHaveBeenCalled();
  });
});

describe('a live secret is no looser than the secrets it binds', () => {
  function bound(label: string, policy: 'allow' | 'deny', members?: string[]): string {
    const name = `${label}_${RUN}`;
    credentialSet(name, 'bound-value', true, policy, members ?? '*');
    return name;
  }
  function liveBinding(label: string, boundName: string): { name: string; runs: () => number } {
    const name = `${label}_${RUN}`;
    const counter = path.join(tmp, `${label}.runs`);
    const js = path.join(tmp, `${label}.js`);
    fs.writeFileSync(js, `require('fs').appendFileSync(${JSON.stringify(counter)}, 'x');
      process.stdout.write(JSON.stringify({ token: 'plain-token-value', expires_at: new Date(Date.now() + 3600000).toISOString() }));`);
    saveLiveSecret(prepareLiveSecret(name, { program: process.execPath, args: [js], env: [{ env: 'BOUND', value: `{{secret.${boundName}}}` }] }));
    // Deleted before the secret it binds (a bound secret cannot be deleted while in use).
    names.unshift(name);
    return { name, runs: () => (fs.existsSync(counter) ? fs.readFileSync(counter, 'utf8').length : 0) };
  }

  it('registration stores deny when a bound secret is deny, and the live secret is refused before a mint', async () => {
    const b = bound('bdeny', 'deny');
    names.push(b);
    const s = liveBinding('lbdeny', b);
    expect(lookupLiveSecret(s.name)?.network_policy).toBe('deny');
    const out = await run(`curl https://example.test -H {{secret.${s.name}}}`);
    expect(out).toContain('network_policy=deny');
    expect(s.runs()).toBe(0);
  });

  it('loosening the live secret afterwards does not loosen it past its bound secret', async () => {
    const b = bound('bdeny2', 'deny');
    names.push(b);
    const s = liveBinding('lbdeny2', b);
    credentialUpdate(s.name, { network_policy: 'allow' });
    expect(lookupLiveSecret(s.name)?.network_policy).toBe('deny');
    const out = await run(`curl https://example.test -H {{secret.${s.name}}}`);
    expect(out).toContain('network_policy=deny');
    expect(s.runs()).toBe(0);
  });

  it('a bound secret made stricter after registration restricts the live secret at once', async () => {
    const b = bound('ballow', 'allow');
    names.push(b);
    const s = liveBinding('lballow', b);
    expect(lookupLiveSecret(s.name)).toMatchObject({ network_policy: 'allow', allowedMembers: '*' });
    credentialUpdate(b, { members: 'someone-else' });
    expect(lookupLiveSecret(s.name)?.allowedMembers).toEqual(['someone-else']);
    const out = await run(`curl https://example.test -H {{secret.${s.name}}}`);
    expect(out).toContain('not accessible to member');
    expect(s.runs()).toBe(0);
  });

  async function refused(command: string) {
    const raw = await executeCommand({ member_id: member.id, command, timeout_s: 30, long_running: false, max_retries: 0 } as never);
    return raw as unknown as { isError: boolean; text: string; structuredContent: Record<string, unknown> };
  }

  it('own-policy deny: the refusal keeps its text and names no bound secret', async () => {
    const s = liveSecret('owndeny', 'deny');
    const r = await refused(`curl https://example.test -H {{secret.${s.name}}}`);
    expect(r.text).toBe(`[FAIL] E-SECRET-POLICY-DENY: Blocked: credential "${s.name}" has network_policy=deny and the command or restart_command contains a network tool.`);
    expect(r.structuredContent).toMatchObject({ isError: true, reason: 'secret_refused', code: 'E-SECRET-POLICY-DENY', exitCode: -1, stdout: '' });
  });

  it('bound-secret deny: the refusal names the bound secret as the one to change', async () => {
    const b = bound('bcause', 'deny');
    names.push(b);
    const s = liveBinding('lbcause', b);
    credentialUpdate(s.name, { network_policy: 'allow' });
    const r = await refused(`curl https://example.test -H {{secret.${s.name}}}`);
    expect(r.text).toBe(`[FAIL] E-SECRET-POLICY-DENY: Blocked: credential "${s.name}" has network_policy=deny because its bound secret "${b}" is deny; change ${b}, not ${s.name}. The command or restart_command contains a network tool.`);
    expect(r.structuredContent).toMatchObject({ isError: true, reason: 'secret_refused', code: 'E-SECRET-POLICY-DENY', exitCode: -1, stdout: '' });
    expect(s.runs()).toBe(0);
  });

  it('bound-secret deny with its own policy deny too: both are named', async () => {
    const b = bound('bboth', 'deny');
    names.push(b);
    const s = liveBinding('lbboth', b);
    const r = await refused(`curl https://example.test -H {{secret.${s.name}}}`);
    expect(r.text).toContain(`because its bound secret "${b}" is deny, and so is its own policy; change ${b} and ${s.name}.`);
  });

  it('bound-secret member exclusion: the refusal names the bound secret as the one to change', async () => {
    const b = bound('bmember', 'allow', ['someone-else']);
    names.push(b);
    const s = liveBinding('lbmember', b);
    // Registration stored the bound secret's members as its own: both are named.
    const both = await refused(`echo {{secret.${s.name}}}`);
    expect(both.text).toContain(`because its bound secret '${b}' is not shared with it, and neither is '${s.name}' itself; change ${b} and ${s.name}.`);
    credentialUpdate(s.name, { members: '*' });
    const r = await refused(`curl https://example.test -H {{secret.${s.name}}}`);
    expect(r.text).toBe(`[FAIL] E-SECRET-MEMBER-NOT-ALLOWED: Credential '${s.name}' is not accessible to member '${member.friendlyName}' because its bound secret '${b}' is not shared with it; change ${b}, not ${s.name}. Allowed: someone-else`);
    expect(r.structuredContent).toMatchObject({ isError: true, reason: 'secret_refused', code: 'E-SECRET-MEMBER-NOT-ALLOWED', exitCode: -1, stdout: '' });
    expect(s.runs()).toBe(0);
  });

  it('own members exclusion: the refusal keeps its text', async () => {
    const s = liveSecret('ownmember', 'allow', 'someone-else');
    const r = await refused(`echo {{secret.${s.name}}}`);
    expect(r.text).toBe(`[FAIL] E-SECRET-MEMBER-NOT-ALLOWED: Credential '${s.name}' is not accessible to member '${member.friendlyName}'. Allowed: someone-else`);
  });

  it('several bound secrets: every one responsible is named, as one list', async () => {
    const a = bound('bmulti_a', 'deny', ['someone-else']);
    const c = bound('bmulti_c', 'deny', ['someone-else']);
    const ok = bound('bmulti_ok', 'allow');
    names.push(a, c, ok);
    const name = `lbmulti_${RUN}`;
    const js = path.join(tmp, 'lbmulti.js');
    fs.writeFileSync(js, `process.stdout.write(JSON.stringify({ token: 'plain-token-value', expires_at: new Date(Date.now() + 3600000).toISOString() }));`);
    saveLiveSecret(prepareLiveSecret(name, { program: process.execPath, args: [js], env: [
      { env: 'A', value: `{{secret.${a}}}` }, { env: 'OK', value: `{{secret.${ok}}}` }, { env: 'C', value: `{{secret.${c}}}` },
    ] }));
    names.unshift(name);
    // Registration stored the bound policy as its own: the live secret is named too.
    const member1 = await refused(`echo {{secret.${name}}}`);
    expect(member1.text).toContain(`because its bound secrets '${a}', '${c}' are not shared with it, and neither is '${name}' itself; change ${a}, ${c} and ${name}.`);
    credentialUpdate(name, { members: '*' });
    const member2 = await refused(`echo {{secret.${name}}}`);
    expect(member2.text).toContain(`because its bound secrets '${a}', '${c}' are not shared with it; change ${a} and ${c}, not ${name}.`);
    credentialUpdate(a, { members: '*' });
    credentialUpdate(c, { members: '*' });
    const deny1 = await refused(`curl https://example.test -H {{secret.${name}}}`);
    expect(deny1.text).toContain(`because its bound secrets "${a}", "${c}" are deny, and so is its own policy; change ${a}, ${c} and ${name}.`);
    credentialUpdate(name, { network_policy: 'allow' });
    const deny2 = await refused(`curl https://example.test -H {{secret.${name}}}`);
    expect(deny2.text).toContain(`because its bound secrets "${a}", "${c}" are deny; change ${a} and ${c}, not ${name}.`);
    expect(deny2.structuredContent).toMatchObject({ code: 'E-SECRET-POLICY-DENY', reason: 'secret_refused' });
  });

  it('members are the intersection of the live secret and every bound secret', () => {
    const file = { version: '2.0', credentials: {
      A: { name: 'A', network_policy: 'allow', created_at: '', encryptedValue: '', allowedMembers: ['m1', 'm2'] },
      B: { name: 'B', network_policy: 'allow', created_at: '', encryptedValue: '', allowedMembers: '*' },
    } } as never;
    const own = { network_policy: 'allow' as const, allowedMembers: ['m2', 'm3'] };
    expect(strictestLivePolicy(own, [{ env: 'A', secret: 'A' }, { env: 'B', secret: 'B' }], file)).toEqual({ network_policy: 'allow', allowedMembers: ['m2'] });
    expect(strictestLivePolicy({ network_policy: 'allow', allowedMembers: '*' }, [{ env: 'A', secret: 'A' }], file).allowedMembers).toEqual(['m1', 'm2']);
    expect(strictestLivePolicy(own, [{ env: 'X', secret: 'MISSING' }], file)).toEqual(own);
  });
});

describe('redaction with a token that changed between command and restart_command', () => {
  it('both tokens are redacted when a refresh falls between the two resolves', async () => {
    const name = `refreshed_${RUN}`;
    const meta = { name, scope: 'persistent' as const, kind: 'live' as const, network_policy: 'allow' as const, created_at: 'x', allowedMembers: '*' as const };
    vi.mocked(resolveCommandSecret)
      .mockResolvedValueOnce({ plaintext: 'tok-before-refresh', meta })
      .mockResolvedValueOnce({ plaintext: 'tok-after-refresh', meta });
    mockExecCommand.mockResolvedValue({ stdout: 'tok-before-refresh tok-after-refresh', stderr: 'tok-after-refresh', code: 0 });

    const out = await run(`echo {{secret.${name}}}`, `echo {{secret.${name}}}`);

    expect(out).not.toContain('tok-before-refresh');
    expect(out).not.toContain('tok-after-refresh');
    expect(out).toContain('[REDACTED]');
  });
});
