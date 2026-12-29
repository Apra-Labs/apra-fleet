import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { ORDERS_TAKEN, RETRY_AFTER_MAX_MS, RETRY_MAX_MS, createCloudOrders, type CloudOrders, type CloudOrdersDeps } from '../src/services/cloud-orders.js';
import { OrderLog, type OrderLogEntry, type OrderState } from '../src/services/cloud-order-log.js';
import { captureCommandKeys, commandKeysPath } from '../src/services/cloud-command-state.js';
import type { DeviceCredentials } from '../src/services/cloud-joined.js';
import { DEV, PROJ, WS, newKey, signedOrder, startArgs, stopArgs, type Listed } from './helpers/signed-orders.js';

const T = 1766016000000;
const MIN = 60_000;
const key = newKey();
const CREDS: DeviceCredentials = { server: 'https://cloud.invalid', workspaceId: WS, deviceId: DEV, installId: 'i', credential: 'fc_secret_credential' };

let dir: string;
let clock: number;
let creds: DeviceCredentials;
let lines: string[];
let cloud: FakeCloud;
let device: CloudOrders;
let all: CloudOrders[];

/** The device routes of the contract, with its rules for an outcome. */
class FakeCloud {
  seq = 1;
  generation = 3;
  supervisorDevice = DEV;
  more = false;
  keys: unknown[] = [key.key];
  orders = new Map<string, Listed & { end?: string; error?: unknown; waiting?: string }>();
  requests: string[] = [];
  reports: { orderId: string; body: any }[] = [];
  /** Takes the next request (or not) before the rules do. */
  faults: ((what: string) => Response | 'drop' | 'drop-after' | undefined)[] = [];

  give(o: Listed): Listed { this.orders.set(o.orderId, { ...o }); this.seq++; return o; }
  state = (o: Listed): string => { const x = this.orders.get(o.orderId)!; return x.end ?? (x.waiting ? `${x.state}:${x.waiting}` : x.state); };

  fetch: typeof fetch = async (input, init) => {
    const url = new URL(String(input));
    expect((init!.headers as Record<string, string>).Authorization).toBe(`Bearer ${creds.credential}`);
    expect(init!.redirect).toBe('error');
    const what = `${init!.method} ${url.pathname.replace(`/v1/ws/${WS}`, '')}`;
    this.requests.push(what);
    let after = false;
    for (const f of [...this.faults]) {
      const r = f(what);
      if (r === undefined) continue;
      if (r === 'drop') throw new Error('network');
      if (r === 'drop-after') { after = true; break; }
      return r;
    }
    const answer = this.answer(what, init!.body === undefined ? undefined : JSON.parse(String(init!.body)));
    if (after) throw new Error('network');
    return answer;
  };
  private answer(what: string, body: any): Response {
    if (what === 'GET /device/orders') {
      const open = [...this.orders.values()].filter((o) => !o.end).sort((a, b) => Number(b.payload.body.cmd === 'stopSprint') - Number(a.payload.body.cmd === 'stopSprint'));
      return json(200, { ordersSeq: this.seq, orders: open.map(({ orderId, projectId, state, payload }) => ({ orderId, projectId, state, payload })), more: this.more });
    }
    if (what === 'GET /bootstrap') {
      return json(200, { commandKeys: this.keys, members: [{ id: 'mem-sup', deviceId: this.supervisorDevice }, { id: 'mem-x', deviceId: 'dev-9' }], projects: [{ id: PROJ, supervisor: { memberId: 'mem-sup', generation: this.generation } }, { id: 'other', supervisor: { memberId: 'mem-x', generation: 1 } }, { id: 'none' }] });
    }
    const m = /^POST \/device\/projects\/([^/]+)\/orders\/([^/]+)\/outcome$/.exec(what);
    if (!m) return json(404, { error: { code: 'not_found' } });
    const o = this.orders.get(m[2]);
    if (!o || o.projectId !== m[1]) return json(404, { error: { code: 'not_found' } });
    this.reports.push({ orderId: m[2], body });
    if (o.end) return o.end === body.state ? json(200, {}) : json(409, { error: { code: o.end === 'replaced' ? 'order.replaced' : 'order.closed' } });
    if (body.state === 'received') { o.state = 'received'; o.waiting = body.waiting?.code; } else { o.end = body.state; o.error = body.code; }
    return json(200, {});
  }
}
const json = (status: number, body: unknown, headers: Record<string, string> = {}) => new Response(JSON.stringify(body), { status, headers });
const refusal = (status: number, code?: string, extra: object = {}) => json(status, code ? { error: { code, message: 'm', ...extra } } : {});

