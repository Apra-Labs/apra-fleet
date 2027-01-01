/**
 * Renewal of a git sign-in made from a live secret when something goes wrong:
 * the helper fails or returns the old token, the token expires on an idle
 * member, the member prints the token, or the sign-in is revoked meanwhile.
 * The helpers are real node scripts that print what the test wrote to a file;
 * the member is a stand-in that records commands.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { backupAndResetRegistry, restoreRegistry, makeConfigAwareExec, makeTestAgent, tokenInSignInWrite, resultText, REGISTRY_PATH } from './test-helpers.js';
import { addAgent, getAgent, updateAgent } from '../src/services/registry.js';
import { credentialDelete, prepareLiveSecret, saveLiveSecret } from '../src/services/credential-store.js';
import { resetLiveTokenCache } from '../src/services/live-secret-cache.js';
import { getVcsCredentials } from '../src/services/vcs-credential-record.js';
import { scheduleCredentialCleanup, cancelCredentialCleanup } from '../src/services/credential-cleanup.js';
import { provisionVcsAuth } from '../src/tools/provision-vcs-auth.js';
import { revokeVcsAuth } from '../src/tools/revoke-vcs-auth.js';
import { vcsCredentialExec } from '../src/tools/vcs-credential-exec.js';
import { getOsCommands } from '../src/os/index.js';
import { removeMember } from '../src/tools/remove-member.js';
import { memberDetail } from '../src/tools/member-detail.js';
import { monitorTask } from '../src/tools/monitor-task.js';
import { beginLiveVcsDispatch, liveVcsTasksOf, renewLiveVcsSignIns, resetLiveVcsRenewal } from '../src/services/live-vcs-renewal.js';
import type { Agent, SSHExecResult } from '../src/types.js';

const mockExecCommand = vi.fn<(cmd: string, timeout?: number) => Promise<SSHExecResult>>();
const { warned } = vi.hoisted(() => ({ warned: [] as string[] }));

vi.mock('../src/services/strategy.js', () => ({
  getStrategy: () => ({
    execCommand: mockExecCommand,
    testConnection: async () => ({ ok: true, latencyMs: 1 }),
    transferFiles: async (paths: string[]) => ({ success: paths, failed: [] }),
    writeSecretFile: async () => '/home/testuser/.apra-fleet-secret',
    removeSecretFile: async () => undefined,
    close: vi.fn(),
  }),
}));
vi.mock('../src/utils/log-helpers.js', async (original) => ({
  ...await original<typeof import('../src/utils/log-helpers.js')>(),
  logWarn: (tag: string, text: string) => { if (tag === 'live_vcs_renewal' || /could not be renewed/.test(text)) warned.push(text); },
}));

const RUN = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 7)}`;
const HOUR = 3600_000;
let tmp: string;
let names: string[];

interface Helper { name: string; runs: () => number; prints: (token: string, expiresInMs: number) => string; fails: () => void; waits: (on: boolean) => void }

function helper(label: string): Helper {
  const at = (ext: string) => path.join(tmp, `${label}.${ext}`);
  fs.writeFileSync(at('js'), `
    const fs = require('fs');
    fs.appendFileSync(${JSON.stringify(at('runs'))}, 'x');
    (async () => {
      while (fs.existsSync(${JSON.stringify(at('wait'))})) await new Promise((r) => setTimeout(r, 20));
      const out = fs.readFileSync(${JSON.stringify(at('out'))}, 'utf8');
      if (out === 'FAIL') process.exit(3);
      process.stdout.write(out);
    })();
  `);
  const name = `${label}_${RUN}`;
  names.push(name);
  saveLiveSecret(prepareLiveSecret(name, { program: process.execPath, args: [at('js')], env: [] }));
  return {
    name,
    runs: () => (fs.existsSync(at('runs')) ? fs.readFileSync(at('runs'), 'utf8').length : 0),
    prints: (token, expiresInMs) => {
      const expires = new Date(Date.now() + expiresInMs).toISOString();
      fs.writeFileSync(at('out'), JSON.stringify({ token, expires_at: expires }));
      return expires;
    },
    fails: () => fs.writeFileSync(at('out'), 'FAIL'),
    waits: (on) => { if (on) fs.writeFileSync(at('wait'), ''); else fs.rmSync(at('wait'), { force: true }); },
  };
}

// No common part: a piece of one that is masked must not hide that the other is not.
const OLD = randomUUID();
const NEW = randomUUID();

const rec = (id: string) => getVcsCredentials(getAgent(id)!).lbl;
const writes = () => mockExecCommand.mock.calls.map(([c]) => tokenInSignInWrite(c)).filter((t): t is string => t !== undefined);

async function signIn(label: string, expiresInMs = HOUR, extra: Partial<Agent> = {}) {
  const h = helper(label);
  const expires = h.prints(OLD, expiresInMs);
  const member = makeTestAgent({ friendlyName: `${label}-${RUN}`, os: 'linux', ...extra } as never);
  addAgent(member);
  const r = await provisionVcsAuth({ member_id: member.id, provider: 'github', github_mode: 'pat', token: `{{secret.${h.name}}}`, label: 'lbl' } as never);
  expect(r.structuredContent.ok, resultText(r as never)).toBe(true);
  mockExecCommand.mockClear();
  return { h, member, expires };
}

/** Make the sign-in due, as it is once its refresh time passed. */
function makeDue(id: string, resetCache = true): string {
  const refreshAt = new Date(Date.now() - 1000).toISOString();
  const map = getVcsCredentials(getAgent(id)!);
  updateAgent(id, { vcsCredentials: { ...map, lbl: { ...map.lbl, liveSecret: { ...map.lbl.liveSecret!, refreshAt } } } });
  if (resetCache) resetLiveTokenCache();
  return refreshAt;
}

