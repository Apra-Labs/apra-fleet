/**
 * Fleet never opens a window or waits for a secret: every tool that needs a
 * secret which is not stored returns the fixed store-it instruction at once,
 * keeps its existing failure code/reason, and spawns nothing to ask for it.
 * `apra-fleet secret --set` is the one way in, and its flag behaviour is pinned
 * here too. Runs in a sandboxed data dir; the real ~/.apra-fleet is untouched.
 */
import { describe, it, expect, vi, beforeAll, beforeEach, afterEach, afterAll } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { EventEmitter } from 'node:events';

const { sandbox, spawned } = vi.hoisted(() => {
  const fsH = require('node:fs') as typeof import('node:fs');
  const osH = require('node:os') as typeof import('node:os');
  const pathH = require('node:path') as typeof import('node:path');
  const dir = fsH.mkdtempSync(pathH.join(osH.tmpdir(), 'fleet-nowin-'));
  process.env.APRA_FLEET_DATA_DIR = dir;
  return { sandbox: dir, spawned: [] as string[] };
});

vi.mock('node:child_process', async (importOriginal) => {
  const orig = await importOriginal<typeof import('node:child_process')>();
  const watch = <T extends (...a: any[]) => any>(name: string, fn: T) => ((...args: any[]) => { spawned.push(`${name} ${String(args[0])}`); return fn(...args); }) as unknown as T;
  return {
    ...orig,
    default: { ...orig, spawn: watch('spawn', orig.spawn), exec: watch('exec', orig.exec), execFile: watch('execFile', orig.execFile), execSync: watch('execSync', orig.execSync), execFileSync: watch('execFileSync', orig.execFileSync) },
    spawn: watch('spawn', orig.spawn), exec: watch('exec', orig.exec), execFile: watch('execFile', orig.execFile),
    execSync: watch('execSync', orig.execSync), execFileSync: watch('execFileSync', orig.execFileSync),
  };
});

const mockExecCommand = vi.fn();
const mockTestConnection = vi.fn();
vi.mock('../src/services/strategy.js', () => ({
  getStrategy: () => ({ execCommand: mockExecCommand, testConnection: mockTestConnection, transferFiles: async (paths: string[]) => ({ success: paths, failed: [] }), close: vi.fn(), writeSecretFile: async () => '/home/testuser/.apra-fleet-secret', removeSecretFile: async () => undefined }),
}));
vi.mock('../src/services/cloud/lifecycle.js', () => ({ ensureCloudReady: (a: unknown) => Promise.resolve(a) }));

import { secretInstruction } from '../src/services/secret-instruction.js';
import { credentialStoreSet } from '../src/tools/credential-store-set.js';
import { provisionAuth } from '../src/tools/provision-auth.js';
import { provisionVcsAuth } from '../src/tools/provision-vcs-auth.js';
import { provisionKbAuth } from '../src/tools/provision-kb-auth.js';
import { registerMember } from '../src/tools/register-member.js';
import { updateMember } from '../src/tools/update-member.js';
import { setupGitApp } from '../src/tools/setup-git-app.js';
import { executeCommand } from '../src/tools/execute-command.js';
import { addAgent, getAllAgents } from '../src/services/registry.js';
import { decryptPassword } from '../src/utils/crypto.js';
import { credentialDelete, credentialResolve, credentialSet, credentialSetValue, credentialList, findCredentialInTier } from '../src/services/credential-store.js';
import { ensureAuthSocket, cleanupAuthSocket } from '../src/services/auth-socket.js';
import { runSecret } from '../src/cli/secret.js';
import { backupAndResetRegistry, restoreRegistry, makeConfigAwareExec, makeTestAgent, resultText } from './test-helpers.js';

const text = (r: unknown): string => typeof r === 'string' ? r : resultText(r as never);
const WITHIN_MS = 2000;

async function timed<T>(p: Promise<T>): Promise<T> {
  const t = Date.now();
  const r = await p;
  expect(Date.now() - t).toBeLessThan(WITHIN_MS);
  return r;
}

beforeAll(() => { expect(process.env.APRA_FLEET_DATA_DIR).toBe(sandbox); });
afterAll(() => { fs.rmSync(sandbox, { recursive: true, force: true }); });