const boot = (over: Partial<CloudOrdersDeps> = {}): CloudOrders => {
  device?.stop();
  device = createCloudOrders({ fetch: cloud.fetch, readCredentials: () => creds, log: (m) => lines.push(m), now: () => clock, monotonic: () => clock, random: () => 1, dir, syncOn: () => true, ...over });
  all.push(device);
  return device;
};
/** One ping, `after` ms later. Returns the requests it made. */
async function ping(after = MIN, d = device): Promise<string[]> {
  clock += after;
  const from = cloud.requests.length;
  d.marker(cloud.seq);
  await d.idle();
  return cloud.requests.slice(from);
}
const log = () => new OrderLog(creds, { file: path.join(dir, 'cloud-orders.json'), now: () => clock });
const start = (over: Record<string, unknown> = {}) => signedOrder(key, 'startSprint', T, over);
const stop = (over: Record<string, unknown> = {}) => signedOrder(key, 'stopSprint', T, over);
const outcome = (o: Listed) => `POST /device/projects/${o.projectId}/orders/${o.orderId}/outcome`;
const FETCH = 'GET /device/orders';
const BOOT = 'GET /bootstrap';

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'orders-'));
  clock = T; creds = { ...CREDS }; lines = []; cloud = new FakeCloud(); all = [];
  boot();
});
afterEach(() => { for (const d of all) d.stop(); fs.rmSync(dir, { recursive: true, force: true }); });

describe('an order that arrives although this version takes none', () => {
  it('with nothing that can carry one out, none is taken', () => { expect(ORDERS_TAKEN).toEqual(['startSprint', 'stopSprint']); expect(device.heartbeat()).toEqual({}); });

  it('a start: refused with a reason, once, so that its run does not wait; never claimed, received or applied', async () => {
    const o = cloud.give(start());
    expect(await ping()).toEqual([FETCH, BOOT, outcome(o)]);
    expect(cloud.reports).toEqual([{ orderId: o.orderId, body: { state: 'refused', code: 'start_not_supported', message: expect.stringContaining('does not start sprints from the cloud') } }]);
    expect(log().get(o.orderId)).toMatchObject({ state: 'refused', reported: true, runId: 'run-1' });
    expect(await ping()).toEqual([]);
    expect(cloud.requests.filter((r) => r.includes('claim'))).toEqual([]);
  });

  it('a stop: stays open with a reason, told once; never applied', async () => {
    const o = cloud.give(stop());
    expect(await ping()).toEqual([FETCH, BOOT, outcome(o)]);
    expect(cloud.state(o)).toBe('received:stop_not_supported');
    // An open order is asked for at every ping, and nothing is said twice.
    for (let i = 0; i < 5; i++) expect(await ping()).toEqual([FETCH]);
    boot();
    expect(await ping()).toEqual([FETCH, BOOT]);
    expect(cloud.reports).toHaveLength(1);
    expect(log().get(o.orderId)!.nonceUsedAt).toBeUndefined();
  });

  it.each<OrderState>(['claiming', 'claimed', 'applying'])('a start another version left as %s: not touched, nothing is reported', async (state) => {
    const o = start();
    const steps: OrderState[] = ['received', 'claiming', 'claimed', 'applying'];
    for (const s of steps.slice(0, steps.indexOf(state) + 1)) log().put({ ...(log().get(o.orderId) ?? { orderId: o.orderId, projectId: PROJ, cmd: 'startSprint', runId: 'run-1', orderNo: 1, nonce: 'n', reported: false, receivedAt: T }), state: s } as OrderLogEntry);
    const file = fs.readFileSync(path.join(dir, 'cloud-orders.json'), 'utf8');
    cloud.give(o);
    expect(await ping()).toEqual([FETCH]);
    expect(await ping()).toEqual([FETCH]);
    expect(fs.readFileSync(path.join(dir, 'cloud-orders.json'), 'utf8')).toBe(file);
    expect(lines.filter((l) => l.includes(`left it as ${state}`))).toHaveLength(1);
  });

  it('a damaged log: a start from before it is not refused as if nothing had happened, it waits with the reason', async () => {
    fs.writeFileSync(path.join(dir, 'cloud-orders.json'), '{');
    const before = cloud.give(start());
    clock += MIN;
    const later = cloud.give(signedOrder(key, 'startSprint', T + 30 * MIN, { args: startArgs({ runId: 'run-2' }) }));
    await ping(MIN);
    expect(cloud.state(before)).toBe('received:order_log_lost');
    await ping(31 * MIN);
    expect(cloud.state(later)).toBe('refused');
  });
});