beforeEach(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'live-renew-'));
  names = [];
  warned.length = 0;
  backupAndResetRegistry();
  mockExecCommand.mockReset();
  mockExecCommand.mockImplementation(makeConfigAwareExec());
  resetLiveTokenCache();
  resetLiveVcsRenewal();
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  resetLiveVcsRenewal();
  for (const n of names) { try { credentialDelete(n); } catch { /* removed */ } }
  restoreRegistry();
  fs.rmSync(tmp, { recursive: true, force: true });
});

describe('a mint that gives no new token is not a renewal', () => {
  it('the helper fails while the old token is still good: one warning per try, no write, still due', async () => {
    const { h, member } = await signIn('failing');
    h.fails();
    // 57 minutes later the cached token is due and not expired: the cache serves it.
    const later = Date.now() + 57 * 60_000;
    vi.spyOn(Date, 'now').mockReturnValue(later);
    const before = rec(member.id);
    expect(Date.parse(before.liveSecret!.refreshAt)).toBeLessThan(later);
    for (let i = 0; i < 2; i++) {
      const warnings = await renewLiveVcsSignIns(getAgent(member.id)!);
      expect(warnings).toHaveLength(1);
      expect(warnings[0]).toContain('VCS sign-in lbl could not be renewed: E-LIVE-SECRET: no new token');
      expect(warnings[0]).toContain('exit code 3');
    }
    expect(h.runs()).toBe(2); // once at provision, once now; the second try is inside the backoff
    expect(writes()).toEqual([]);
    expect(rec(member.id)).toEqual(before);
  });

  it('the helper returns the same token with the same expiry: a warning and no write, also after a restart', async () => {
    const { member } = await signIn('same');
    makeDue(member.id);
    resetLiveVcsRenewal(); // a restarted server remembers no token
    const warnings = await renewLiveVcsSignIns(getAgent(member.id)!);
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain('returned the same token again');
    expect(warnings[0]).not.toContain(OLD);
    expect(writes()).toEqual([]);
  });

  it('the same token with a later expiry is good: the record moves on, nothing is written, no warning', async () => {
    const { h, member } = await signIn('longer');
    makeDue(member.id);
    const expires = h.prints(OLD, 5 * HOUR);
    expect(await renewLiveVcsSignIns(getAgent(member.id)!)).toEqual([]);
    expect(writes()).toEqual([]);
    expect(rec(member.id).expiresAt).toBe(expires);
    expect(Date.parse(rec(member.id).liveSecret!.refreshAt)).toBeGreaterThan(Date.now() + HOUR);
  });

  it('a timer waits a minute after a failed try at dispatch start, then tries once a minute', async () => {
    const { h, member } = await signIn('pace');
    makeDue(member.id);
    credentialDelete(h.name); // fails at once, without a helper run
    vi.useFakeTimers();
    expect(await renewLiveVcsSignIns(getAgent(member.id)!)).toHaveLength(1);
    warned.length = 0;
    const end = beginLiveVcsDispatch(member.id);
    await vi.advanceTimersByTimeAsync(55_000);
    expect(warned).toEqual([]);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(warned).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(warned).toHaveLength(2);
    end();
    await vi.advanceTimersByTimeAsync(300_000);
    expect(warned).toHaveLength(2);
  });
});