describe('every secret-needing tool returns the store-it instruction at once', () => {
  beforeEach(() => {
    backupAndResetRegistry();
    spawned.length = 0;
    mockExecCommand.mockReset();
    mockTestConnection.mockReset().mockResolvedValue({ ok: true, latencyMs: 5 });
  });
  afterEach(() => {
    restoreRegistry();
    // Nothing asked for a secret by launching a terminal, a browser or any other process.
    expect(spawned.filter((s) => !/\b(git|icacls|whoami)\b/.test(s))).toEqual([]);
  });

  const member = (over = {}) => { const m = makeTestAgent({ friendlyName: 'nowin-m', ...over }); addAgent(m); return m; };

  it('credential_store_set', async () => {
    const out = await timed(credentialStoreSet({ name: 'nowin_a', prompt: 'p' }));
    expect(out).toMatchObject({ isError: true });
    expect(text(out)).toContain(secretInstruction('nowin_a'));
    expect(credentialResolve('nowin_a')).toBeNull();
  });

  it('provision_llm_auth, non-OAuth provider with no stored key', async () => {
    const m = member({ friendlyName: 'nowin-codex', llmProvider: 'codex' });
    const r = await timed(provisionAuth({ member_id: m.id }));
    expect(r.text).toContain(secretInstruction('nowin-codex_codex_api_key'));
    expect(r.structuredContent.reason).toBe('secret_variable_not_found');
  });

  it('provision_llm_auth, unknown {{secret.NAME}} api_key (the path a sprint LLM self-heal takes)', async () => {
    const m = member();
    const r = await timed(provisionAuth({ member_id: m.id, api_key: '{{secret.NOWIN_KEY}}' }));
    expect(r.text).toContain(secretInstruction('NOWIN_KEY'));
    expect(r.structuredContent.reason).toBe('secret_variable_not_found');
  });

  it.each([false, true])('provision_vcs_auth, missing token (non_interactive=%s; the path cloud re-provisioning takes)', async (nonInteractive) => {
    const m = member();
    const r = await timed(provisionVcsAuth({ member_id: m.id, provider: 'github', github_mode: 'pat', non_interactive: nonInteractive }));
    expect(r.structuredContent.ok).toBe(false);
    expect(r.structuredContent.reason).toBe('credential_missing');
    expect(r.text).toContain(secretInstruction('nowin-m_token'));
  });

  it('provision_vcs_auth, unknown {{secret.NAME}} token keeps its code', async () => {
    const m = member();
    const r = await timed(provisionVcsAuth({ member_id: m.id, provider: 'github', github_mode: 'pat', token: '{{secret.NOWIN_PAT}}' }));
    expect(r.text).toContain(secretInstruction('NOWIN_PAT'));
    expect(JSON.stringify(r.structuredContent)).toContain('secret_variable_not_found');
  });

  it('provision_kb_auth, secret not stored', async () => {
    const m = member();
    const err = await timed(provisionKbAuth({ member_id: m.id, secret: 'nowin_kb', remote: 'https://kb.example.test/' }).then(() => null, (e) => e));
    expect(String(err?.message)).toContain(secretInstruction('nowin_kb'));
    expect(err?.structuredContent?.reason).toBe('secret-not-found');
  });

  it('register_member, missing SSH password', async () => {
    const r = await timed(registerMember({ friendly_name: 'nowin-new', member_type: 'remote', host: 'h.example', username: 'u', auth_type: 'password', work_folder: '/w' } as never));
    expect(text(r)).toContain(secretInstruction('nowin-new_ssh_password'));
    expect(text(r)).toContain('Member was NOT registered');
  });

  it('register_member, password naming a secret that is not stored', async () => {
    const r = await timed(registerMember({ friendly_name: 'nowin-new2', member_type: 'remote', host: 'h.example', username: 'u', auth_type: 'password', password: '{{secret.NOWIN_SSH}}', work_folder: '/w' } as never));
    expect(text(r)).toContain(secretInstruction('NOWIN_SSH'));
    expect(text(r)).toContain('Member was NOT registered');
  });

  it('update_member, missing password', async () => {
    const m = member({ agentType: 'remote', authType: 'key', host: 'h.example' });
    const r = await timed(updateMember({ member_id: m.id, auth_type: 'password' } as never));
    expect(text(r)).toContain(secretInstruction('nowin-m_ssh_password'));
    expect(text(r)).toContain('Member was NOT updated');
  });

  it('setup_git_app, unknown {{secret.NAME}} key path', async () => {
    const m = member();
    const r = await timed(setupGitApp({ member_id: m.id, app_id: '1', installation_id: '2', private_key_path: '{{secret.NOWIN_KEY_PATH}}' } as never));
    expect(text(r)).toContain(secretInstruction('NOWIN_KEY_PATH'));
  });

  it('execute_command, unknown {{secret.NAME}}', async () => {
    const m = member({ friendlyName: 'nowin-exec', agentType: 'local' });
    const r = await timed(executeCommand({ member_id: m.id, command: 'echo {{secret.NOWIN_EXEC}}', timeout_s: 5 } as never));
    expect(text(r)).toContain(secretInstruction('NOWIN_EXEC'));
    expect(text(r)).toContain('E-SECRET-NOT-FOUND');
    expect(mockExecCommand).not.toHaveBeenCalled();
  });
});