describe('a device that takes orders (the ability on, only here)', () => {
  beforeEach(() => { boot({ taken: ['startSprint', 'stopSprint'] }); });

  it('received is written, then told, once; both issuers; the stop first', async () => {
    const a = cloud.give(start());
    const b = cloud.give(start({ issuedBy: { type: 'device', deviceId: 'dev-7' }, args: startArgs({ runId: 'run-2' }) }));
    const s = cloud.give(stop({ args: stopArgs({ runId: 'run-3' }) }));
    expect(await ping()).toEqual([FETCH, BOOT, outcome(s), outcome(a), outcome(b)]);
    expect(cloud.reports.map((r) => r.body)).toEqual([{ state: 'received' }, { state: 'received' }, { state: 'received' }]);
    expect(await ping()).toEqual([FETCH]);
    expect(log().all().map((e) => [e.state, e.receivedTold, e.nonceUsedAt])).toEqual(Array(3).fill(['received', true, undefined]));
    expect(lines.some((l) => l.includes('given by device dev-7'))).toBe(true);
  });

  it('a start of a run that was stopped, whatever its number, and a second start of one run, are refused from the log', async () => {
    const applied = (o: Listed, over: object) => { const e = { orderId: o.orderId, projectId: PROJ, nonce: String(o.payload.body.nonce), reported: true, receivedAt: T, ...over } as OrderLogEntry; for (const state of ['received', 'applying', 'applied'] as const) log().put({ ...e, state }); };
    applied(stop(), { cmd: 'stopSprint', runId: 'run-1', orderNo: 2 });
    applied(start(), { cmd: 'startSprint', runId: 'run-2', orderNo: 1 });
    const a = cloud.give(start());
    const b = cloud.give(start({ args: startArgs({ runId: 'run-2', orderNo: 3 }) }));
    const c = cloud.give(start({ args: startArgs({ runId: 'run-1', orderNo: 3 }) }));
    await ping();
    expect([a, b, c].map((o) => cloud.orders.get(o.orderId)!.error)).toEqual(['stopped', 'already_started', 'stopped']);
  });

  it('the nonce of an applied order under another order id is a replay', async () => {
    const e = { orderId: '0'.repeat(26), projectId: PROJ, nonce: 'used', cmd: 'stopSprint', runId: 'r', orderNo: 1, reported: true, receivedAt: T };
    for (const state of ['received', 'applying', 'applied'] as const) log().put({ ...e, state });
    const o = cloud.give(start({ nonce: 'used' }));
    await ping();
    expect(cloud.orders.get(o.orderId)!.error).toBe('replay');
  });
});

