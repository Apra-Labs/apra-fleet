/**
 * The sprint orders with the real wiring of the server (startCloudServices and
 * the real heartbeat). Without the cloud, or with cloud.deviceSync off, a
 * cloud that offers an order is never asked for it, nothing is written and
 * nothing is said. The case with both on shows that the others prove something.
 */
import fs from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { FLEET_DIR } from '../src/paths.js';
import { startCloudServices } from '../src/services/cloud-startup.js';
import { HUB_CREDENTIALS_PATH, writeDeviceCredentials } from '../src/services/cloud-device.js';
import { commandKeysPath, commandNoncesPath } from '../src/services/cloud-command-state.js';
import { INSTALL_ID_PATH } from '../src/services/cloud-joined.js';
import { cloudOrderLogPath } from '../src/services/cloud-order-log.js';
import type { CloudOrders } from '../src/services/cloud-orders.js';
import { lazyOrders } from '../src/services/cloud-secret-sync.js';
import { _resetCache } from '../src/services/user-config.js';
import { DEV, PROJ, WS, newKey, signedOrder } from './helpers/signed-orders.js';

const CREDS = { server: 'https://cloud.invalid', workspaceId: WS, deviceId: DEV, installId: 'i', credential: 'fc_test' };
const CONFIG = path.join(FLEET_DIR, 'config.json');
let asked: string[];
let beats: any[];
let answers: any[];
let ordersSeq: number | undefined;
/** The order ended: the cloud lists it no longer. */
let ended: boolean;

beforeEach(() => {
  asked = []; beats = []; answers = []; ordersSeq = 1; ended = false;
  const k = newKey();
  const order = signedOrder(k, 'startSprint', Date.now());
  vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
    const what = `${init?.method ?? 'GET'} ${new URL(String(input)).pathname.replace(`/v1/ws/${WS}`, '')}`;
    asked.push(what);
    if (what === 'POST /device/heartbeat') { beats.push(JSON.parse(String(init!.body))); return Response.json({ serverTime: 1, changeSeq: 1, ...(ordersSeq === undefined ? {} : { ordersSeq }), channels: { v: 1, rev: 1, pingIntervalSec: 300, hint: [{ kind: 'heartbeat' }] } }); }
    if (what === 'GET /device/orders') return Response.json({ ordersSeq: 1, orders: ended ? [] : [order], more: false });
    if (what === 'GET /bootstrap') return Response.json({ commandKeys: [k.key], members: [{ id: 'm', deviceId: DEV }], projects: [{ id: PROJ, supervisor: { memberId: 'm', generation: 3 } }] });
    if (what.endsWith('/outcome')) { const said = JSON.parse(String(init!.body)); answers.push(said); ended ||= said.state !== 'received'; return Response.json({}); }
    return new Response('{}', { status: 503 });
  });
});
afterEach(() => {
  vi.restoreAllMocks();
  for (const f of [CONFIG, INSTALL_ID_PATH, HUB_CREDENTIALS_PATH, cloudOrderLogPath(), commandKeysPath(), commandNoncesPath()]) fs.rmSync(f, { recursive: true, force: true });
  _resetCache();
});

const join = () => { writeDeviceCredentials(CREDS); fs.writeFileSync(INSTALL_ID_PATH, 'i'); };
const config = (cloud: object) => { fs.mkdirSync(FLEET_DIR, { recursive: true }); fs.writeFileSync(CONFIG, JSON.stringify({ cloud })); _resetCache(); };
const listing = () => (fs.existsSync(FLEET_DIR) ? fs.readdirSync(FLEET_DIR).sort() : []);