describe('the moment a token is due', () => {
  // The second lifetime puts the refresh moment at a fraction of a millisecond.
  it.each([HOUR, HOUR + 7])('at refreshAt itself a dispatch gets the new token, one millisecond before it nothing happens (lifetime %i ms)', async (lifetime) => {
    const clock = vi.spyOn(Date, 'now').mockReturnValue(Date.now());
    const { h, member } = await signIn('exact', lifetime);
    const refreshAt = Date.parse(rec(member.id).liveSecret!.refreshAt);
    h.prints(NEW, 2 * HOUR);
    clock.mockReturnValue(refreshAt - 1);
    expect(await renewLiveVcsSignIns(getAgent(member.id)!)).toEqual([]);
    expect(writes()).toEqual([]);
    clock.mockReturnValue(refreshAt);
    expect(await renewLiveVcsSignIns(getAgent(member.id)!)).toEqual([]);
    expect(writes()).toEqual([NEW]);
    expect(h.runs()).toBe(2);
  });

  it('a timer that fires at refreshAt itself writes the new token, without a failed try', async () => {
    const pause = setTimeout;
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    const { h, member } = await signIn('tick', HOUR + 7);
    h.prints(NEW, 2 * HOUR);
    const end = beginLiveVcsDispatch(member.id);
    vi.advanceTimersByTime(Date.parse(rec(member.id).liveSecret!.refreshAt) - Date.now());
    // The clock stands still at refreshAt while the helper really runs.
    for (let i = 0; i < 400 && writes().length === 0 && warned.length === 0; i++) await new Promise((r) => pause(r, 25));
    expect(warned).toEqual([]);
    expect(writes()).toEqual([NEW]);
    end();
  }, 15_000);

  it('a registry that cannot be read when a timer fires: one warning a minute, no unhandled rejection, and it renews once it can', async () => {
    const { h, member } = await signIn('unreadable');
    makeDue(member.id);
    credentialDelete(h.name); // the renewal that gets through fails at once, and says so
    const unhandled: unknown[] = [];
    const note = (err: unknown) => { unhandled.push(err); };
    process.on('unhandledRejection', note);
    const good = fs.readFileSync(REGISTRY_PATH, 'utf-8');
    const pause = setTimeout;
    const settle = () => new Promise((r) => pause(r, 20));
    try {
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
      const end = beginLiveVcsDispatch(member.id);
      fs.writeFileSync(REGISTRY_PATH, '{ "private-part');
      await vi.advanceTimersByTimeAsync(1_000);
      await settle();
      expect(unhandled).toEqual([]);
      expect(warned).toEqual(['VCS sign-in lbl could not be renewed: unexpected error (SyntaxError); trying again in one minute while a dispatch runs.']);
      await vi.advanceTimersByTimeAsync(58_000);
      expect(warned).toHaveLength(1);
      await vi.advanceTimersByTimeAsync(2_000);
      expect(warned).toHaveLength(2);
      fs.writeFileSync(REGISTRY_PATH, good);
      await vi.advanceTimersByTimeAsync(60_000);
      expect(warned).toHaveLength(3);
      expect(warned[2]).toContain('no longer exists');
      fs.writeFileSync(REGISTRY_PATH, '{ "private-part');
      end();
      await vi.advanceTimersByTimeAsync(300_000);
      await settle();
      expect(warned).toHaveLength(3);
      expect(unhandled).toEqual([]);
    } finally {
      fs.writeFileSync(REGISTRY_PATH, good);
      process.off('unhandledRejection', note);
    }
  });
});