describe('when it asks', () => {
  it('after a restart, when the marker differs (also lower), and not otherwise', async () => {
    expect(await ping()).toEqual([FETCH]);
    for (let i = 0; i < 10; i++) expect(await ping()).toEqual([]);
    cloud.seq = 9; expect(await ping()).toEqual([FETCH]);
    cloud.seq = 4; expect(await ping()).toEqual([FETCH]);
    boot(); expect(await ping()).toEqual([FETCH]);
    // Nothing was ordered: no file of any kind.
    expect(fs.readdirSync(dir)).toEqual([]);
    expect(lines).toEqual([]);
  });
  it('again at the next ping while the last answer had more', async () => {
    cloud.more = true;
    expect(await ping()).toEqual([FETCH]);
    expect(await ping()).toEqual([FETCH]);
    cloud.more = false;
    expect([await ping(), await ping()]).toEqual([[FETCH], []]);
  });
  it.each([undefined, null, 'x', -1, 1.5, NaN, {}])('no marker (%s), or no join: nothing is asked', async (v) => {
    device.marker(v); await device.idle();
    creds = null as never; device.marker(1); await device.idle();
    expect(cloud.requests).toEqual([]);
  });
  it('one round at a time; markers that come meanwhile cause one more look at the end', async () => {
    let inFlight = 0; let most = 0;
    const slow = boot({ fetch: async (...a) => { inFlight++; most = Math.max(most, inFlight); await new Promise((r) => setTimeout(r, 5)); try { return await cloud.fetch(...a); } finally { inFlight--; } } });
    slow.marker(1); for (let i = 2; i < 20; i++) slow.marker(i);
    cloud.seq = 19;
    await slow.idle();
    expect([most, cloud.requests.length]).toEqual([1, 1]);
  });
  it('a stopped device writes and sends nothing more, also in the middle of a round', async () => {
    cloud.give(start());
    cloud.faults.push((w) => { if (w === BOOT) device.stop(); return undefined; });
    expect(await ping()).toEqual([FETCH, BOOT]);
    expect(fs.existsSync(path.join(dir, 'cloud-orders.json'))).toBe(false);
    expect(await ping()).toEqual([]);
  });
  it('joined again during a round: the old join sends nothing more, the new one starts from nothing', async () => {
    const o = cloud.give(start());
    cloud.faults.push((w) => { if (w === BOOT && creds.credential === CREDS.credential) creds = { ...CREDS, credential: 'fc_new' }; return undefined; });
    expect(await ping()).toEqual([FETCH, BOOT]);
    expect(await ping()).toEqual([FETCH, BOOT, outcome(o)]);
  });
});