describe('register_member with a stored password', () => {
  beforeEach(() => {
    backupAndResetRegistry();
    mockTestConnection.mockResolvedValue({ ok: true, latencyMs: 5 });
    mockExecCommand.mockImplementation(makeConfigAwareExec());
  });
  afterEach(() => { credentialDelete('NOWIN_PW'); restoreRegistry(); });
  const register = (friendly_name: string, password: string) => registerMember({
    friendly_name, member_type: 'remote', host: 'h.example', username: 'u', auth_type: 'password', password, work_folder: `/w/${friendly_name}`,
  } as never);

  it.each(['secret', 'secure'])('{{%s.NAME}}: a value with dollar signs is stored as it is', async (word) => {
    const value = "pa$$w$&rd$1$'x";
    credentialSet('NOWIN_PW', value, true, 'deny');
    const r = text(await register(`nowin-${word}`, `{{${word}.NOWIN_PW}}`));
    expect(r).toContain('Member registered successfully');
    expect(decryptPassword(getAllAgents().find((a) => a.friendlyName === `nowin-${word}`)!.encryptedPassword!)).toBe(value);
    expect(r.includes('[deprecated]')).toBe(word === 'secure');
  });

  it('an expired secret is an MCP error with E-SECRET-EXPIRED', async () => {
    credentialSet('NOWIN_PW', 'old', true, 'deny', '*', undefined, new Date(Date.now() - 3600_000).toISOString());
    const r = await register('nowin-expired', '{{secret.NOWIN_PW}}') as unknown as { text: string; isError?: boolean };
    expect(r.isError).toBe(true);
    expect(r.text.startsWith('[FAIL] E-SECRET-EXPIRED: ')).toBe(true);
    expect(r.text).toContain('Member was NOT registered.');
  });
});

describe('a session secret that is stored persistently', () => {
  it('moves to the file with its policy and members', () => {
    credentialSet('nowin_promote', 'old', false, 'deny', ['a']);
    credentialSetValue('nowin_promote', 'new', { persist: true });
    expect(findCredentialInTier('nowin_promote', true)).toMatchObject({ scope: 'persistent', network_policy: 'deny', allowedMembers: ['a'] });
    credentialDelete('nowin_promote');
  });
});

describe('the docs carry the instruction the code returns', () => {
  it('docs/secret-variables.md contains the fixed instruction text verbatim', () => {
    const doc = fs.readFileSync(path.resolve(__dirname, '../docs/secret-variables.md'), 'utf-8');
    expect(doc).toContain(secretInstruction('NAME'));
  });
});

