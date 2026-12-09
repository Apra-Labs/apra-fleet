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

const KEY = 'K7Q2-PLMN-8XZR-4TUV-W9AB';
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
    expect(joinMod.parseJoinArgs([KEY, '--server', 'ftp://x'])).toMatch(/http\(s\) URL/);
  });
});

describe('apra-fleet join --key', () => {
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

    expect(fetchMock).toHaveBeenCalledTimes(1);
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

  it('explains a 401 (key wrong, used or expired), exits non-zero and stores nothing', async () => {
    const err = vi.spyOn(console, 'error').mockImplementation(() => {});
    const fetchMock = vi.fn().mockResolvedValue({ ok: false, status: 401, text: async () => '{"error":"invalid_join_token"}' });
    await joinMod.runJoin([KEY], { fetch: fetchMock });
    expect(err).toHaveBeenCalledWith(expect.stringMatching(/wrong, already used, or expired/));
    expect(process.exitCode).toBe(1);
    expect(fs.existsSync(deviceMod.HUB_CREDENTIALS_PATH)).toBe(false);
  });

  it('explains a 409 (install already joined)', async () => {
    const err = vi.spyOn(console, 'error').mockImplementation(() => {});
    const fetchMock = vi.fn().mockResolvedValue({ ok: false, status: 409, text: async () => '' });
    await joinMod.runJoin([KEY], { fetch: fetchMock });
    expect(err).toHaveBeenCalledWith(expect.stringContaining('already joined'));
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