describe('what the cloud answers', () => {
  const failing = (when: string | RegExp, answer: () => Response | 'drop' | 'drop-after', times = Infinity) => {
    cloud.faults.push((w) => (times > 0 && (typeof when === 'string' ? w === when : when.test(w)) ? (times--, answer()) : undefined));
  };
  const REPORT = /outcome$/;

  it('a lost answer to a report: it is sent again, and the order ends once', async () => {
    const o = cloud.give(start());
    failing(REPORT, () => 'drop-after', 1);
    await ping();
    expect(log().get(o.orderId)).toMatchObject({ state: 'refused', reported: false });
    // The cloud does not list it any more; the log remembers.
    boot();
    expect(await ping()).toEqual([FETCH, outcome(o)]);
    expect(log().get(o.orderId)!.reported).toBe(true);
    expect(await ping()).toEqual([]);
  });

  it.each([
    ['409 order.replaced', 409, 'order.replaced'], ['409 order.expired', 409, 'order.expired'], ['409 order.closed', 409, 'order.closed'], ['403 not_target', 403, 'not_target'], ['404 not_found', 404, 'not_found'],
  ])('%s on received: the order is over and is never taken again', async (_n, status, c) => {
    boot({ taken: ['startSprint', 'stopSprint'] });
    const o = cloud.give(stop());
    failing(REPORT, () => refusal(status as number, c as string), 1);
    await ping();
    expect(log().get(o.orderId)).toMatchObject({ state: 'over', error: { code: c } });
    cloud.seq++;
    expect(await ping()).toEqual([FETCH]);
  });
  it('a final answer to an end state: reported, not asked again', async () => {
    const o = cloud.give(start());
    failing(REPORT, () => refusal(409, 'order.closed'), 1);
    await ping();
    expect(log().get(o.orderId)).toMatchObject({ state: 'refused', reported: true });
    expect(lines.some((l) => l.includes('the cloud has ended it another way (order.closed)'))).toBe(true);
  });

  it.each<[string, () => Response | 'drop']>([
    ['409 order.conflict', () => refusal(409, 'order.conflict')], ['an unknown 409', () => refusal(409, 'order.something-new')], ['a 409 without a code', () => refusal(409)],
    ['a 403 of a gateway', () => refusal(403)], ['a 404 without a code', () => refusal(404)], ['400', () => refusal(400, 'bad_args')], ['a listed code with another status', () => refusal(400, 'order.closed')], ['500', () => refusal(500)], ['503 with a listed code', () => refusal(503, 'order.closed')],
    ['429', () => refusal(429, 'rate_limited')], ['no answer', () => 'drop'],
  ])('%s is not final: the order stays, and the report comes again', async (_n, answer) => {
    const o = cloud.give(stop());
    const p = cloud.give(start());
    failing(REPORT, answer, 2);
    await ping();
    expect(log().get(o.orderId)!.state).toBe('received');
    await ping(RETRY_MAX_MS * 2);
    await ping(RETRY_MAX_MS * 2);
    expect([cloud.state(o), cloud.state(p)]).toEqual(['received:stop_not_supported', 'refused']);
  });

  it.each([[401, undefined], [403, 'forbidden']])('%s %s: the order stays open and is asked for again, rarely, with one log line; a new join starts at once', async (status, c) => {
    const o = cloud.give(start());
    let refusing = true;
    cloud.faults.push((w) => (refusing && w === FETCH ? refusal(status, c) : undefined));
    let asked = 0;
    for (let i = 0; i < 60; i++) asked += (await ping()).length;
    expect(asked).toBeGreaterThan(3);
    expect(asked).toBeLessThanOrEqual(12);
    expect(lines).toEqual([expect.stringContaining(`refused the credential of this device (HTTP ${status})`)]);
    const saved = creds;
    creds = { ...CREDS, credential: 'fc_new' };
    refusing = false;
    expect(await ping()).toEqual([FETCH, BOOT, outcome(o)]);
    // The same credential works again: no new join is needed.
    creds = saved;
    refusing = true; cloud.seq++;
    await ping();
    refusing = false;
    expect(await ping(3 * RETRY_MAX_MS)).toContain(FETCH);
  });
  it.each([[401, undefined], [403, 'forbidden']])('%s %s to a report: not final, it is sent again with the same credential', async (status, c) => {
    const o = cloud.give(start());
    failing(REPORT, () => refusal(status, c), 1);
    await ping();
    expect(log().get(o.orderId)).toMatchObject({ state: 'refused', reported: false });
    await ping(3 * RETRY_MAX_MS);
    expect(log().get(o.orderId)!.reported).toBe(true);
  });

  it('5xx and no answer for hours: a growing wait, never a storm, and it recovers', async () => {
    cloud.give(start());
    let down = true;
    cloud.faults.push(() => (down ? (cloud.requests.length % 2 ? 'drop' : refusal(502)) : undefined));
    const at: number[] = [];
    // A ping every 15 s for 3 hours.
    for (let i = 0; i < 720; i++) if ((await ping(15_000)).length) at.push(clock);
    expect(at.length).toBeLessThan(45);
    expect(at.slice(1, 6).map((x, i) => x - at[i])).toEqual([15_000, 30_000, 60_000, 120_000, 240_000]);
    down = false;
    await ping(RETRY_MAX_MS);
    expect(cloud.reports.map((r) => r.body.state)).toEqual(['refused']);
  });
  it('the reports of many orders do not each wait for a dead cloud: three failures end the round', async () => {
    for (let i = 0; i < 20; i++) cloud.give(start({ args: startArgs({ runId: `run-${i}` }) }));
    failing(REPORT, () => 'drop');
    expect((await ping()).filter((r) => REPORT.test(r))).toHaveLength(3);
  });
  it('429: the wait it names, in the body or the header', async () => {
    failing(FETCH, () => refusal(429, 'rate_limited', { retryAfterSec: 1800 }), 1);
    await ping();
    for (let i = 0; i < 29; i++) expect(await ping()).toEqual([]);
    expect(await ping(2 * MIN)).toEqual([FETCH]);
    cloud.seq++;
    failing(FETCH, () => json(429, {}, { 'Retry-After': '600' }), 1);
    await ping();
    for (let i = 0; i < 9; i++) expect(await ping()).toEqual([]);
    expect(await ping(2 * MIN)).toEqual([FETCH]);
  });
  it('429: a wait of days is cut to the longest one allowed', async () => {
    failing(FETCH, () => refusal(429, 'rate_limited', { retryAfterSec: 7 * 24 * 3600 }), 1);
    await ping();
    expect(await ping(RETRY_AFTER_MAX_MS - MIN)).toEqual([]);
    expect(await ping(2 * MIN)).toEqual([FETCH]);
  });
  it('409 order.conflict that lasts: the wait grows as after an error; one or two cost nothing', async () => {
    const o = cloud.give(start());
    let conflict = true;
    cloud.faults.push((w) => (conflict && REPORT.test(w) ? refusal(409, 'order.conflict') : undefined));
    let reports = 0;
    const early: number[] = [];
    for (let i = 0; i < 240; i++) { const n = (await ping(15_000)).filter((r) => REPORT.test(r)).length; reports += n; if (i < 3) early.push(n); }
    expect(early).toEqual([1, 1, 1]);
    // An hour of pings every 15 s: not 240 reports.
    expect(reports).toBeLessThan(20);
    conflict = false;
    await ping(2 * RETRY_MAX_MS);
    expect(cloud.state(o)).toBe('refused');
  });
  it('a new join says again what stands in its way', async () => {
    cloud.faults.push((w) => (w === FETCH ? refusal(401) : undefined));
    await ping();
    await ping(3 * RETRY_MAX_MS);
    expect(lines).toHaveLength(1);
    creds = { ...CREDS, credential: 'fc_new' };
    await ping();
    expect(lines).toHaveLength(2);
  });
  it('an answer that is no list of orders is a failure, not an empty list', async () => {
    failing(FETCH, () => json(200, { ordersSeq: 1 }), 1);
    await ping();
    expect(lines).toEqual([expect.stringContaining('the list of orders was not understood (HTTP 200)')]);
    cloud.give(start());
    await ping();
    expect(cloud.reports).toHaveLength(1);
  });

  it('offline for days: no marker, no request; what expired meanwhile is not listed and nothing is done', async () => {
    boot({ taken: ['startSprint'] });
    const o = cloud.give(start());
    await ping();
    cloud.orders.get(o.orderId)!.end = 'expired';
    expect(await ping(3 * 24 * 60 * MIN)).toEqual([FETCH]);
    expect(await ping()).toEqual([]);
    expect(log().get(o.orderId)!.state).toBe('received');
  });
});