describe('apra-fleet secret --set', () => {
  const origTty = Object.getOwnPropertyDescriptor(process.stdin, 'isTTY');
  let exitSpy: ReturnType<typeof vi.spyOn>;
  let errSpy: ReturnType<typeof vi.spyOn>;
  let logSpy: ReturnType<typeof vi.spyOn>;
  const credsFile = () => path.join(sandbox, 'credentials.json');
  const credsText = () => (fs.existsSync(credsFile()) ? fs.readFileSync(credsFile(), 'utf-8') : '');
  const stderr = () => errSpy.mock.calls.flat().join('\n');
  const stdout = () => logSpy.mock.calls.flat().join('\n');

  class ExitError extends Error { constructor(public code: number) { super(`exit ${code}`); } }

  /** Run the real CLI with `value` on a piped (non-TTY) stdin. */
  async function run(args: string[], value: string | null, isTTY = false): Promise<number | 'ok'> {
    const stdin = new EventEmitter() as any;
    stdin.setEncoding = vi.fn(); stdin.resume = vi.fn(); stdin.pause = vi.fn(); stdin.isTTY = isTTY;
    vi.stubGlobal('process', { ...process, stdin });
    try {
      const p = runSecret(args).then(() => 'ok' as const, (e) => (e instanceof ExitError ? e.code : Promise.reject(e)));
      if (value !== null) process.nextTick(() => { stdin.emit('data', value); stdin.emit('end'); });
      return await p;
    } finally { vi.unstubAllGlobals(); }
  }

  beforeEach(() => {
    spawned.length = 0;
    exitSpy = vi.spyOn(process, 'exit').mockImplementation(((code?: number) => { throw new ExitError(code ?? 0); }) as never);
    errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    fs.rmSync(credsFile(), { force: true });
  });
  afterEach(async () => {
    await cleanupAuthSocket();
    vi.restoreAllMocks();
    if (origTty) Object.defineProperty(process.stdin, 'isTTY', origTty);
    for (const c of credentialList()) { try { (await import('../src/services/credential-store.js')).credentialDelete(c.name); } catch { /* best effort */ } }
  });

  it('a. -y with a value on stdin stores it persistently', async () => {
    expect(await run(['--set', 'nowin_a', '-y'], 'the-value')).toBe('ok');
    expect(credentialResolve('nowin_a')).toMatchObject({ plaintext: 'the-value' });
    expect(JSON.parse(credsText()).credentials.nowin_a).toBeDefined();
  });

  it('b. stdin not a terminal and no -y: exit 1, nothing stored, nothing of the value printed', async () => {
    expect(await run(['--set', 'nowin_b'], null, false)).toBe(1);
    expect(credentialResolve('nowin_b')).toBeNull();
    expect(credsText()).not.toContain('nowin_b');
    expect(stderr() + stdout()).toContain('-y');
  });

  it('c. --persist:false -y with a running server stores a session secret and writes nothing to credentials.json', async () => {
    await ensureAuthSocket();
    expect(await run(['--set', 'nowin_c', '--persist:false', '-y'], 'session-value')).toBe('ok');
    expect(stderr()).toContain('[OK] nowin_c stored [session]');
    expect(credentialResolve('nowin_c')).toMatchObject({ plaintext: 'session-value' });
    expect(credsText()).not.toContain('nowin_c');
    expect(credsText()).not.toContain('session-value');
  });

  it('d. --persist:false -y with no server listening: exit 1, nothing stored anywhere', async () => {
    await cleanupAuthSocket();
    expect(await run(['--set', 'nowin_d', '--persist:false', '-y'], 'lost-value')).toBe(1);
    expect(credentialResolve('nowin_d')).toBeNull();
    expect(credsText()).not.toContain('nowin_d');
    expect(stderr()).not.toContain('lost-value');
  });

  it.each([['--launched-by-server'], ['--ask-persist']])('e. -y %s behaves as without the flag: persistent, no prompt, exit 0', async (flag) => {
    expect(await run(['--set', 'nowin_e', '-y', flag], 'flag-value', true)).toBe('ok');
    expect(credentialResolve('nowin_e')).toMatchObject({ plaintext: 'flag-value' });
    expect(JSON.parse(credsText()).credentials.nowin_e).toBeDefined();
    expect(stderr()).not.toContain('Press Enter');
    expect(stderr()).not.toContain('Persist this secret');
  });

  it('nothing in these runs spawned a process', () => {
    expect(spawned).toEqual([]);
  });
});
