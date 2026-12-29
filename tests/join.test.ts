import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

// FLEET_DIR (src/paths.ts) reads APRA_FLEET_DATA_DIR once at module load
// time, so a fresh tmp dir + dynamic re-import per test is required.
let tmpDataDir: string;
let joinMod: typeof import('../src/cli/join.js');
let deviceMod: typeof import('../src/services/cloud-device.js');

beforeEach(async () => {
  tmpDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'fleet-join-test-'));
  process.env.APRA_FLEET_DATA_DIR = tmpDataDir;
  vi.resetModules();
  joinMod = await import('../src/cli/join.js');
  deviceMod = await import('../src/services/cloud-device.js');
  // Keep the test out of the real home: skip creating the default member folder.
  const realMkdir = fs.mkdirSync;
  vi.spyOn(fs, 'mkdirSync').mockImplementation(((p: fs.PathLike, o?: any) =>
    String(p).endsWith('default-member') ? undefined : realMkdir(p, o)) as typeof fs.mkdirSync);
});

afterEach(() => {
  vi.restoreAllMocks();
  delete process.env.APRA_FLEET_DATA_DIR;
  process.exitCode = 0;
  vi.resetModules();
  fs.rmSync(tmpDataDir, { recursive: true, force: true });
});

// The cloud's strict join schema (backend devices service: joinBodySchema,
// deviceFactsSchema). Unknown keys are refused with a 400.
const JOIN_KEYS = ['joinToken', 'installId', 'facts', 'defaultMemberFolder'];
const FACT_REQUIRED = ['hostname', 'osUser', 'os', 'homeDir', 'agentVersion', 'llmProviders'];
const FACT_ALLOWED = [...FACT_REQUIRED, 'osVersion', 'arch', 'shells', 'ip', 'vpn', 'attributes'];
const ABSOLUTE = /^(\/|[A-Za-z]:[\\/]|\\\\)/;

const KEY = 'K7Q2PLMN8XZR4TUVW9AB';
const OK_BODY = {
  workspaceId: 'ws-1',
  device: { id: 'dev-1', name: 'build-box' },
  credential: 'device-credential-jwt',
  defaultMember: { id: 'm-1' },
};

function okFetch(body: unknown = OK_BODY) {
  return vi.fn().mockResolvedValue({ ok: true, status: 200, json: async () => body });
}

describe('parseJoinArgs', () => {
  it('accepts --key and --server, trimming a trailing slash', () => {
    expect(joinMod.parseJoinArgs(['--key', KEY, '--server', 'https://x.example.com/']))
      .toEqual({ key: KEY, server: 'https://x.example.com' });
  });

  it('accepts a positional key and defaults the server', () => {
    expect(joinMod.parseJoinArgs([KEY])).toEqual({ key: KEY, server: 'https://api.fleet.apralabs.com' });
  });

  it('refuses a missing key, a flag without a value, an unknown flag and a bad URL', () => {
    expect(joinMod.parseJoinArgs([])).toMatch(/key is required/);
    expect(joinMod.parseJoinArgs(['--key'])).toMatch(/needs a value/);
    expect(joinMod.parseJoinArgs(['--hub-url', 'x', KEY])).toMatch(/unknown option/);
    expect(joinMod.parseJoinArgs([KEY, '--server', 'ftp://x'])).toMatch(/https URL/);
  });
});