describe('orders that do not verify', () => {
  it('expired, too long, unknown, bad args: reported as refused with the code', async () => {
    const cases = {
      expired: start({ issuedAt: T - 25 * 60 * MIN, expiresAt: T - 60 * MIN }), expiry_too_long: start({ expiresAt: T + 25 * 60 * MIN }),
      unknown_command: start({ cmd: 'pauseSprint', expiresAt: T + 30 * MIN }), unsupported_version: start({ v: 2 }), bad_args: start({ args: startArgs({ merge: true }) }),
    };
    for (const o of Object.values(cases)) cloud.give(o);
    await ping();
    expect(Object.values(cases).map((o) => cloud.orders.get(o.orderId)!.error)).toEqual(Object.keys(cases));
  });

  it('what is not proved genuine is logged once, not stored and not reported; the genuine order still gets through', async () => {
    const good = start();
    const forged = { ...good, payload: { ...good.payload, body: { ...good.payload.body, args: startArgs({ branch: 'evil' }) } } };
    const bad = [forged, { ...start(), orderId: start().orderId }, start({ issuedBy: undefined }), start({ targetDeviceId: 'dev-2' }), start({ workspaceId: 'ws2' })];
    for (const o of bad) cloud.give(o);
    await ping(); cloud.seq++; await ping();
    expect(cloud.reports).toEqual([]);
    expect(log().all()).toEqual([]);
    expect(lines.map((l) => /ignored \((\w+)\)/.exec(l)?.[1])).toEqual(['bad_signature', 'wrong_command_id', 'malformed', 'wrong_device', 'wrong_workspace']);
    cloud.give(good);
    await ping();
    expect(cloud.orders.get(good.orderId)!.end).toBe('refused');
  });

  it('a list with other things in it: skipped', async () => {
    const o = start();
    cloud.faults.push((w) => (w === FETCH ? json(200, { ordersSeq: 1, more: false, orders: [null, 'x', {}, { orderId: '../../etc', payload: {} }, { orderId: 'z'.repeat(26) }, o] }) : undefined));
    cloud.orders.set(o.orderId, o);
    await ping();
    expect(cloud.reports.map((r) => r.orderId)).toEqual([o.orderId]);
  });

  it('stale_generation, unknown_project and unknown_kid: bootstrap is read again once, then the order is taken', async () => {
    cloud.give(start()); await ping();
    cloud.generation = 4;
    const a = cloud.give(start({ generation: 4, args: startArgs({ runId: 'run-2' }) }));
    expect(await ping()).toEqual([FETCH, BOOT, outcome(a)]);
    const k2 = newKey();
    cloud.keys = [k2.key, key.key];
    const b = cloud.give(signedOrder(k2, 'startSprint', T, { generation: 4, args: startArgs({ runId: 'run-3' }) }));
    expect(await ping(11 * MIN)).toEqual([FETCH, BOOT, outcome(b)]);
  });
  it.each<[string, () => Listed, string]>([
    ['another device supervises the project', () => { cloud.supervisorDevice = 'dev-9'; return start(); }, 'unknown_project'],
    ['another generation', () => start({ generation: 9 }), 'stale_generation'],
    ['a key nobody advertises', () => signedOrder(newKey(), 'startSprint', T), 'unknown_kid'],
    ['the clock of this computer is behind', () => signedOrder(key, 'startSprint', T + 24 * 60 * MIN), 'clock_skew'],
  ])('%s: left open and not taken, bootstrap is read ever more rarely', async (_n, make, why) => {
    cloud.give(make());
    let boots = 0;
    for (let i = 0; i < 120; i++) { const r = await ping(); expect(r).toContain(FETCH); boots += r.filter((x) => x === BOOT).length; }
    // Told once, so that a person sees it; the others may be nobody's order.
    expect(cloud.reports.map((r) => r.body)).toEqual(why === 'clock_skew' ? [{ state: 'received', waiting: { code: 'clock_wrong' } }] : []);
    expect(log().all()).toEqual([]);
    expect(boots).toBeGreaterThan(5);
    expect(boots).toBeLessThan(20);
    expect(lines).toEqual([expect.stringContaining(`cannot be checked yet (${why})`)]);
    if (why === 'clock_skew') expect(lines[0]).toMatch(/behind by 14\d\d minutes/);
  });
  it('an empty key list keeps the stored keys', async () => {
    captureCommandKeys('join', [key.key], CREDS, { syncOn: () => true, file: commandKeysPath(dir) });
    cloud.keys = [];
    const o = cloud.give(start());
    await ping();
    expect(cloud.orders.get(o.orderId)!.end).toBe('refused');
  });
});