describe('an expired live sign-in', () => {
  it('loses its file, keeps its record, leaves no App mark, and the next dispatch renews it', async () => {
    const { h, member } = await signIn('idle', HOUR, { agentType: 'remote', host: 'h.example' } as never);
    const expires = new Date(Date.now() + 200).toISOString();
    const map = getVcsCredentials(getAgent(member.id)!);
    updateAgent(member.id, { vcsCredentials: { lbl: { ...map.lbl, expiresAt: expires } } });
    scheduleCredentialCleanup(member.id, 'lbl', expires);
    await vi.waitFor(() => expect(mockExecCommand.mock.calls.length).toBeGreaterThan(0), { timeout: 5000, interval: 20 });
    await new Promise((r) => setTimeout(r, 100));
    cancelCredentialCleanup(member.id, 'lbl');
    expect(rec(member.id)?.liveSecret?.name).toBe(h.name);
    expect(getAgent(member.id)!.expiredAppSignIns ?? []).toEqual([]);

    const detail = JSON.parse(resultText(await memberDetail({ member_id: member.id, format: 'json' } as never) as never));
    expect(detail.vcsCredentials).toEqual([expect.objectContaining({ label: 'lbl', liveSecret: h.name })]);

    // The same token again would do now: its file is gone, so it is written.
    makeDue(member.id);
    mockExecCommand.mockClear();
    h.prints(NEW, HOUR);
    expect(await renewLiveVcsSignIns(getAgent(member.id)!)).toEqual([]);
    expect(writes()).toEqual([NEW]);
  });

  it('vcs_credential_exec by URL renews it first, runs with the new token and reports the new expiry', async () => {
    const { h, member } = await signIn('viaexec');
    const map = getVcsCredentials(getAgent(member.id)!);
    const past = new Date(Date.now() - 1000).toISOString();
    updateAgent(member.id, { vcsCredentials: { lbl: { ...map.lbl, expiresAt: past, liveSecret: { ...map.lbl.liveSecret!, refreshAt: past, digest: undefined } } } });
    resetLiveTokenCache();
    const expires = h.prints(NEW, HOUR);
    const read = getOsCommands('linux').gitCredentialHelperRead('lbl', member.id).command;
    const base = makeConfigAwareExec();
    let onMember: string | undefined; // the expired file is gone
    const ran: string[] = [];
    mockExecCommand.mockImplementation(async (cmd: string) => {
      const t = tokenInSignInWrite(cmd);
      if (t !== undefined) onMember = t;
      if (cmd === read) return onMember ? { stdout: `username=x-access-token\npassword=${onMember}\n`, stderr: '', code: 0 } : { stdout: '', stderr: 'no such file', code: 1 };
      if (cmd.includes('echo use')) ran.push(cmd);
      return base(cmd);
    });
    const r = await vcsCredentialExec({ member_id: member.id, url: 'https://github.com/acme/widgets', command: 'echo use {{vcs_token}}' } as never);
    expect(r.structuredContent.ok, r.text).toBe(true);
    expect(ran).toHaveLength(1);
    expect(ran[0]).toContain(NEW);
    expect(r.structuredContent.credentialExpiresAt).toBe(expires);
    expect(r.text).not.toContain('EXPIRED');
  });

  it('pat_expires_at does not replace the expiry the helper gives', async () => {
    const h = helper('ado');
    const expires = h.prints(OLD, HOUR);
    const member = makeTestAgent({ friendlyName: `ado-${RUN}`, os: 'linux' } as never);
    addAgent(member);
    const r = await provisionVcsAuth({
      member_id: member.id, provider: 'azure-devops', org_url: 'https://dev.azure.com/acme', pat: `{{secret.${h.name}}}`, pat_expires_at: '2099-01-01T00:00:00Z', label: 'lbl',
    } as never);
    expect(r.structuredContent.ok, resultText(r as never)).toBe(true);
    expect(rec(member.id).expiresAt).toBe(expires);
    expect(r.structuredContent.expiresAt).toBe(expires);
  });
});