describe('sprint orders in the server', () => {
  it.each([
    ['not joined', () => {}],
    ['not joined, cloud.deviceSync on', () => config({ deviceSync: true })],
    ['joined, cloud.deviceSync off', () => { join(); config({ deviceSync: false }); }],
    ['joined, cloud.deviceSync not set', () => join()],
  ])('%s: no order is asked for, no file appears, nothing is said about orders', async (name, setup) => {
    setup();
    const before = listing();
    const logs: string[] = [];
    const intervals = vi.spyOn(globalThis, 'setInterval');
    const handle = await startCloudServices((m) => logs.push(m));
    await new Promise((done) => setTimeout(done, 300));
    handle.stop();
    const joined = name.startsWith('joined');
    // The heartbeat of a joined device is all there is.
    expect(asked).toEqual(joined ? ['POST /device/heartbeat'] : []);
    // A joined computer says that it takes none, and why.
    for (const b of beats) expect([b.facts.supervisors, b.problems]).toEqual([[], [{ code: 'device_sync_off' }]]);
    expect(intervals).toHaveBeenCalledTimes(1);
    expect(listing()).toEqual(before);
    expect(logs).toEqual(joined ? [expect.stringMatching(/^cloud heartbeat: connected/)] : []);
  });

  it('joined with cloud.deviceSync on: it is carried out as far as this computer can, and the heartbeat says of no order that this device takes it', async () => {
    join();
    config({ deviceSync: true });
    const logs: string[] = [];
    const handle = await startCloudServices((m) => logs.push(m));
    try {
      // Its end, and the beat that tells what changed by it.
      await vi.waitFor(() => { expect(ended).toBe(true); expect(beats.at(-1).problems).toEqual([expect.objectContaining({ code: 'supervisor_off' })]); }, { timeout: 20_000, interval: 20 });
      expect(answers).toEqual([{ state: 'received' }, expect.objectContaining({ state: 'refused', code: 'member_not_linked' })]);
      expect(fs.existsSync(path.join(path.dirname(cloudOrderLogPath()), 'cloud-order-work.json'))).toBe(false);
      expect(fs.existsSync(cloudOrderLogPath())).toBe(true);
      // Nothing is said before the first look; after it, that no supervisor runs here.
      expect([beats[0].facts, beats[0].problems]).toEqual([expect.not.objectContaining({ supervisors: expect.anything() }), undefined]);
      for (const b of beats) {
        expect(b.facts?.supervisors ?? []).toEqual([]);
        // Member orders are another thing: exactly this, and no main folder is set here.
        if (b.facts) expect(b.facts.memberOrders).toEqual({ orders: ['addMember', 'removeMember'] });
        const { memberOrders: _m, ...facts } = b.facts ?? {};
        expect(JSON.stringify({ ...b, facts })).not.toMatch(/orders|startSprint|stopSprint/i);
      }
      expect(asked.filter((a) => a.includes('claim'))).toEqual([]);
      expect(asked.filter((a) => a === 'GET /device/orders')).toHaveLength(1);
    } finally { handle.stop(); }
  });

  it('a cloud that knows no orders is not asked for any', async () => {
    join();
    config({ deviceSync: true });
    ordersSeq = undefined;
    const handle = await startCloudServices(() => {});
    await new Promise((done) => setTimeout(done, 300));
    handle.stop();
    expect(asked).toContain('POST /device/heartbeat');
    expect(asked).not.toContain('GET /device/orders');
    expect(fs.existsSync(cloudOrderLogPath())).toBe(false);
  });
});

describe('a module of the orders that does not load', () => {
  it('costs the orders only: one line, no throw, no second try; before the first marker nothing is loaded', async () => {
    let loads = 0;
    const logs: string[] = [];
    const orders = lazyOrders(async () => { loads++; throw new Error('boom'); }, (m) => logs.push(m));
    expect(loads).toBe(0);
    for (let i = 0; i < 5; i++) { orders.marker(i); await orders.idle(); }
    expect([loads, logs.length]).toEqual([1, 1]);
    expect(logs[0]).toMatch(/could not load \(boom\).*Secrets, backlog snapshots and sprint views are not affected/);
    orders.stop();
  });
  it('hands over who wants to know of a change', async () => {
    let tell: (() => void) | undefined;
    const real = { marker: () => {}, stop: () => {}, idle: async () => {}, subscribe: (fn: () => void) => { tell = fn; } } as unknown as CloudOrders;
    const orders = lazyOrders(async () => real, () => {});
    let told = 0;
    orders.subscribe!(() => { told++; });
    orders.marker(1); await orders.idle();
    tell!();
    expect(told).toBe(1);
  });
  it('hands over the newest marker that came while it loaded, and nothing after a stop', async () => {
    const got: unknown[] = [];
    let ready!: () => void;
    const gate = new Promise<void>((r) => { ready = r; });
    let stops = 0;
    const real = { marker: (v: unknown) => { got.push(v); }, stop: () => { stops++; }, idle: async () => {} };
    const a = lazyOrders(async () => { await gate; return real; }, () => {});
    const b = lazyOrders(async () => { await gate; return real; }, () => {});
    a.marker(1); a.marker(2); b.marker(9); b.stop();
    ready();
    await a.idle(); await b.idle();
    a.marker(3); b.marker(10);
    expect([got, stops]).toEqual([[2, 3], 1]);
  });
});