describe('the log', () => {
  it('cannot be used: nothing is asked or told, one line, and it goes on when it can', async () => {
    const o = cloud.give(start());
    fs.mkdirSync(path.join(dir, 'cloud-orders.json'));
    for (let i = 0; i < 30; i++) expect(await ping()).toEqual([]);
    expect(lines).toEqual([expect.stringMatching(/^cloud orders: the order log .* cannot be used: it cannot be read/)]);
    fs.rmdirSync(path.join(dir, 'cloud-orders.json'));
    expect(await ping(RETRY_MAX_MS)).toContain(outcome(o));
  });
  it('cannot be written: the order is not told to the cloud', async () => {
    const o = cloud.give(stop());
    const wrong = path.join(dir, 'file');
    fs.writeFileSync(wrong, '');
    const d = boot({ dir: path.join(wrong, 'x') });
    captureCommandKeys('join', [key.key], CREDS, { syncOn: () => true, file: commandKeysPath(dir) });
    await ping(MIN, d);
    expect(cloud.requests.filter((r) => r === outcome(o))).toEqual([]);
    expect(cloud.state(o)).toBe('sent');
  });

  it('no credential, signature, nonce, name or argument in the log lines or in the file', async () => {
    const o = cloud.give(start({ args: startArgs({ requirementsFile: 'docs/secret-plan.md' }) }));
    const s = cloud.give(stop());
    const b = cloud.give({ ...start(), orderId: start().orderId });
    await ping();
    const text = lines.join('\n') + fs.readFileSync(path.join(dir, 'cloud-orders.json'), 'utf8');
    for (const x of [o, s, b]) expect(text).not.toContain(x.payload.sig);
    for (const t of [CREDS.credential, 'secret-plan', 'cloud name', 'feat/x', 'git.example', 'claimToken']) expect(text).not.toContain(t);
    expect(lines.join('\n')).not.toContain(String(o.payload.body.nonce));
    expect(lines).toHaveLength(3);
  });
});

