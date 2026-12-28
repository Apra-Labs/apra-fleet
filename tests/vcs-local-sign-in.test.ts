/** The git sign-in file of a member on this computer, written without a command. The commands around it are the real ones. */
import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { addAgent, getAgent, removeAgent } from '../src/services/registry.js';
import { writeLocalSignIn } from '../src/services/vcs-local-sign-in.js';
import { getStrategy } from '../src/services/strategy.js';
import { createCloudSignIns } from '../src/services/cloud-secret-signins.js';
import { CloudSecretStore, setActiveCloudSecretStore } from '../src/services/cloud-secret-store.js';
import type { Agent } from '../src/types.js';

const TOKEN = 'tok%PATH%^&|<>"!$x\'end';
const sent = vi.hoisted(() => [] as string[]);
vi.mock('../src/services/strategy.js', async (real) => {
  const m = await real<typeof import('../src/services/strategy.js')>();
  return { ...m, getStrategy: (a: Agent) => { const s = m.getStrategy(a); return { ...s, testConnection: s.testConnection.bind(s), execCommand: (c: string, ...r: any[]) => { sent.push(c); return (s.execCommand as any)(c, ...r); } }; } };
});

const windows = process.platform === 'win32';
let dir: string;
let agent: Agent;
const make = (shell?: Agent['shell']): Agent => {
  agent = { id: crypto.randomUUID(), friendlyName: 'local-one', agentType: 'local', workFolder: dir, createdAt: '', os: windows ? 'windows' : process.platform === 'darwin' ? 'macos' : 'linux', ...(shell ? { shell } : {}) } as Agent;
  addAgent(agent);
  return agent;
};
const homeFiles = () => fs.readdirSync(os.homedir()).filter((f) => f.includes(agent.id));

beforeEach(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lsi-')); sent.length = 0; });
afterEach(() => { removeAgent(agent.id); for (const f of homeFiles()) fs.rmSync(path.join(os.homedir(), f), { force: true }); fs.rmSync(dir, { recursive: true, force: true }); });

it.each(windows ? ['pwsh', 'gitbash'] as const : [undefined])('gives git exactly the value (%s), which is in no command', async (shell) => {
  make(shell as Agent['shell']);
  expect(await writeLocalSignIn(agent, 'github', 'github', TOKEN)).toBe(true);
  const [file] = homeFiles();
  const full = path.join(os.homedir(), file);
  const out = windows ? execFileSync('cmd.exe', ['/d', '/s', '/c', '%SIGN_IN_FILE%'], { encoding: 'utf-8', env: { ...process.env, SIGN_IN_FILE: full } }) : execFileSync(full, { encoding: 'utf-8' });
  expect(out.split(/\r?\n/)).toEqual(['protocol=https', 'host=github.com', 'username=x-access-token', `password=${TOKEN}`, '']);
  expect(sent.join('\n')).not.toContain('tok%');
  expect(homeFiles()).toHaveLength(1);
  if (!windows) expect(fs.statSync(full).mode & 0o777).toBe(0o700);
}, 60_000);

it('a renewal of a member that an order made is written in the same way', async () => {
  make(windows ? 'gitbash' : undefined);
  const { updateAgent } = await import('../src/services/registry.js');
  const join = { workspaceId: 'w', deviceId: 'd' };
  updateAgent(agent.id, {
    cloudOrder: { memberId: 'm', ...join, joinedAt: 1, folder: 'x' },
    vcsCredentials: { github: { provider: 'github', scopeUrl: 'https://github.com', memberScoped: true, cloudSecret: { id: 's', name: 'GH', valueVersion: 1, ...join } } },
  } as Partial<Agent>);
  const store = new CloudSecretStore({ detachFile: path.join(dir, 'd'), uploadStateFile: path.join(dir, 'u'), secretsFile: path.join(dir, 's'), joined: () => ({ server: 'https://cloud.invalid', ...join }) });
  store.bindJoin({ server: 'https://cloud.invalid', ...join });
  setActiveCloudSecretStore(store);
  const signIns = createCloudSignIns({ store, join: () => join, log: () => {}, setTimeout: () => 0, clearTimeout: () => {} });
  try {
    store.applyManifest([{ id: 's', name: 'GH', kind: 'static', valueVersion: 2, expiresAt: null, updatedAt: 1, networkPolicy: 'allow', deviceLinked: true, members: [] }], ['s']);
    store.setValue('s', 2, 'second-value-of-the-token');
    signIns.reconcile();
    await signIns.idle();
    expect(getAgent(agent.id)?.vcsCredentials?.github.cloudSecret?.valueVersion).toBe(2);
    expect(fs.readFileSync(path.join(os.homedir(), homeFiles()[0]), 'utf-8')).toContain('second-value-of-the-token');
    expect(sent.join('\n')).not.toContain('second-value');
  } finally { signIns.stop(); setActiveCloudSecretStore(null); }
}, 60_000);