describe('apra-fleet join --key', () => {
  it('sends the first heartbeat right after storing the credential, with the new credential', async () => {
    const fetchMock = okFetch();
    vi.spyOn(console, 'log').mockImplementation(() => {});
    await joinMod.runJoin(['--key', KEY, '--server', 'https://cloud.example.com'], { fetch: fetchMock });
    expect(fetchMock).toHaveBeenCalledTimes(2);
    const [url, init] = fetchMock.mock.calls[1];
    expect(url).toBe('https://cloud.example.com/v1/ws/ws-1/device/heartbeat');
    expect(init.headers.Authorization).toBe('Bearer device-credential-jwt');
    const body = JSON.parse(init.body);
    expect(body.facts.llmProviders).toEqual(expect.any(Array));
    expect(body.health).toEqual(expect.objectContaining({ memTotalBytes: expect.any(Number), sampledAt: expect.any(Number) }));
    expect(body).not.toHaveProperty('memberStatus');
    expect(process.exitCode).toBe(0);
  });

  it('does not show the basic-body fallback to the user when the cloud refuses the extended body', async () => {
    const fetchMock = vi.fn()
      .mockResolvedValueOnce({ ok: true, status: 200, json: async () => OK_BODY })
      .mockResolvedValueOnce({ ok: false, status: 400 })
      .mockResolvedValue({ ok: true, status: 200 });
    vi.spyOn(console, 'log').mockImplementation(() => {});
    const err = vi.spyOn(console, 'error').mockImplementation(() => {});
    await joinMod.runJoin(['--key', KEY, '--server', 'https://cloud.example.com'], { fetch: fetchMock });
    expect(fetchMock).toHaveBeenCalledTimes(3);
    expect(err).not.toHaveBeenCalled();
    expect(process.exitCode).toBe(0);
  });

  it('a failing first heartbeat never fails the join', async () => {
    const fetchMock = vi.fn()
      .mockResolvedValueOnce({ ok: true, status: 200, json: async () => OK_BODY })
      .mockRejectedValue(new Error('ECONNRESET'));
    vi.spyOn(console, 'log').mockImplementation(() => {});
    const err = vi.spyOn(console, 'error').mockImplementation(() => {});
    await joinMod.runJoin(['--key', KEY, '--server', 'https://cloud.example.com'], { fetch: fetchMock });
    expect(process.exitCode).toBe(0);
    expect(err.mock.calls.map((c) => String(c[0])).join('\n')).toMatch(/cloud heartbeat failing: ECONNRESET/);
    expect(fs.existsSync(deviceMod.HUB_CREDENTIALS_PATH)).toBe(true);
  });

  it('prints usage and exits non-zero without a key, making no request', async () => {
    const fetchMock = vi.fn();
    const err = vi.spyOn(console, 'error').mockImplementation(() => {});
    await joinMod.runJoin([], { fetch: fetchMock });
    expect(err).toHaveBeenCalledWith(expect.stringContaining('Usage: apra-fleet join --key'));
    expect(process.exitCode).toBe(1);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('posts a schema-shaped body to /v1/devices/join', async () => {
    const fetchMock = okFetch();
    vi.spyOn(console, 'log').mockImplementation(() => {});
    await joinMod.runJoin(['--key', KEY, '--server', 'https://cloud.example.com'], { fetch: fetchMock });

    // The join, then the device's first heartbeat.
    expect(fetchMock).toHaveBeenCalledTimes(2);
    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe('https://cloud.example.com/v1/devices/join');
    expect(init.method).toBe('POST');
    expect(init.headers.Authorization).toBeUndefined();
    const body = JSON.parse(init.body);
    expect(Object.keys(body).sort()).toEqual([...JOIN_KEYS].sort());
    expect(body.joinToken).toBe(KEY);
    expect(body.installId).toMatch(/^[A-Za-z0-9._:-]{1,128}$/);
    for (const k of FACT_REQUIRED) expect(body.facts).toHaveProperty(k);
    for (const k of Object.keys(body.facts)) expect(FACT_ALLOWED).toContain(k);
    expect(['windows', 'macos', 'linux']).toContain(body.facts.os);
    expect(body.facts.arch).toBe(process.arch);
    expect(body.facts.homeDir).toMatch(ABSOLUTE);
    expect(body.facts.agentVersion.length).toBeGreaterThan(0);
    expect(body.facts.agentVersion.length).toBeLessThanOrEqual(64);
    expect(body.defaultMemberFolder).toMatch(ABSOLUTE);
    expect(body.defaultMemberFolder.startsWith('~')).toBe(false);
    expect(body.defaultMemberFolder).toBe(path.join(os.homedir(), '.apra-fleet', 'default-member'));
  });

  it('stores the device credential without the key and reuses the install id', async () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    const first = okFetch();
    await joinMod.runJoin([KEY], { fetch: first });

    const raw = fs.readFileSync(deviceMod.HUB_CREDENTIALS_PATH, 'utf-8');
    expect(raw).not.toContain(KEY);
    const stored = JSON.parse(raw);
    const installId = JSON.parse(first.mock.calls[0][1].body).installId;
    expect(stored).toEqual({
      server: 'https://api.fleet.apralabs.com',
      workspaceId: 'ws-1',
      deviceId: 'dev-1',
      installId,
      credential: 'device-credential-jwt',
    });
    if (process.platform !== 'win32') {
      expect(fs.statSync(deviceMod.HUB_CREDENTIALS_PATH).mode & 0o777).toBe(0o600);
    }
    expect(log).toHaveBeenCalledWith('Joined workspace ws-1 as device build-box');
    expect(log.mock.calls.flat().join('\n')).not.toContain('device-credential-jwt');
    expect(process.exitCode ?? 0).toBe(0);

    const second = okFetch();
    await joinMod.runJoin([KEY], { fetch: second });
    expect(JSON.parse(second.mock.calls[0][1].body).installId).toBe(installId);
  });

  describe('the default member', () => {
    const switchOn = () => fs.writeFileSync(path.join(tmpDataDir, 'config.json'), JSON.stringify({ cloud: { deviceSync: true } }));
    async function seed(names: string[], folder: string): Promise<typeof import('../src/services/registry.js')> {
      const reg = await import('../src/services/registry.js');
      for (const n of names) reg.addAgent({ id: `id-${n}`, friendlyName: n, agentType: 'local', workFolder: folder, createdAt: new Date().toISOString() } as any);
      return reg;
    }

    it('links the local member in the default member folder to the cloud default member at join', async () => {
      switchOn();
      vi.spyOn(console, 'log').mockImplementation(() => {});
      const reg = await seed(['main'], deviceMod.defaultMemberFolder());
      await seed(['other'], path.join(tmpDataDir, 'elsewhere'));
      await joinMod.runJoin([KEY], { fetch: okFetch() });
      expect(reg.getAgent('id-main')!.cloudMember).toEqual({ id: 'm-1', deviceId: 'dev-1' });
      expect(reg.getAgent('id-other')!.cloudMember).toBeUndefined();
      expect(process.exitCode ?? 0).toBe(0);
    });

    it('two local members in the default member folder: neither is linked, said loudly; the join still succeeds', async () => {
      switchOn();
      vi.spyOn(console, 'log').mockImplementation(() => {});
      const err = vi.spyOn(console, 'error').mockImplementation(() => {});
      const reg = await seed(['a', 'b'], deviceMod.defaultMemberFolder());
      await joinMod.runJoin([KEY], { fetch: okFetch() });
      expect(reg.getAgent('id-a')!.cloudMember).toBeUndefined();
      expect(reg.getAgent('id-b')!.cloudMember).toBeUndefined();
      expect(err.mock.calls.flat().join('\n')).toContain("The workspace's default member was NOT linked: local members a, b share its folder");
      expect(process.exitCode ?? 0).toBe(0);
    });

    it('with cloud.deviceSync off the member registry is neither created nor changed, and nothing is said about linking', async () => {
      fs.writeFileSync(path.join(tmpDataDir, 'config.json'), JSON.stringify({ cloud: { deviceSync: false } }));
      const out = vi.spyOn(console, 'log').mockImplementation(() => {});
      const err = vi.spyOn(console, 'error').mockImplementation(() => {});
      const file = path.join(tmpDataDir, 'registry.json');
      await joinMod.runJoin([KEY], { fetch: okFetch() });
      expect(fs.existsSync(file)).toBe(false);
      await seed(['main'], deviceMod.defaultMemberFolder());
      const before = fs.readFileSync(file, 'utf8');
      await joinMod.runJoin([KEY], { fetch: okFetch() });
      expect(fs.readFileSync(file, 'utf8')).toBe(before);
      expect(before).not.toContain('cloudMember');
      expect([...out.mock.calls, ...err.mock.calls].flat().join('\n')).not.toMatch(/linked/i);
      expect(process.exitCode ?? 0).toBe(0);
    });

    it('no local member in that folder: nothing is written (the sync links it by folder later)', async () => {
      switchOn();
      vi.spyOn(console, 'log').mockImplementation(() => {});
      const reg = await seed(['other'], path.join(tmpDataDir, 'elsewhere'));
      await joinMod.runJoin([KEY], { fetch: okFetch() });
      expect(reg.getAgent('id-other')!.cloudMember).toBeUndefined();
    });
  });

  describe('the switch of the sync', () => {
    const config = () => path.join(tmpDataDir, 'config.json');
    const put = (v: unknown) => fs.writeFileSync(config(), typeof v === 'string' ? v : JSON.stringify(v));
    async function join(body: unknown = OK_BODY): Promise<{ out: string; beat: any }> {
      const out: string[] = [];
      vi.spyOn(console, 'log').mockImplementation((l) => { out.push(String(l)); });
      vi.spyOn(console, 'error').mockImplementation((l) => { out.push(String(l)); });
      const fetchMock = okFetch(body);
      await joinMod.runJoin([KEY], { fetch: fetchMock });
      expect(process.exitCode ?? 0).toBe(0);
      expect(fs.existsSync(deviceMod.HUB_CREDENTIALS_PATH)).toBe(true);
      return { out: out.join('\n'), beat: JSON.parse(fetchMock.mock.calls[1][1].body) };
    }

    it('no file: true is written, the keys are pinned and the first heartbeat says that the sync is on', async () => {
      const { newKey } = await import('./helpers/signed-orders.js');
      const { out, beat } = await join({ ...OK_BODY, commandKeys: [newKey().key] });
      expect(JSON.parse(fs.readFileSync(config(), 'utf-8'))).toEqual({ cloud: { deviceSync: true } });
      expect(fs.existsSync(path.join(tmpDataDir, 'cloud-command-keys.json'))).toBe(true);
      expect(beat.facts.attributes).toEqual({ beadsPrefix: '1' });
      expect(beat.facts.memberOrders.orders).toContain('addMember');
      expect(beat.problems).toBeUndefined();
      expect(out).toContain('Sync with the workspace is on.');
      expect(out).toMatch(/the local copy of each is removed once\nthe workspace has it/);
      expect(out).not.toContain('a new one');
      expect(out).toMatch(/While the workspace is locked, all of these stay on this computer/);
    });

    it('no switch in the file: the rest of the file stays; again: nothing is written', async () => {
      put({ logging: { previewChars: 5 }, cloud: { mainFolder: tmpDataDir } });
      await join();
      expect(JSON.parse(fs.readFileSync(config(), 'utf-8'))).toEqual({ logging: { previewChars: 5 }, cloud: { mainFolder: tmpDataDir, deviceSync: true } });
      const odd = '{"cloud":{"deviceSync":true}}  \n';
      put(odd);
      await join();
      expect(fs.readFileSync(config(), 'utf-8')).toBe(odd);
    });

    it('false stays false: said, with the command that switches it on', async () => {
      const text = '{"cloud":{"deviceSync":false}}';
      put(text);
      const { out, beat } = await join();
      expect(fs.readFileSync(config(), 'utf-8')).toBe(text);
      expect(out).toMatch(/Sync with the workspace is OFF[\s\S]*Only facts[\s\S]*apra-fleet cloud sync on/);
      expect(beat.problems).toEqual([{ code: 'device_sync_off' }]);
      // A server that runs may still have the sync of before.
      const running = joinMod.joinText({ state: 'off' }, true);
      expect(running).not.toContain('Only facts');
      expect(running).toMatch(/uploads nothing more[\s\S]*gets the secrets of this workspace[\s\S]*sprint and member orders[\s\S]*until: apra-fleet restart/);
    });

    it.each([
      ['damaged', '{"cloud":{"device'], ['with comments', '{ // mine\n "cloud": {} }'], ['the switch is a text', '{"cloud":{"deviceSync":"true"}}'],
    ])('%s: joined, the file is not touched, and it is said that the sync is not on', async (_what, text) => {
      put(text);
      const { out } = await join();
      expect(fs.readFileSync(config(), 'utf-8')).toBe(text);
      expect(out).toContain('Joined workspace ws-1');
      expect(out).toContain('the sync with the workspace is NOT on');
      expect(out).toContain(config());
    });

    it('write protected: joined, the file is not replaced', async (ctx) => {
      put({ logging: {} });
      fs.chmodSync(config(), 0o444);
      try {
        // root may write to it.
        if (process.getuid?.() === 0) return ctx.skip();
        const { out } = await join();
        expect(fs.readFileSync(config(), 'utf-8')).toBe('{"logging":{}}');
        expect(out).toContain('write protected');
      } finally { fs.chmodSync(config(), 0o644); }
    });

    it('a linked file is changed at its target', async (ctx) => {
      const target = path.join(tmpDataDir, 'dotfile.json');
      fs.writeFileSync(target, '{"logging":{}}');
      try { fs.symlinkSync(target, config(), 'file'); } catch { return ctx.skip(); }
      await join();
      expect(fs.lstatSync(config()).isSymbolicLink()).toBe(true);
      expect(JSON.parse(fs.readFileSync(target, 'utf-8'))).toEqual({ logging: {}, cloud: { deviceSync: true } });
    });

    it('a byte order mark, with which the server reads no setting, goes when the switch is written', async () => {
      put('\uFEFF{"cloud":{"deviceSync":true}}');
      await join();
      expect(fs.readFileSync(config(), 'utf-8').startsWith('{')).toBe(true);
    });

    it('a refused key writes nothing', async () => {
      vi.spyOn(console, 'error').mockImplementation(() => {});
      await joinMod.runJoin([KEY], { fetch: vi.fn().mockResolvedValue({ ok: false, status: 401, text: async () => '{}' }) });
      expect(fs.existsSync(config())).toBe(false);
      expect(process.exitCode).toBe(1);
    });

    it('while a server runs the member registry is left to it', async () => {
      const reg = await import('../src/services/registry.js');
      reg.addAgent({ id: 'id-main', friendlyName: 'main', agentType: 'local', workFolder: deviceMod.defaultMemberFolder(), createdAt: new Date().toISOString() } as any);
      const file = path.join(tmpDataDir, 'server.json');
      const record = JSON.stringify({ pid: process.pid, url: 'http://127.0.0.1:1/mcp' });
      fs.writeFileSync(file, record);
      const { out } = await join();
      expect(reg.getAgent('id-main')!.cloudMember).toBeUndefined();
      expect(out).toContain('No restart is needed');
      expect(fs.readFileSync(file, 'utf-8')).toBe(record);
      fs.rmSync(file);
      expect((await join()).out).toContain('apra-fleet start');
      expect(reg.getAgent('id-main')!.cloudMember).toMatchObject({ id: 'm-1' });
    });
  });

  it('explains a 401 (key wrong, used or expired), exits non-zero and stores nothing', async () => {
    const err = vi.spyOn(console, 'error').mockImplementation(() => {});
    const fetchMock = vi.fn().mockResolvedValue({ ok: false, status: 401, text: async () => '{"error":"invalid_join_token"}' });
    await joinMod.runJoin([KEY], { fetch: fetchMock });
    expect(err).toHaveBeenCalledWith(expect.stringMatching(/wrong, already used, or expired/));
    expect(process.exitCode).toBe(1);
    expect(fs.existsSync(deviceMod.HUB_CREDENTIALS_PATH)).toBe(false);
  });

  const cloudError = (status: number, code: string, message: string) =>
    vi.fn().mockResolvedValue({ ok: false, status, text: async () => JSON.stringify({ error: { code, message } }) });

  it('409 install_in_use tells the user to delete or replace the old device', async () => {
    const err = vi.spyOn(console, 'error').mockImplementation(() => {});
    await joinMod.runJoin([KEY], { fetch: cloudError(409, 'install_in_use', 'this install is already joined to a workspace') });
    const msg = err.mock.calls.flat().join('\n');
    expect(msg).toContain('install_in_use');
    expect(msg).toMatch(/Delete the old device in the cloud console \(or replace it, if it is not revoked\)/);
    expect(process.exitCode).toBe(1);
  });

  it('409 os_mismatch prints the server message, not the install_in_use advice', async () => {
    const err = vi.spyOn(console, 'error').mockImplementation(() => {});
    await joinMod.runJoin([KEY], { fetch: cloudError(409, 'os_mismatch', 'the replacement must run windows, like the device it replaces') });
    const msg = err.mock.calls.flat().join('\n');
    expect(msg).toContain('os_mismatch');
    expect(msg).toContain('the replacement must run windows');
    expect(msg).not.toMatch(/already joined/);
    expect(process.exitCode).toBe(1);
  });

  it('an unknown error code prints the code and the server message', async () => {
    const err = vi.spyOn(console, 'error').mockImplementation(() => {});
    await joinMod.runJoin([KEY], { fetch: cloudError(409, 'something_new', 'a brand new refusal') });
    const msg = err.mock.calls.flat().join('\n');
    expect(msg).toContain('409 something_new');
    expect(msg).toContain('a brand new refusal');
  });

  it('refuses a plain-http --server except for loopback hosts, making no request', async () => {
    const err = vi.spyOn(console, 'error').mockImplementation(() => {});
    const fetchMock = vi.fn();
    await joinMod.runJoin([KEY, '--server', 'http://cloud.example.com'], { fetch: fetchMock });
    expect(err.mock.calls.flat().join('\n')).toMatch(/must be an https URL/);
    expect(fetchMock).not.toHaveBeenCalled();
    expect(joinMod.parseJoinArgs([KEY, '--server', 'not a url'])).toMatch(/https URL/);
    for (const host of ['localhost:4000', '127.0.0.1:4000', '[::1]:4000']) {
      expect(joinMod.parseJoinArgs([KEY, '--server', `http://${host}`])).toEqual({ key: KEY, server: `http://${host}` });
    }
    expect(joinMod.parseJoinArgs([KEY, '--server', 'http://localhost.evil.com'])).toMatch(/https URL/);
  });

  it('strips and uppercases a lowercase hand-grouped new-format key', () => {
    expect(joinMod.parseJoinArgs(['--key', ' k7q2-pqmn 8xzr-4tuv w9ab ']))
      .toEqual({ key: 'K7Q2PQMN8XZR4TUVW9AB', server: 'https://api.fleet.apralabs.com' });
  });

  it('strips spaces and dashes from a hand-grouped new-format key', () => {
    expect(joinMod.parseJoinArgs(['--key', ' K7Q2-PQMN 8XZR-4TUV W9AB ']))
      .toEqual({ key: 'K7Q2PQMN8XZR4TUVW9AB', server: 'https://api.fleet.apralabs.com' });
  });

  it('only trims a key that is not a new-format key, so a legacy fjt_ key keeps its dashes', () => {
    expect(joinMod.parseJoinArgs(['--key', ' fjt_a-b-c123 ']))
      .toEqual({ key: 'fjt_a-b-c123', server: 'https://api.fleet.apralabs.com' });
  });

  it('refuses a --server with credentials, a query or a fragment', () => {
    for (const s of ['https://u:p@x.example.com', 'https://u@x.example.com', 'https://x.example.com/?a=1', 'https://x.example.com/#f', 'https://x.example.com?']) {
      expect(joinMod.parseJoinArgs([KEY, '--server', s])).toMatch(/must not contain credentials, a query or a fragment/);
    }
  });

  it('fails loudly with the recovery step when the credential cannot be stored after a 200', async () => {
    vi.spyOn(console, 'log').mockImplementation(() => {});
    const err = vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.spyOn(fs, 'renameSync').mockImplementation(() => { throw new Error('EACCES'); });
    await joinMod.runJoin([KEY], { fetch: okFetch() });
    const msg = err.mock.calls.flat().join('\n');
    expect(msg).toMatch(/key is spent/);
    expect(msg).toMatch(/replace the device/);
    expect(msg).toContain('EACCES');
    expect(process.exitCode).toBe(1);
  });

  it('shows the server message on a 400', async () => {
    const err = vi.spyOn(console, 'error').mockImplementation(() => {});
    const fetchMock = vi.fn().mockResolvedValue({ ok: false, status: 400, text: async () => '{"error":"invalid_request","message":"facts.x: unrecognized"}' });
    await joinMod.runJoin([KEY], { fetch: fetchMock });
    expect(err).toHaveBeenCalledWith(expect.stringContaining('facts.x: unrecognized'));
    expect(process.exitCode).toBe(1);
  });

  it('reports a network failure and exits non-zero', async () => {
    const err = vi.spyOn(console, 'error').mockImplementation(() => {});
    const fetchMock = vi.fn().mockRejectedValue(new Error('ECONNREFUSED'));
    await joinMod.runJoin([KEY], { fetch: fetchMock });
    expect(err).toHaveBeenCalledWith(expect.stringContaining('Could not reach https://api.fleet.apralabs.com'));
    expect(process.exitCode).toBe(1);
    expect(fs.existsSync(deviceMod.HUB_CREDENTIALS_PATH)).toBe(false);
  });
});

describe('device credential storage', () => {
  const CREDS = { server: 'https://x.example.com', workspaceId: 'w', deviceId: 'd', installId: 'i', credential: 'c' };

  it('on Windows restricts the credential file to its owner with icacls', () => {
    const execFile = vi.fn();
    deviceMod.writeDeviceCredentials(CREDS, { platform: 'win32', execFile, windowsUser: 'HOST\\me' });
    const targets = execFile.mock.calls.map((c) => c[1][0]);
    expect(execFile.mock.calls.every((c) => c[0] === 'icacls')).toBe(true);
    expect(targets).toContain(deviceMod.HUB_CREDENTIALS_PATH);
    expect(execFile.mock.calls[0][1]).toEqual(expect.arrayContaining(['/inheritance:r', '/grant:r', 'HOST\\me:F']));
    expect(deviceMod.readDeviceCredentials()).toEqual(CREDS);
  });

  it('fails loudly and leaves no credential file when restricting it fails', () => {
    const execFile = vi.fn(() => { throw new Error('icacls exploded'); });
    expect(() => deviceMod.writeDeviceCredentials(CREDS, { platform: 'win32', execFile, windowsUser: 'HOST\\me' }))
      .toThrow(/could not restrict.*icacls exploded/);
    expect(fs.existsSync(deviceMod.HUB_CREDENTIALS_PATH)).toBe(false);
    expect(fs.readdirSync(tmpDataDir).filter((f) => f.endsWith('.tmp'))).toEqual([]);
  });

  it('removes the renamed credential file when the second restriction fails', () => {
    let calls = 0;
    const execFile = vi.fn(() => { if (++calls === 2) throw new Error('second icacls failed'); });
    expect(() => deviceMod.writeDeviceCredentials(CREDS, { platform: 'win32', execFile, windowsUser: 'HOST\\me' }))
      .toThrow(/second icacls failed/);
    expect(calls).toBe(2);
    expect(fs.existsSync(deviceMod.HUB_CREDENTIALS_PATH)).toBe(false);
  });

  it('replaces an existing file through a temp file, never rewriting it in place', () => {
    fs.writeFileSync(deviceMod.HUB_CREDENTIALS_PATH, '{"old":true}', { mode: 0o644 });
    const writeSpy = vi.spyOn(fs, 'writeFileSync');
    const renameSpy = vi.spyOn(fs, 'renameSync');
    deviceMod.writeDeviceCredentials(CREDS);
    expect(writeSpy.mock.calls.every((c) => String(c[0]) !== deviceMod.HUB_CREDENTIALS_PATH)).toBe(true);
    expect(renameSpy).toHaveBeenCalledTimes(1);
    const [from, to] = renameSpy.mock.calls[0];
    expect(String(from)).toMatch(/\.tmp$/);
    expect(String(from).startsWith(deviceMod.HUB_CREDENTIALS_PATH)).toBe(true);
    expect(String(to)).toBe(deviceMod.HUB_CREDENTIALS_PATH);
    expect(deviceMod.readDeviceCredentials()).toEqual(CREDS);
    if (process.platform !== 'win32') {
      expect(fs.statSync(deviceMod.HUB_CREDENTIALS_PATH).mode & 0o777).toBe(0o600);
    }
  });

  it('on a joined device, logs once when the credential file exists but does not parse; stays silent when absent', () => {
    const err = vi.spyOn(console, 'error').mockImplementation(() => {});
    deviceMod.getOrCreateInstallId();
    expect(deviceMod.readDeviceCredentials()).toBeNull();
    expect(err).not.toHaveBeenCalled();
    fs.writeFileSync(deviceMod.HUB_CREDENTIALS_PATH, '{not json');
    expect(deviceMod.readDeviceCredentials()).toBeNull();
    expect(deviceMod.readDeviceCredentials()).toBeNull();
    expect(err).toHaveBeenCalledTimes(1);
    expect(err.mock.calls[0][0]).toMatch(/could not be read/);
  });

  it('on a device that never joined, a leftover credential file of any unexpected shape stays silent', () => {
    const err = vi.spyOn(console, 'error').mockImplementation(() => {});
    expect(fs.existsSync(deviceMod.INSTALL_ID_PATH)).toBe(false);
    for (const content of ['{not json', '', '[]', 'null', JSON.stringify({ server: 's', workspaceId: 'w' }), JSON.stringify({ ...CREDS, credential: 7 })]) {
      fs.writeFileSync(deviceMod.HUB_CREDENTIALS_PATH, content);
      expect(deviceMod.readDeviceCredentials()).toBeNull();
    }
    expect(err).not.toHaveBeenCalled();
    // Reading never marks the device joined.
    expect(fs.existsSync(deviceMod.INSTALL_ID_PATH)).toBe(false);
  });

  it('a device that joins after a silent read still gets the warning', () => {
    const err = vi.spyOn(console, 'error').mockImplementation(() => {});
    fs.writeFileSync(deviceMod.HUB_CREDENTIALS_PATH, '{not json');
    expect(deviceMod.readDeviceCredentials()).toBeNull();
    expect(err).not.toHaveBeenCalled();
    deviceMod.getOrCreateInstallId();
    expect(deviceMod.readDeviceCredentials()).toBeNull();
    expect(err).toHaveBeenCalledTimes(1);
  });

  it('does not warn for a credential file of the retired join flow', () => {
    const err = vi.spyOn(console, 'error').mockImplementation(() => {});
    fs.writeFileSync(deviceMod.HUB_CREDENTIALS_PATH, JSON.stringify({ hubUrl: 'h', machineId: 'm', workspaceId: 'w', jwt: 'j' }));
    expect(deviceMod.readDeviceCredentials()).toBeNull();
    expect(err).not.toHaveBeenCalled();
  });
});

describe('apra-fleet join: command-signing keys', () => {
  const golden = JSON.parse(fs.readFileSync(path.join(__dirname, 'fixtures', 'command-signing-v1.json'), 'utf-8'));
  const keysFile = () => path.join(tmpDataDir, 'cloud-command-keys.json');
  const withKeys = { ...OK_BODY, commandKeys: [golden.key] };

  it('pins the join reply keys, bound to the device, when cloud.deviceSync is on', async () => {
    fs.writeFileSync(path.join(tmpDataDir, 'config.json'), JSON.stringify({ cloud: { deviceSync: true } }));
    vi.spyOn(console, 'log').mockImplementation(() => {});
    await joinMod.runJoin([KEY], { fetch: okFetch(withKeys) });
    expect(process.exitCode).toBe(0);
    const stored = JSON.parse(fs.readFileSync(keysFile(), 'utf-8'));
    expect(stored).toMatchObject({ workspaceId: 'ws-1', deviceId: 'dev-1', source: 'join', keys: [golden.key] });
    expect(fs.readFileSync(deviceMod.HUB_CREDENTIALS_PATH, 'utf-8')).not.toContain('commandKeys');
  });

  it('captures and stores nothing with cloud.deviceSync off', async () => {
    fs.writeFileSync(path.join(tmpDataDir, 'config.json'), JSON.stringify({ cloud: { deviceSync: false } }));
    vi.spyOn(console, 'log').mockImplementation(() => {});
    await joinMod.runJoin([KEY], { fetch: okFetch(withKeys) });
    expect(process.exitCode).toBe(0);
    expect(fs.existsSync(keysFile())).toBe(false);
  });
});