describe('member orders in the same list', () => {
  const entry = { orderId: '1'.repeat(26), memberId: 'mem-new', state: 'sent', payload: {} };
  /** `list`: what the cloud lists beside the sprint orders. */
  const withMembers = (list: object[]) => {
    const seen: { taken: { listed: any[]; complete: boolean }[]; loads: number; open: boolean; stopped: boolean } = { taken: [], loads: 0, open: false, stopped: false };
    const fetch: typeof globalThis.fetch = async (...a) => {
      const r = await cloud.fetch(...a);
      if (!String(a[0]).endsWith('/device/orders')) return r;
      const b: any = await r.json();
      return json(200, { ...b, orders: [...list, ...b.orders] });
    };
    let hold: Promise<void> | null = null;
    const over = (there = false): Partial<CloudOrdersDeps> => ({
      fetch, taken: ['startSprint', 'stopSprint'],
      members: { there: () => there, load: async () => { seen.loads++; await hold; return { take: (_c, listed, complete) => { seen.taken.push({ listed, complete }); }, open: () => seen.open, stop: () => { seen.stopped = true; }, idle: async () => {} }; } },
    });
    return { seen, over, list, block: () => { let go!: () => void; hold = new Promise((ok) => { go = ok; }); return go; } };
  };

  it('nothing is loaded, asked more often or written while there is none', async () => {
    const m = withMembers([]);
    boot(m.over());
    expect(await ping()).toEqual([FETCH]);
    for (let i = 0; i < 5; i++) expect(await ping()).toEqual([]);
    expect(m.seen.loads).toBe(0);
    expect(fs.readdirSync(dir)).toEqual([]);
  });

  it('they go to their own part, never to the sprint orders, and the list is asked for while one is open', async () => {
    const m = withMembers([entry]);
    boot(m.over());
    const o = cloud.give(stop());
    await ping();
    expect(m.seen.taken).toEqual([{ listed: [entry], complete: true }]);
    expect(cloud.state(o)).toBe('received');
    expect(log().all().map((e) => e.orderId)).toEqual([o.orderId]);
    cloud.orders.clear();
    m.list.length = 0;
    m.seen.open = true;
    await ping();
    expect(await ping()).toEqual([FETCH]);
    expect(m.seen.taken.at(-1)).toEqual({ listed: [], complete: true });
    m.seen.open = false;
    await ping();
    expect(await ping()).toEqual([]);
    device.stop();
    expect(m.seen.stopped).toBe(true);
  });

  it('a stop order does not wait for them, also not while they load', async () => {
    const m = withMembers([entry]);
    const go = m.block();
    boot(m.over());
    const o = cloud.give(stop());
    clock += MIN;
    device.marker(cloud.seq);
    const until = Date.now() + 5000;
    while (cloud.state(o) !== 'received' && Date.now() < until) await new Promise((r) => setTimeout(r, 5));
    expect(cloud.state(o)).toBe('received');
    expect(m.seen.taken).toEqual([]);
    go();
    await device.idle();
    expect(m.seen.taken).toHaveLength(1);
  });

  it('a log of earlier ones is reason enough, and a part that does not load costs only these orders', async () => {
    const m = withMembers([]);
    boot(m.over(true));
    await ping();
    expect(m.seen.taken).toEqual([{ listed: [], complete: true }]);
    boot({ ...withMembers([entry]).over(), members: { there: () => false, load: async () => { throw new Error('broken'); } } });
    const o = cloud.give(stop());
    await ping();
    await ping();
    expect(cloud.state(o)).toBe('received');
    expect(lines.filter((l) => l.includes('member orders could not load (broken)'))).toHaveLength(1);
  });
});
