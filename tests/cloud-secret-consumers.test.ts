/**
 * The other tools that take a cloud secret: setup_git_app, provision_kb_auth,
 * provision_llm_auth and send_email use its value, tell nobody the value, and
 * the copies that are not renewed are noted, so the log can name them. The
 * member and the services are fakes; fake values only.
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { FLEET_DIR, backupAndResetRegistry, decodePowerShellEncodedCommand, makeTestAgent, restoreRegistry } from './test-helpers.js';
import { addAgent } from '../src/services/registry.js';
import { CloudSecretStore, setActiveCloudSecretStore } from '../src/services/cloud-secret-store.js';
import { readGitSecretNames } from '../src/services/credential-store.js';
import { __setProvisionKbDeps } from '../src/services/provision-kb.js';

const sent = vi.hoisted(() => ({ email: [] as unknown[] }));
vi.mock('../src/services/strategy.js', () => ({
  getStrategy: () => ({
    execCommand: async () => ({ stdout: '', stderr: '', code: 0 }), testConnection: async () => ({ ok: true, latencyMs: 1 }),
    writeSecretFile: async (n: string) => `/home/u/${n}`, removeSecretFile: async () => {}, transferFiles: vi.fn(), close: vi.fn(),
  }),
}));
vi.mock('../src/services/github-app.js', async (orig) => ({ ...(await orig() as object), verifyAppConnectivity: vi.fn(async () => ({ ok: true, orgName: 'o', installationId: 1, permissions: {}, repositorySelection: 'all' })) }));
vi.mock('../src/providers/email/sendgrid.js', () => ({ SendGridProvider: vi.fn(function (this: any, c: unknown) { sent.email.push(c); this.name = 'sendgrid'; this.send = async () => ({ messageId: 'm' }); }) }));

const MARK = crypto.randomBytes(8).toString('hex');
const NAME = `consumer_${MARK}`;
let store: CloudSecretStore;

function cloud(value: string, over: Record<string, unknown> = {}, name = NAME): void {
  const e = { id: `id-${name}`, name, kind: 'static', valueVersion: 1, expiresAt: null, updatedAt: Date.now(), networkPolicy: 'allow', deviceLinked: true, members: [], ...over };
  store.applyManifest([e]);
  store.setValue(e.id, e.valueVersion, value);
}
/** What the log names once the secret has a new value. */
function staleCopies(): unknown[] {
  cloud('next', { valueVersion: 2 });
  return store.takeCopyChanges().map((c) => ({ use: c.note.use, member: c.member, gone: c.gone }));
}

beforeEach(() => {
  backupAndResetRegistry();
  store = new CloudSecretStore({ joined: () => ({ server: 's', workspaceId: 'w', deviceId: 'd' }) } as never);
  store.bindJoin({ server: 's', workspaceId: 'w', deviceId: 'd' });
  setActiveCloudSecretStore(store);
});
afterEach(() => {
  setActiveCloudSecretStore(null);
  __setProvisionKbDeps(null);
  restoreRegistry();
  for (const f of ['git-config.json', 'github-app.pem']) fs.rmSync(path.join(FLEET_DIR, f), { force: true });
});

