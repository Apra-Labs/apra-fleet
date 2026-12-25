/**
 * The sprint views with the real wiring of the server (realCloudSecretSyncDeps),
 * a real supervisor record on disk and a real loopback server as supervisor.
 * Without the cloud, or with cloud.deviceSync off, nothing asks that supervisor.
 */
import fs from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import path from 'node:path';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { FLEET_DIR } from '../src/paths.js';
import { startCloudServices } from '../src/services/cloud-startup.js';
import { writeDeviceCredentials } from '../src/services/cloud-device.js';
import { INSTALL_ID_PATH } from '../src/services/cloud-joined.js';
import { realCloudSecretSyncDeps } from '../src/services/cloud-secret-sync.js';
import { cloudSprintStatePath } from '../src/services/cloud-sprint-sync.js';
import { _resetCache } from '../src/services/user-config.js';
import { listRow, sampleRun } from './helpers/sprint-run.js';

const CREDS = { server: 'https://cloud.invalid', workspaceId: 'ws1', deviceId: 'dev-1', installId: 'i', credential: 'fc_test' };
const CONFIG = path.join(FLEET_DIR, 'config.json');
let supervisor: http.Server;
let asked: string[];
let cloudAsked: string[];
let stateBefore: string | undefined;

beforeEach(async () => {
  asked = []; cloudAsked = [];
  supervisor = http.createServer((req, res) => {
    asked.push(`${req.method} ${req.url}`);
    const body = req.url === '/api/sprints' ? { sprints: [listRow({ port: null })] } : { state: sampleRun() };
    res.setHeader('Content-Type', 'application/json');
    res.end(JSON.stringify(body));
  });
  await new Promise<void>((done) => supervisor.listen(0, '127.0.0.1', done));
  stateBefore = process.env.FLEET_SE_DATA_DIR;
  process.env.FLEET_SE_DATA_DIR = path.join(FLEET_DIR, 'se');
  fs.mkdirSync(process.env.FLEET_SE_DATA_DIR, { recursive: true });
  fs.writeFileSync(path.join(process.env.FLEET_SE_DATA_DIR, 'supervisor.json'), JSON.stringify({ pid: process.pid, port: (supervisor.address() as AddressInfo).port, updatedAt: new Date().toISOString(), intervalMs: 60_000 }));
  // Everything but loopback is answered here; no test reaches a network.
  const real = globalThis.fetch;
  vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
    const url = String(input);
    if (url.startsWith('http://127.0.0.1:')) return real(input, init);
    cloudAsked.push(`${init?.method ?? 'GET'} ${new URL(url).pathname}`);
    if (url.endsWith('/device/beads')) return new Response(JSON.stringify({ beadsSeq: 1, projects: [{ projectId: 'proj-shop', generation: 1, prefix: 'shop', beadsRepositoryId: 'repo-1', siblingPrefixes: [], refreshSeq: 0, setup: null }] }));
    if (url.endsWith('/bootstrap')) return new Response(JSON.stringify({ repositories: [{ id: 'repo-1', url: 'https://git.example/acme/shop-beads' }] }));
    return new Response('{}', { status: 503 });
  });
});
afterEach(async () => {
  vi.restoreAllMocks();
  if (stateBefore === undefined) delete process.env.FLEET_SE_DATA_DIR; else process.env.FLEET_SE_DATA_DIR = stateBefore;
  for (const f of [CONFIG, INSTALL_ID_PATH, path.join(FLEET_DIR, 'device-credentials.json'), cloudSprintStatePath(), path.join(FLEET_DIR, 'se')]) fs.rmSync(f, { recursive: true, force: true });
  _resetCache();
  supervisor.closeAllConnections();
  await new Promise((done) => supervisor.close(done));
});

const join = () => { writeDeviceCredentials(CREDS); fs.writeFileSync(INSTALL_ID_PATH, 'i'); };
const config = (cloud: object) => { fs.mkdirSync(FLEET_DIR, { recursive: true }); fs.writeFileSync(CONFIG, JSON.stringify({ cloud })); _resetCache(); };

describe('sprint views in the server', () => {
  it.each([
    ['not joined', () => {}],
    ['not joined, cloud.deviceSync on', () => config({ deviceSync: true })],
    ['joined, cloud.deviceSync off', () => { join(); config({ deviceSync: false }); }],
    ['joined, cloud.deviceSync not set', () => join()],
  ])('%s: a running supervisor is not asked, no file is written, nothing is logged about sprints', async (_n, setup) => {
    setup();
    const logs: string[] = [];
    const handle = await startCloudServices((m) => logs.push(m));
    await new Promise((done) => setTimeout(done, 400));
    handle.stop();
    expect(asked).toEqual([]);
    expect(cloudAsked.filter((c) => /beads|sprints/.test(c))).toEqual([]);
    expect(fs.existsSync(cloudSprintStatePath())).toBe(false);
    expect(logs.filter((l) => l.includes('sprint'))).toEqual([]);
  });

  it('joined with cloud.deviceSync on: the same supervisor is read (GET only) and the sprint is offered to the cloud', async () => {
    join();
    config({ deviceSync: true });
    const beads = realCloudSecretSyncDeps(() => {}, undefined, { complete: true }).beads!;
    try {
      beads.detect();
      await vi.waitFor(() => expect(cloudAsked.some((c) => /^POST \/v1\/ws\/ws1\/device\/projects\/proj-shop\/sprints\/.+\/upload-link$/.test(c))).toBe(true), { timeout: 20_000, interval: 50 });
      expect(asked).toEqual(['GET /api/sprints', 'GET /api/sprints/shop-1-abc123']);
    } finally {
      beads.stop();
    }
  });
});