describe('what the member prints', () => {
  it('a refused write shows neither the new nor the old token, in any form', async () => {
    const { h, member } = await signIn('mask');
    makeDue(member.id);
    h.prints(NEW, 2 * HOUR);
    const b64 = (t: string) => Buffer.from(`x-access-token:${t}`).toString('base64');
    const base = makeConfigAwareExec();
    mockExecCommand.mockImplementation(async (cmd: string) => (tokenInSignInWrite(cmd) !== undefined
      ? { stdout: '', stderr: `sh: cannot write ${NEW} over ${OLD} (${b64(NEW)} ${b64(OLD)})\nsecond line`, code: 1 }
      : base(cmd)));
    const [warning] = await renewLiveVcsSignIns(getAgent(member.id)!);
    expect(warning).toContain('sh: cannot write');
    for (const shown of [warning, ...warned]) {
      for (const t of [NEW, OLD, b64(NEW), b64(OLD)]) expect(shown).not.toContain(t);
      expect(shown).not.toContain('second line');
    }
  });
});

describe('renewal and a person\'s change at the same time', () => {
  async function renewWhile(label: string, change: (member: Agent) => Promise<unknown>) {
    const { h, member } = await signIn(label);
    makeDue(member.id);
    h.prints(NEW, 2 * HOUR);
    h.waits(true);
    const renewal = renewLiveVcsSignIns(getAgent(member.id)!);
    await vi.waitFor(() => expect(h.runs()).toBe(2), { timeout: 10_000, interval: 20 });
    await change(member);
    mockExecCommand.mockClear();
    h.waits(false);
    expect(await renewal).toEqual([]);
    return { member };
  }

  it('a revoke during the mint: nothing is written after it', async () => {
    const { member } = await renewWhile('revoke', async (m) => {
      expect(resultText(await revokeVcsAuth({ member_id: m.id, provider: 'github', label: 'lbl' } as never) as never)).not.toContain('[FAIL]');
    });
    expect(writes()).toEqual([]);
    expect(rec(member.id)).toBeUndefined();
  });

  it('a removal during the mint: nothing is written after it', async () => {
    const { member } = await renewWhile('remove', (m) => removeMember({ member_id: m.id } as never));
    expect(writes()).toEqual([]);
    expect(getAgent(member.id)).toBeUndefined();
  });

  it('a renewal does not write while remove_member is taking the member away', async () => {
    const { h, member } = await signIn('removing');
    makeDue(member.id);
    h.prints(NEW, 2 * HOUR);
    const base = makeConfigAwareExec();
    let renewal: Promise<string[]> | undefined;
    mockExecCommand.mockImplementation(async (cmd: string) => {
      if (!renewal) {
        renewal = renewLiveVcsSignIns(getAgent(member.id)!);
        await renewal;
      }
      return base(cmd);
    });
    await removeMember({ member_id: member.id } as never);
    expect(renewal).toBeDefined();
    expect(writes()).toEqual([]);
  });
});

describe('which dispatches have a timer', () => {
  it('a sign-in provisioned while a dispatch runs is renewed by that dispatch', async () => {
    const h = helper('midway');
    const member = makeTestAgent({ friendlyName: `midway-${RUN}`, os: 'linux' } as never);
    addAgent(member);
    const end = beginLiveVcsDispatch(member.id);
    h.prints(OLD, 3000); // due after 2.7 s
    await provisionVcsAuth({ member_id: member.id, provider: 'github', github_mode: 'pat', token: `{{secret.${h.name}}}`, label: 'lbl' } as never);
    h.prints(NEW, HOUR);
    await vi.waitFor(() => expect(writes()).toEqual([OLD, NEW]), { timeout: 10_000, interval: 50 });
    end();
  });

  it('monitor_task takes up a running task this server does not know, and not a finished one', async () => {
    const { member } = await signIn('unknown');
    const base = makeConfigAwareExec();
    let alive = 'alive';
    mockExecCommand.mockImplementation(async (cmd: string) => {
      if (cmd.includes('kill -0')) return { stdout: `${alive}\n`, stderr: '', code: 0 };
      if (cmd.includes('status.json')) return { stdout: JSON.stringify({ status: alive === 'alive' ? 'running' : 'completed', exitCode: 0 }), stderr: '', code: 0 };
      return base(cmd);
    });
    await monitorTask({ member_id: member.id, task_id: 'task-abc123' } as never);
    expect(liveVcsTasksOf(member.id)).toEqual(['task-abc123']);
    alive = 'dead';
    await monitorTask({ member_id: member.id, task_id: 'task-abc123' } as never);
    expect(liveVcsTasksOf(member.id)).toEqual([]);
  });
});