describe('tools that take a cloud secret', () => {
  it('setup_git_app: the key works; it is not remembered as a local git secret; a value that is no key is never shown', async () => {
    const { setupGitApp } = await import('../src/tools/setup-git-app.js');
    const { privateKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048, publicKeyEncoding: { type: 'spki', format: 'pem' }, privateKeyEncoding: { type: 'pkcs8', format: 'pem' } });
    cloud(privateKey);
    const r = JSON.stringify(await setupGitApp({ app_id: '1', private_key_path: `{{secret.${NAME}}}`, installation_id: 1 } as any));
    expect(r).not.toContain('[FAIL]');
    expect(r).not.toContain('PRIVATE KEY');
    expect(fs.existsSync(path.join(FLEET_DIR, 'git-config.json'))).toBe(true);
    expect(readGitSecretNames()).not.toContain(NAME);
    expect(staleCopies()).toEqual([{ use: 'github-app-key', member: undefined, gone: false }]);
    cloud(`not-a-key-${MARK}x`);
    const bad = JSON.stringify(await setupGitApp({ app_id: '1', private_key_path: `{{secret.${NAME}}}`, installation_id: 1 } as any));
    expect(bad).toContain('does not hold a private key');
    expect(bad).not.toContain(`not-a-key-${MARK}`);
  });

  it('provision_llm_auth: the key is delivered, the copy is noted for the member', async () => {
    const { provisionAuth } = await import('../src/tools/provision-auth.js');
    const m = makeTestAgent({ friendlyName: 'llm-box' }); addAgent(m);
    cloud(`sk-ant-api03-${MARK}`);
    const r = await provisionAuth({ member_id: m.id, api_key: `{{secret.${NAME}}}` });
    expect(r.structuredContent.ok).toBe(true);
    expect(JSON.stringify(r)).not.toContain(MARK + '"');
    expect(JSON.stringify(r)).not.toContain(`sk-ant-api03-${MARK}`);
    expect(staleCopies()).toEqual([{ use: 'llm-auth', member: 'llm-box', gone: false }]);
  });

  it('provision_kb_auth: the token is delivered in the staged file only, the copy is noted for the member', async () => {
    const { provisionKbAuth } = await import('../src/tools/provision-kb-auth.js');
    const m = makeTestAgent({ friendlyName: 'kb-box', os: 'linux' }); addAgent(m);
    const staged: string[] = []; const cmds: string[] = [];
    __setProvisionKbDeps({
      exec: async (_a, command) => {
        const t = decodePowerShellEncodedCommand(command); cmds.push(t);
        const stdout = t.includes('--version') ? 'apra-fleet v0.4.7_abc1234\n' : t.includes("'--check'") ? '{"check":"missing"}\n' : t.includes("'kb-setup'") ? '{"kbSetup":"written","previous":"missing","verification":"verified"}\n' : '';
        return { code: 0, stdout, stderr: '' };
      },
      resolveHome: async () => '/home/u', stage: async (_a, c) => { staged.push(c); return '/home/u/.staged'; }, removeStaged: async () => {}, ensureReady: async (a) => a,
    });
    cloud(`kb-${MARK}`);
    const r = await provisionKbAuth({ member_id: m.id, secret: NAME, remote: 'https://kb.example.test/' });
    expect(r.structuredContent.ok).toBe(true);
    expect(staged).toEqual([`kb-${MARK}`]);
    expect(cmds.join('\n') + JSON.stringify(r)).not.toContain(`kb-${MARK}`);
    expect(staleCopies()).toEqual([{ use: 'kb-token', member: 'kb-box', gone: false }]);
  });

  it('send_email uses it', async () => {
    const { sendEmail } = await import('../src/tools/send-email.js');
    cloud(`sg-${MARK}`, {}, 'sendgrid_api_key');
    const r = await sendEmail({ provider: 'sendgrid', from: 'a@example.com', to: 'b@example.com', subject: 's', body: 'b' } as any);
    expect(JSON.parse(r).ok).toBe(true);
    expect(sent.email).toEqual([expect.objectContaining({ apiKey: `sg-${MARK}` })]);
    expect(r).not.toContain(MARK);
  });

  it('a cloud secret that cannot be used now has its own code; one this member may not use keeps the old one; "not found" also names the console', async () => {
    const { executeCommand } = await import('../src/tools/execute-command.js');
    const { provisionVcsAuth } = await import('../src/tools/provision-vcs-auth.js');
    const { registerMember } = await import('../src/tools/register-member.js');
    const m = makeTestAgent({ friendlyName: 'cmd-box' }); addAgent(m);
    const code = async (): Promise<unknown> => ((await executeCommand({ member_id: m.id, command: `echo {{secret.${NAME}}}` } as any)) as any).structuredContent?.code;
    store.applyManifest([{ id: 'x', name: NAME, kind: 'static', valueVersion: 1, expiresAt: null, updatedAt: Date.now(), networkPolicy: 'allow', deviceLinked: true, members: [] } as never]);
    expect(await code()).toBe('E-SECRET-UNAVAILABLE');
    const reg = await registerMember({ friendly_name: 'new-box', member_type: 'remote', host: 'h', username: 'u', auth_type: 'password', password: `{{secret.${NAME}}}`, work_folder: '/w' } as any);
    expect(JSON.stringify(reg)).toContain('E-SECRET-UNAVAILABLE');
    cloud('v', { deviceLinked: false });
    expect(await code()).toBe('E-SECRET-MEMBER-NOT-ALLOWED');
    const missing = async (): Promise<string> => JSON.stringify(await provisionVcsAuth({ member_id: m.id, provider: 'github', github_mode: 'pat', token: '{{secret.no_such_name}}', non_interactive: true } as any));
    expect(await missing()).toContain('cloud console');
    setActiveCloudSecretStore(null);
    expect(await missing()).toContain('not found. Run credential_store_set first.');
  });

  it('kb_setup: a cloud secret that cannot be used now is not called missing', async () => {
    const { kbSetup } = await import('../src/tools/kb-setup.js');
    const ask = (name: string) => kbSetup({ provider: 'http', remote: 'https://kb.example.test/', token: `{{secret.${name}}}` } as any).then(String, (e: Error) => e.message);
    store.applyManifest([{ id: 'x', name: NAME, kind: 'static', valueVersion: 1, expiresAt: null, updatedAt: Date.now(), networkPolicy: 'allow', deviceLinked: true, members: [] } as never]);
    const text = await ask(NAME);
    expect(text).toContain('cannot be used now');
    expect(text).not.toMatch(/does not exist|--set/);
    expect(await ask('no_such_name')).toContain('does not exist. Set it with');
  });

  it('the KB token: a cloud secret that is held back is named with its reason, not as one that does not exist', async () => {
    const { HttpKbProvider } = await import('../src/services/knowledge/http-provider.js');
    cloud('v');
    store.suspend({ credential: 'x', at401: Date.now() });
    // The secret is read before any request.
    const ask = (secretName: string) => (new HttpKbProvider('http://127.0.0.1:9', { secretName }) as any).resolveToken().then(String, (e: Error) => e.message);
    const text = await ask(NAME);
    expect(text).toContain('cannot be read now. ');
    expect(text).toContain('cannot be used now');
    expect(text).not.toContain('does not exist');
    expect(await ask('no_such_name')).toContain('does not exist');
  });

  it('refused by its members list: nothing is delivered and nothing is noted', async () => {
    const { provisionAuth } = await import('../src/tools/provision-auth.js');
    const m = makeTestAgent({ friendlyName: 'llm-box' }); addAgent(m);
    cloud(`sk-ant-api03-${MARK}`, { deviceLinked: false });
    expect((await provisionAuth({ member_id: m.id, api_key: `{{secret.${NAME}}}` })).structuredContent.ok).toBe(false);
    expect(staleCopies()).toEqual([]);
  });
});
