/**
 * Sprint orders carried out, from the marker to the last report: the real
 * receiver, order log, runner and record of work against a simulated cloud
 * (the rules of the contract), a simulated supervisor and simulated processes.
 * A restart is a new device on the same files.
 */
import fs from 'node:fs';
import os from 'node:os';
import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { OrderLog, type OrderState } from '../src/services/cloud-order-log.js';
import { createOrderRunner } from '../src/services/cloud-order-run.js';
import { createOrderSupervisor } from '../src/services/cloud-order-supervisor.js';
import { createOrderWork, type OrderWork } from '../src/services/cloud-order-work.js';
import { createCloudOrders, type CloudOrders } from '../src/services/cloud-orders.js';
import type { DeviceCredentials } from '../src/services/cloud-joined.js';
import type { Agent } from '../src/types.js';
import { DEV, PROJ, WS, newKey, signedOrder, startArgs, stopArgs, type Listed } from './helpers/signed-orders.js';

const T = 1766016000000;
const key = newKey();
const CREDS: DeviceCredentials = { server: 'https://cloud.invalid', workspaceId: WS, deviceId: DEV, installId: 'i', credential: 'fc_secret_credential' };
const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status });
const err = (status: number, code: string) => json(status, { error: { code, message: 'm' } });

const member = (id: string, name: string, cloudId: string): Agent => ({ id, friendlyName: name, agentType: 'remote', os: 'linux', workFolder: `/w/${name}`, cloudMember: { id: cloudId, deviceId: DEV } }) as unknown as Agent;
const AGENTS = [member('L-sup', 'boss', 'mem-sup'), member('L-a', 'builder', 'mem-a'), member('L-b', 'checker', 'mem-b')];

interface Run { status: 'waiting' | 'running' | 'success' | 'failed' | 'cancelled'; token?: string; by?: string; reason?: string; notEnded?: string[]; verdict?: string }
class FakeCloud {
  seq = 1;
  generation = 3;
  orders = new Map<string, Listed & { end?: string; body?: any; waiting?: string }>();
  runs = new Map<string, Run>([['run-1', { status: 'waiting' }], ['run-2', { status: 'waiting' }]]);
  requests: string[] = [];
  /** Per route part: an answer in place of the real one, 'drop' (nothing arrives), or 'lost' (it was done, the answer is lost). */
  fault: (what: string, body: any) => Response | 'drop' | 'lost' | undefined = () => undefined;
  give(o: Listed): Listed { this.orders.set(o.orderId, { ...o }); this.seq++; return o; }
  of = (o: Listed) => this.orders.get(o.orderId)!;
  says = (o: Listed): string => { const x = this.of(o); return x.end ? `${x.end}${x.body.code ? `:${x.body.code}` : ''}` : x.waiting ? `${x.state}:${x.waiting}` : x.state; };
  count = (part: string) => this.requests.filter((r) => r.includes(part)).length;
  fetch: typeof fetch = async (input, init) => {
    const what = `${init!.method} ${new URL(String(input)).pathname.replace(`/v1/ws/${WS}`, '')}`;
    const body = init!.body === undefined ? undefined : JSON.parse(String(init!.body));
    this.requests.push(what);
    const f = this.fault(what, body);
    if (f === 'drop') throw new Error('network');
    if (f instanceof Response) return f;
    const a = this.answer(what, body);
    if (f === 'lost') throw new Error('network');
    return a;
  };
  private answer(what: string, body: any): Response {
    if (what === 'GET /device/orders') return json(200, { ordersSeq: this.seq, more: false, orders: [...this.orders.values()].filter((o) => !o.end).sort((a, b) => Number(b.payload.body.cmd === 'stopSprint') - Number(a.payload.body.cmd === 'stopSprint')).map(({ orderId, projectId, state, payload }) => ({ orderId, projectId, state, payload })) });
    if (what === 'GET /bootstrap') return json(200, { commandKeys: [key.key], members: AGENTS.map((a) => ({ id: a.cloudMember!.id, deviceId: DEV })), projects: [{ id: PROJ, supervisor: { memberId: 'mem-sup', generation: this.generation } }] });
    if (what === 'GET /device/beads') return json(200, { beadsSeq: 1, projects: [{ projectId: PROJ, prefix: 'shop', generation: this.generation }] });
    let m = /^POST \/device\/workflow-runs\/([^/]+)\/(claim|report)$/.exec(what);
    if (m) {
      const run = this.runs.get(m[1]);
      if (!run) return err(404, 'not_found');
      if (m[2] === 'claim') {
        if (run.status === 'running' && run.by === body.orderId) return json(200, { id: m[1], claimToken: run.token });
        if (run.status !== 'waiting') return err(409, 'run.not-waiting');
        Object.assign(run, { status: 'running', by: body.orderId, token: `tok-${m[1]}` });
        return json(200, { id: m[1], claimToken: run.token });
      }
      if (run.status !== 'running') return err(409, 'run.not-running');
      if (body.claimToken !== run.token) return err(409, 'run.stale-claim');
      Object.assign(run, { status: body.status === 'success' && body.verdict === 'PASS' ? 'success' : 'failed', reason: body.terminalReason, verdict: body.verdict });
      return json(200, {});
    }
    m = /^POST \/device\/projects\/[^/]+\/orders\/([^/]+)\/outcome$/.exec(what);
    const o = m && this.orders.get(m[1]);
    if (!o) return err(404, 'not_found');
    const run = this.runs.get((o.payload.body.args as any).runId)!;
    const isStart = o.payload.body.cmd === 'startSprint';
    if (o.end) { if (o.end !== body.state) return err(409, 'order.closed'); if (body.notEnded) { run.notEnded = body.notEnded; o.body = body; } return json(200, {}); }
    if (body.state === 'received') { o.state = 'received'; o.waiting = body.waiting?.code; return json(200, {}); }
    if (isStart && body.state === 'applied' && run.by !== o.orderId) return err(409, 'order.not-claimed');
    o.end = body.state; o.body = body;
    if (isStart && body.state === 'refused' && run.status === 'waiting') run.status = 'failed';
    if (!isStart && body.state === 'applied') { if (run.status === 'running' || run.status === 'waiting') run.status = 'cancelled'; run.notEnded = body.notEnded ?? []; }
    return json(200, {});
  }
}

/** The routes of packages/apra-fleet-se/src/supervisor/cloud-orders.mjs, with sprints that are entries in a map. */
class FakeSupervisor {
  up = true;
  name: string | null = 'boss';
  storeId = 'store-1';
  sprints = new Map<string, { runId: string; phase: string; end?: any; members: string[] }>();
  stopped = new Set<string>();
  reserved: { sprintId: string; members: string[] }[] = [];
  strays: string[] = [];
  damaged: string | undefined;
  findings: { level: string; code: string }[] = [];
  refuse: { status: number; code: string; failedItems?: string[] } | null = null;
  startRefuse: { status: number; findings?: any[]; code?: string } | null = null;
  notEnded: string[] = [];
  ended = true;
  spawned: any[] = [];
  asked: { route: string; body: any }[] = [];
  fault: (route: string) => 'drop' | 'lost' | undefined = () => undefined;
  fetch: typeof fetch = async (input, init) => {
    const url = new URL(String(input));
    expect(url.origin).toBe('http://127.0.0.1:8787');
    const route = `${init!.method} ${url.pathname}`;
    const body = init!.body === undefined ? undefined : JSON.parse(String(init!.body));
    this.asked.push({ route, body });
    const f = this.fault(route);
    if (!this.up || f === 'drop') throw new Error('refused');
    const a = this.answer(route, body);
    if (f === 'lost') throw new Error('reset');
    return a;
  };
  private answer(route: string, body: any): Response {
    if (route === 'GET /api/cloud-orders') return json(200, { version: 1, storeId: this.storeId, supervisor: this.name, reserved: [...this.reserved, ...[...this.sprints].filter(([, s]) => s.phase === 'running').map(([id, s]) => ({ sprintId: `cloud-${id}`, members: s.members }))], strays: this.strays, ...(this.damaged ? { damaged: this.damaged } : {}) });
    if (this.damaged) return json(503, { error: 'x', code: 'orders_damaged' });
    let m = /^POST \/api\/cloud-runs\/([^/]+)\/stop$/.exec(route);
    if (m) {
      this.stopped.add(m[1]);
      const mine = [...this.sprints].filter(([, s]) => s.runId === m![1]);
      if (this.ended) for (const [, s] of mine) if (s.phase === 'running') { s.phase = 'ended'; s.end = { status: 'cancelled', terminalReason: 'stopped' }; }
      return json(200, { ended: this.ended, sprints: mine.map(([orderId]) => ({ orderId, sprintId: `cloud-${orderId}`, stop: { notEnded: this.notEnded } })), strays: this.strays });
    }
    m = /^(GET|POST) \/api\/cloud-orders\/([^/]+)(?:\/(check|start))?$/.exec(route)!;
    const s = this.sprints.get(m[2]);
    if (m[1] === 'GET' || (m[3] === 'start' && s)) return json(200, s ? { phase: s.phase, sprintId: `cloud-${m[2]}`, end: s.end ?? null } : { phase: 'none' });
    const why = this.refuse ?? (this.stopped.has(body.runId) ? { status: 409, code: 'stopped' } : m[3] === 'start' ? this.startRefuse : null);
    if (why) return json(why.status, { error: 'x', ...why });
    if (m[3] === 'check') return json(200, { ok: !this.findings.some((f) => f.level === 'error'), findings: this.findings, storeId: this.storeId });
    expect(body.storeId).toBe(this.storeId);
    this.spawned.push(body);
    this.sprints.set(m[2], { runId: body.runId, phase: 'running', members: body.launch.members });
    return json(200, { phase: 'running', sprintId: `cloud-${m[2]}` });
  }
}

/** The processes on the members, by pid. The record of work asks for them with its real commands. */
class Members {
  procs = new Map<number, { mark: string; dies: boolean }>();
  reachable = new Set(['L-a', 'L-b', 'L-sup']);
  killed: number[] = [];
  prompts = new Map<string, string | null>();
  origins: Record<string, string> = {};
  /** The answer to one git command of one member, instead of the usual one. */
  answers: Record<string, (command: string) => { code: number; stdout: string }> = {};
  git: string[] = [];
  exec = async (agent: Agent, command: string): Promise<{ stdout: string }> => {
    if (!this.reachable.has(agent.id)) throw new Error('unreachable');
    if (!command.includes('fleet-work-end')) {
      const pids = [...command.match(/for p in ([\d ]+);/)![1].matchAll(/\d+/g)].map(Number);
      return { stdout: pids.map((p) => `fleet-work ${p} ${this.procs.get(p)?.mark ?? 'gone'};`).join('\n') };
    }
    const [, pid, mark] = command.match(/"\$\(id (\d+)\)" = "([^"]+)"/)!;
    const p = this.procs.get(Number(pid));
    if (p?.mark === mark && p.dies) { this.procs.delete(Number(pid)); this.killed.push(Number(pid)); }
    return { stdout: `${this.procs.get(Number(pid))?.mark === mark ? `fleet-work ${pid} ${mark};\n` : ''}fleet-work-end\n` };
  };
  run = async (agent: Agent, command: string) => {
    this.git.push(command);
    if (this.answers[agent.id] && !command.includes('ls-remote')) return this.answers[agent.id](command);
    if (command.includes('ls-remote')) return { code: 0, stdout: 'ref: refs/heads/main\tHEAD\nabc\tHEAD\n' };
    return { code: 0, stdout: `${this.origins[agent.id] ?? 'git@git.example:acme/shop.git'}\n` };
  };
}

let dir: string;
let clock: number;
let lines: string[];
let cloud: FakeCloud;
let sup: FakeSupervisor;
let members: Members;
let device: CloudOrders;
let work: OrderWork;
let currentPid: number | undefined;
/** The prompts of this server run in interactive sessions: a stop does not end them. */
let unconfirmed: boolean;

/** The server starts (again). */
function boot(): void {
  device?.stop();
  work = createOrderWork({
    file: path.join(dir, 'cloud-order-work.json'), now: () => clock, log: (m) => lines.push(m), getMember: (id) => AGENTS.find((a) => a.id === id), exec: members.exec,
    stopPrompt: async (m, s) => { if (members.prompts.get(m) !== s) return 'not_running'; if (unconfirmed) return 'not_confirmed'; members.prompts.delete(m); return 'stopped'; }, currentPid: () => currentPid,
  });
  const runner = createOrderRunner({
    supervisor: createOrderSupervisor({ fetch: sup.fetch, port: () => 8787 }), work, listMembers: () => AGENTS, runOnMember: members.run,
    runningPrompt: (id) => members.prompts.get(id), log: (m) => lines.push(m), now: () => clock, monotonic: () => clock,
  });
  device = createCloudOrders({ fetch: cloud.fetch, readCredentials: () => CREDS, log: (m) => lines.push(m), now: () => clock, monotonic: () => clock, random: () => 1, dir, syncOn: () => true, runner });
}
/** Some pings of the cloud (n), far enough apart for every wait. */
async function ping(n = 1, ms = 11 * 60_000): Promise<void> {
  for (let i = 0; i < n; i++) { clock += ms; device.marker(cloud.seq); await device.idle(); }
}
const log = () => new OrderLog(CREDS, { file: path.join(dir, 'cloud-orders.json'), now: () => clock });
const start = (over: Record<string, unknown> = {}, body: Record<string, unknown> = {}) => cloud.give(signedOrder(key, 'startSprint', clock, { args: startArgs(over), ...body }));
const stop = (over: Record<string, unknown> = {}) => cloud.give(signedOrder(key, 'stopSprint', clock, { args: stopArgs(over) }));
/** A prompt of the sprint of an order runs on a member. */
async function prompt(o: Listed, memberId: string, pid: number, dies = true): Promise<void> {
  members.procs.set(pid, { mark: `l-boot-${pid}`, dies });
  currentPid = pid;
  work.note({ memberId, sprintId: `cloud-${o.orderId}`, pid });
  await work.idle();
}

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'order-run-'));
  clock = T; lines = []; unconfirmed = false; currentPid = undefined;
  cloud = new FakeCloud(); sup = new FakeSupervisor(); members = new Members();
  boot();
});
afterEach(() => {
  device.stop();
  // Nothing of a credential, a signature or a nonce is ever said.
  expect(lines.join('\n')).not.toMatch(/fc_secret|nonce-\d|tok-/);
  fs.rmSync(dir, { recursive: true, force: true });
});

describe('a start', () => {
  it('received, claimed, started, applied; the end is reported as a success also with warnings', async () => {
    const o = start();
    await ping();
    expect([cloud.says(o), cloud.runs.get('run-1')!.status, sup.spawned.length]).toEqual(['applied', 'running', 1]);
    expect(sup.spawned[0]).toEqual({
      runId: 'run-1', supervisor: 'boss', storeId: 'store-1',
      launch: { issue: 'shop-1,shop-2', members: ['builder', 'checker'], branch: 'feat/x', base: 'main', roleMap: { doer: ['builder'], reviewer: ['checker'] }, maxCycles: 3, budget: 20 },
    });
    const claimAt = cloud.requests.findIndex((r) => r.endsWith('/claim'));
    expect(cloud.requests.slice(0, claimAt).filter((r) => r.endsWith('/outcome'))).toHaveLength(1);
    expect(device.heartbeat()).toEqual({ runs: [{ runId: 'run-1', status: 'running' }], supervisors: [{ memberId: 'mem-sup', commands: {}, orders: ['startSprint', 'stopSprint'] }] });

    await ping(3);
    expect(cloud.count('/claim')).toBe(1);
    Object.assign(sup.sprints.get(o.orderId)!, { phase: 'ended', end: { status: 'success-with-warnings', verdict: 'PASS', prUrl: 'https://git.example/acme/shop/pull/7' } });
    await ping();
    expect(cloud.runs.get('run-1')).toMatchObject({ status: 'success', verdict: 'PASS' });
    await ping(2);
    expect(cloud.count('/report')).toBe(1);
    expect(device.heartbeat().runs).toBeUndefined();
    expect(sup.spawned).toHaveLength(1);
  });

  it('without a budget no limit is passed; retryFailed goes along for this order only', async () => {
    start({ limits: {}, retryFailed: true });
    await ping();
    expect(sup.spawned[0].retryFailed).toBe(true);
    expect(sup.spawned[0].launch).not.toHaveProperty('budget');
    expect(sup.spawned[0].launch).not.toHaveProperty('overrideRelaunchGate');
    sup.sprints.clear();
    start({ runId: 'run-2' });
    await ping();
    expect(sup.spawned[1]).not.toHaveProperty('retryFailed');
  });
  it.each([false, 'true', 1, null])('retryFailed %j: refused, not started', async (retryFailed) => {
    const o = start({ retryFailed });
    await ping();
    expect([cloud.says(o), sup.spawned.length]).toEqual(['refused:bad_args', 0]);
  });

  it('the last start of an item failed: refused with the items and a fixed reason; the run does not wait', async () => {
    sup.refuse = { status: 409, code: 'last_start_failed', failedItems: ['shop-2', '$(x)'] };
    const o = start();
    await ping();
    expect(cloud.of(o).body).toEqual({ state: 'refused', code: 'last_start_failed', message: 'shop-2: the last start of these items failed; look at that sprint, then start again and confirm it' });
    expect([cloud.runs.get('run-1')!.status, cloud.count('/claim'), sup.spawned.length]).toEqual(['failed', 0, 0]);
    await ping(3);
    expect(sup.spawned).toEqual([]);
  });

  it.each<[string, () => void, string]>([
    ['the supervisor is off', () => { sup.up = false; }, 'supervisor_off'],
    ['the supervisor has no member yet', () => { sup.name = null; }, 'supervisor_off'],
    ['the supervisor of another project runs', () => { sup.name = 'somebody'; }, 'supervisor_off'],
    ['a sprint has a member', () => { sup.reserved = [{ sprintId: 'local-1', members: ['Checker'] }]; }, 'member_busy'],
    ['a prompt without a sprint runs on a member', () => { members.prompts.set('L-a', null); }, 'member_busy'],
    ['a prompt of a local sprint runs on a member', () => { members.prompts.set('L-a', 'feat-x-1'); }, 'member_busy'],
    ['the check of the supervisor sees a busy member', () => { sup.findings = [{ level: 'warning', code: 'member_busy' }]; }, 'member_busy'],
    ['the item is in use', () => { sup.findings = [{ level: 'error', code: 'item_in_use' }]; }, 'member_busy'],
    ['a member does not answer', () => { sup.findings = [{ level: 'error', code: 'member_offline' }]; }, 'member_offline'],
    ['the supervisor cannot read its orders', () => { sup.damaged = '/sup/cloud-orders.json'; }, 'order_record_damaged'],
    ['the supervisor is starting', () => { sup.refuse = { status: 503, code: 'supervisor_starting' }; }, 'supervisor_off'],
  ])('%s: it waits, unclaimed, and starts when that is over', async (_n, set, code) => {
    set();
    const o = start();
    await ping(3);
    expect([cloud.says(o), cloud.runs.get('run-1')!.status, sup.spawned.length]).toEqual([`received:${code}`, 'waiting', 0]);
    expect(cloud.count('/outcome')).toBe(2);
    sup.up = true; sup.name = 'boss'; sup.reserved = []; sup.findings = []; sup.refuse = null; sup.damaged = undefined; members.prompts.clear();
    await ping();
    expect([cloud.says(o), sup.spawned.length]).toEqual(['applied', 1]);
  });

  it('it waits: looked at in full ever more rarely, and at once when what it waits for has changed', async () => {
    sup.findings = [{ level: 'error', code: 'member_offline' }];
    const o = start();
    const full = () => sup.asked.filter((a) => a.route.endsWith('/check')).length;
    await ping(240, 15_000);
    // An hour of pings every 15 s: at 0, 30 s, 90 s, 3.5 min and then every 5 min.
    expect([full(), cloud.says(o)]).toEqual([full(), 'received:member_offline']);
    expect(full()).toBeGreaterThan(10);
    expect(full()).toBeLessThan(18);
    expect(members.git.length).toBe(4 * full());
    const before = full();
    sup.reserved = [{ sprintId: 'local-1', members: ['someone'] }];
    await ping(1, 1000);
    expect(full()).toBe(before + 1);
    await ping(1, 1000);
    expect(full()).toBe(before + 1);
    sup.findings = [];
    members.prompts.set('L-a', null);
    await ping(1, 1000);
    members.prompts.clear();
    await ping(1, 1000);
    expect(cloud.says(o)).toBe('applied');
  });
  it('blocked by another run: the full check is not repeated at every ping; a change in the cloud is enough to ask again', async () => {
    cloud.fault = (w) => (w.endsWith('/claim') ? err(409, 'run.blocked') : undefined);
    const o = start();
    await ping(20, 15_000);
    expect(cloud.count('/claim')).toBeLessThan(6);
    cloud.fault = () => undefined;
    await ping(1, 1000);
    expect(cloud.says(o)).toBe('received:run.blocked');
    cloud.seq++;
    await ping(1, 1000);
    expect(cloud.says(o)).toBe('applied');
  });
  it('a file that cannot be used is named in the log once, with what to do', async () => {
    sup.damaged = '/sup/cloud-orders.json';
    start(); stop();
    await ping(3);
    expect(lines.filter((l) => l.includes('/sup/cloud-orders.json') && l.includes(os.hostname()) && l.includes('delete the file'))).toHaveLength(1);
    expect(device.heartbeat().supervisors).toHaveLength(1);
  });

  it.each<[string, () => void, string]>([
    ['another repository', () => { members.origins['L-b'] = 'https://git.example/acme/other.git'; }, 'repository_mismatch'],
    ['a finding that stays', () => { sup.findings = [{ level: 'error', code: 'item_in_use' }, { level: 'error', code: 'base_branch_missing' }]; }, 'base_branch_missing'],
    ['a warning only is no reason, an unknown error is', () => { sup.findings = [{ level: 'warning', code: 'w' }, { level: 'error', code: 'Some Text' }]; }, 'check_failed'],
  ])('%s: refused before a claim', async (_n, set, code) => {
    set();
    const o = start();
    await ping();
    expect([cloud.says(o), cloud.count('/claim'), sup.spawned.length]).toEqual([`refused:${code}`, 0, 0]);
  });

  it('the origin with a login matches, and no login is said', async () => {
    members.origins['L-a'] = 'https://me:fc_secret@git.example/acme/shop.git';
    const o = start();
    await ping();
    expect(cloud.says(o)).toBe('applied');
  });

  describe('the address of a member\'s origin', () => {
    const says = (used: string | null, set: string | null) => (command: string) => {
      const url = command.includes('get-url') ? used : set;
      return url === null ? { code: command.includes('get-url') ? 2 : 1, stdout: '' } : { code: 0, stdout: `${url}\n` };
    };
    const SHOP = 'https://git.example/acme/shop.git';

    it.each([
      ['a folder', 'file:///srv/shop.git', SHOP],
      ['a mirror with an address of its own', 'https://mirror.example/shop.git', SHOP],
      ['the ordered one, from a short name', SHOP, 'work:shop'],
    ])('git rewrites it to %s: the clone is of the ordered repository, so it starts', async (_n, used, set) => {
      members.answers['L-a'] = says(used, set);
      const o = start();
      await ping();
      expect([cloud.says(o), sup.spawned.length]).toEqual(['applied', 1]);
    });

    it('a real git with url.insteadOf answers the two commands like that', async () => {
      const clone = path.join(dir, 'rewritten');
      const git = (...args: string[]) => spawnSync('git', ['-C', clone, ...args], { encoding: 'utf8', env: { ...process.env, GIT_CONFIG_NOSYSTEM: '1' } });
      fs.mkdirSync(clone, { recursive: true });
      git('init', '-q'); git('remote', 'add', 'origin', SHOP); git('config', `url.${pathToFileURL(dir).href}/bare/.insteadOf`, 'https://git.example/acme/');
      members.answers['L-a'] = (command) => { const r = git(...command.replace(/^git /, '').split(' ')); return { code: r.status ?? 1, stdout: r.stdout }; };
      expect(members.answers['L-a']('git remote get-url origin').stdout).toMatch(/^file:/);
      const o = start();
      await ping();
      expect(cloud.says(o)).toBe('applied');
    });

    it.each([
      ['both of another repository', 'https://git.example/acme/other.git', 'https://git.example/acme/other.git'],
      ['a folder, set up for another repository', 'file:///srv/x.git', 'https://git.example/acme/other.git'],
    ])('%s: refused', async (_n, used, set) => {
      members.answers['L-b'] = says(used, set);
      const o = start();
      await ping();
      expect([cloud.says(o), sup.spawned.length]).toEqual(['refused:repository_mismatch', 0]);
    });

    it.each([
      ['origin_missing', 'has no git remote', says(null, null)],
      ['origin_not_on_server', 'is not an address on a git server', says('C:/shop', 'C:/shop')],
      ['origin_unknown', 'could not be read', () => { throw new Error('unreachable'); }],
    ])('%s: it waits with that code, and the log names the member once', async (code, text, answer) => {
      members.answers['L-b'] = answer;
      const o = start();
      await ping();
      expect([cloud.says(o), sup.spawned.length]).toEqual([`received:${code}`, 0]);
      const named = 'checker';
      expect(lines.filter((l) => l.includes(text) && l.includes(`"${named}"`))).toHaveLength(1);
      delete members.answers['L-b'];
      await ping(3, 60_000);
      expect(cloud.says(o)).toBe('applied');
    });

    it('an address that fits is asked for once per member', async () => {
      start();
      await ping();
      expect(members.git.filter((c) => c.includes('config --get'))).toEqual([]);
    });
  });

  it.each([[409, 'run.blocked'], [409, 'run.conflict']])('the claim is answered %i %s: it waits with that code and is claimed again', async (status, code) => {
    cloud.fault = (w) => (w.endsWith('/claim') ? err(status, code) : undefined);
    const o = start();
    await ping(2);
    expect([cloud.says(o), sup.spawned.length]).toEqual([`received:${code}`, 0]);
    cloud.fault = () => undefined;
    await ping();
    expect(cloud.says(o)).toBe('applied');
  });
  it.each(['run.not-waiting', 'run.members-missing', 'order.expired'])('the claim is answered 409 %s: final, refused, nothing started', async (code) => {
    cloud.fault = (w) => (w.endsWith('/claim') ? err(409, code) : undefined);
    const o = start();
    await ping(2);
    expect([cloud.of(o).body.code, sup.spawned.length, log().get(o.orderId)!.state]).toEqual([code, 0, 'refused']);
  });

  it('the supervisor refuses after the claim: the run is reported as not started, then the order refused', async () => {
    sup.startRefuse = { status: 409, findings: [{ level: 'error', code: 'tool_missing' }] };
    const o = start();
    await ping();
    expect(cloud.runs.get('run-1')).toMatchObject({ status: 'failed', reason: 'not_started' });
    expect(cloud.says(o)).toBe('refused:tool_missing');
    expect(cloud.requests.findIndex((r) => r.endsWith('/report'))).toBeLessThan(cloud.requests.length - 1);
  });
  it('a member got busy between the check and the launch: it stays claimed, waits, and is started once', async () => {
    sup.startRefuse = { status: 409, findings: [{ level: 'error', code: 'member_in_use' }] };
    const o = start();
    await ping(2);
    expect([cloud.says(o), cloud.runs.get('run-1')!.status]).toEqual(['received:member_busy', 'running']);
    sup.startRefuse = null;
    await ping(2);
    expect([cloud.says(o), sup.spawned.length]).toEqual(['applied', 1]);
  });
});

describe('exactly once', () => {
  /** The server dies the moment the log has this state, and starts again. */
  async function dieAt(state: OrderState, o: Listed): Promise<void> {
    const until = new Promise<void>((resolve) => {
      const watch = setInterval(() => { try { if (log().get(o.orderId)?.state === state) { clearInterval(watch); resolve(); } } catch { /* between two writes */ } }, 1);
    });
    // What comes after the write never gets anywhere.
    const c = cloud.fault; const s = sup.fault;
    const dead = () => { try { return log().get(o.orderId)?.state === state; } catch { return false; } };
    cloud.fault = (w, b) => (dead() ? 'drop' : c(w, b));
    sup.fault = (r) => (dead() ? 'drop' : s(r));
    device.marker(cloud.seq);
    await until;
    await device.idle();
    cloud.fault = c; sup.fault = s;
    boot();
  }

  it.each<OrderState>(['received', 'claiming', 'applying', 'applied'])('killed right after "%s" was written: one sprint, applied', async (state) => {
    const o = start();
    await dieAt(state, o);
    await ping(3);
    expect([cloud.says(o), cloud.runs.get('run-1')!.status, sup.spawned.length]).toEqual(['applied', 'running', 1]);
  });

  it('killed between the claim and the note of the launch: one sprint, applied', async () => {
    const o = start();
    await dieAt('applying', o);
    const file = path.join(dir, 'cloud-orders.json');
    const doc = JSON.parse(fs.readFileSync(file, 'utf8'));
    Object.assign(doc.orders[o.orderId], { state: 'claimed', nonceUsedAt: undefined });
    fs.writeFileSync(file, JSON.stringify(doc));
    await ping(2);
    expect([cloud.says(o), sup.spawned.length]).toEqual(['applied', 1]);
  });

  it.each<[string, () => void]>([
    ['the claim', () => { cloud.fault = (w) => (w.endsWith('/claim') ? 'lost' : undefined); }],
    ['the launch', () => { sup.fault = (r) => (r.endsWith('/start') ? 'lost' : undefined); }],
    ['the outcome', () => { cloud.fault = (w, b) => (w.endsWith('/outcome') && b.state === 'applied' ? 'lost' : undefined); }],
    ['received', () => { cloud.fault = (w, b) => (w.endsWith('/outcome') && b.state === 'received' ? 'lost' : undefined); }],
  ])('the answer of %s is lost, and the server restarts: one sprint', async (_n, set) => {
    const o = start();
    set();
    await ping(2);
    cloud.fault = () => undefined; sup.fault = () => undefined;
    boot();
    await ping(3);
    expect([cloud.says(o), sup.spawned.length, log().get(o.orderId)!.state]).toEqual(['applied', 1, 'applied']);
  });

  it('killed while applying and the supervisor is off: nobody guesses; when it is back its word counts', async () => {
    const o = start();
    sup.fault = (r) => (r.endsWith('/start') ? 'lost' : r.startsWith('GET') && r.includes(o.orderId) ? 'drop' : undefined);
    await ping();
    sup.fault = () => undefined;
    sup.up = false;
    boot();
    await ping(2);
    expect(cloud.says(o)).toBe('received:supervisor_off');
    sup.up = true; sup.sprints.get(o.orderId)!.phase = 'starting';
    await ping();
    expect(cloud.says(o)).toBe('received');
    sup.sprints.get(o.orderId)!.phase = 'unknown';
    await ping();
    expect(cloud.says(o)).toBe('received:run_unknown');
    sup.sprints.get(o.orderId)!.phase = 'not_started';
    await ping();
    expect([cloud.says(o), cloud.runs.get('run-1')!.reason, sup.spawned.length]).toEqual(['refused:not_started', 'not_started', 1]);
  });

  it('the order was listed again after its end: the answer of the log, no second sprint', async () => {
    const o = start();
    await ping();
    delete cloud.of(o).end;
    sup.sprints.clear();
    await ping(2);
    expect([cloud.says(o), sup.spawned.length]).toEqual(['applied', 1]);
  });

  it('claimed here, then ended by the cloud before the launch: not started', async () => {
    sup.startRefuse = { status: 409, findings: [{ level: 'error', code: 'member_in_use' }] };
    const o = start();
    await ping();
    cloud.of(o).end = 'replaced'; cloud.runs.get('run-1')!.status = 'failed'; cloud.seq++;
    sup.startRefuse = null;
    await ping(2);
    expect([sup.spawned.length, log().get(o.orderId)!.state]).toEqual([0, 'refused']);
  });

  it.each<[string, (o: Listed) => void]>([
    ['its content changed', (o) => { (o.payload.body.args as any).branch = 'feat/other'; }],
    ['its project has another generation', () => { cloud.generation = 4; }],
  ])('claimed, then %s: checked again before the launch, nothing started', async (_n, change) => {
    sup.startRefuse = { status: 409, findings: [{ level: 'error', code: 'member_in_use' }] };
    const o = start();
    await ping();
    expect(log().get(o.orderId)!.state).toBe('applying');
    const file = path.join(dir, 'cloud-orders.json');
    const doc = JSON.parse(fs.readFileSync(file, 'utf8'));
    Object.assign(doc.orders[o.orderId], { state: 'claimed', nonceUsedAt: undefined });
    fs.writeFileSync(file, JSON.stringify(doc));
    sup.startRefuse = null;
    cloud.orders.set(o.orderId, structuredClone(cloud.of(o)));
    change(cloud.of(o));
    boot();
    await ping(2);
    expect([sup.spawned.length, log().get(o.orderId)!.state]).toEqual([0, 'claimed']);
  });

  it('a prompt came to a member while the run was claimed: not launched, started once when it is over', async () => {
    cloud.fault = (w) => { if (w.endsWith('/claim')) members.prompts.set('L-a', null); return undefined; };
    const o = start();
    await ping();
    expect([cloud.says(o), log().get(o.orderId)!.state, sup.asked.filter((a) => a.route.endsWith('/start')).length]).toEqual(['received:member_busy', 'claimed', 0]);
    cloud.fault = () => undefined;
    members.prompts.clear();
    await ping();
    expect([cloud.says(o), sup.spawned.length]).toEqual(['applied', 1]);
  });

  it('a claimed start whose time has passed is still started', async () => {
    const o = start();
    cloud.fault = (w) => (w.endsWith('/claim') ? 'lost' : undefined);
    await ping();
    cloud.fault = () => undefined;
    clock += 30 * 3_600_000;
    await ping(2);
    expect([cloud.says(o), sup.spawned.length]).toEqual(['applied', 1]);
  });
});

describe('a stop', () => {
  it('ends the sprint and its prompts, applied without a report of the run; a second order: applied again', async () => {
    const o = start();
    await ping();
    await prompt(o, 'L-a', 501);
    const s = stop();
    await ping();
    expect([cloud.of(s).body, cloud.runs.get('run-1')!.status, members.killed]).toEqual([{ state: 'applied' }, 'cancelled', [501]]);
    const again = stop({ orderNo: 3 });
    await ping(2);
    expect([cloud.of(again).body, cloud.count('/report'), device.heartbeat().runs]).toEqual([{ state: 'applied' }, 0, undefined]);
  });

  it('of a run that never started here: applied, and a start that comes later is refused, with any number', async () => {
    const s = stop();
    await ping();
    expect([cloud.says(s), sup.stopped.has('run-1')]).toEqual(['applied', true]);
    cloud.runs.get('run-1')!.status = 'waiting';
    boot();
    const o = start({ orderNo: 9 });
    await ping();
    expect([cloud.says(o), sup.spawned.length]).toEqual(['refused:stopped', 0]);
  });

  it('while the start waits: the start is refused as stopped', async () => {
    sup.reserved = [{ sprintId: 'local-1', members: ['builder'] }];
    const o = start();
    await ping();
    const s = stop();
    sup.reserved = [];
    await ping();
    expect([cloud.says(s), cloud.says(o), sup.spawned.length]).toEqual(['applied', 'refused:stopped', 0]);
  });
  it('between the claim and the launch: not launched, the stop applied, the start refused as stopped', async () => {
    sup.startRefuse = { status: 409, findings: [{ level: 'error', code: 'member_in_use' }] };
    const o = start();
    await ping();
    const s = stop();
    sup.startRefuse = null;
    await ping(2);
    expect([cloud.says(s), cloud.says(o), sup.spawned.length, cloud.runs.get('run-1')!.status]).toEqual(['applied', 'refused:stopped', 0, 'cancelled']);
  });

  it('of a start whose launch got no answer: the sprint is ended, the start applied, no run is left in the heartbeat', async () => {
    const o = start();
    sup.fault = (r) => (r.endsWith('/start') ? 'lost' : r.startsWith('GET') && r.includes(o.orderId) ? 'drop' : undefined);
    await ping();
    const s = stop();
    await ping();
    sup.fault = () => undefined;
    boot();
    await ping(2);
    expect([cloud.says(s), cloud.says(o), sup.sprints.get(o.orderId)!.phase, sup.spawned.length]).toEqual(['applied', 'applied', 'ended', 1]);
    expect([device.heartbeat().runs, device.runOf(`cloud-${o.orderId}`), device.runOf('feat-x-1')]).toEqual([undefined, 'run-1', null]);
  });

  it.each<[string, () => void, () => void]>([
    ['the supervisor is off', () => { sup.up = false; }, () => { sup.up = true; }],
    ['the supervisor cannot tell', () => { sup.ended = false; }, () => { sup.ended = true; }],
    ['a sprint of an unknown order runs', () => { sup.strays = [`cloud-${'0'.repeat(26)}`]; }, () => { sup.strays = []; }],
    ['the record of work cannot be read', () => { fs.writeFileSync(path.join(dir, 'cloud-order-work.json'), '{'); boot(); }, () => { fs.rmSync(path.join(dir, 'cloud-order-work.json')); }],
  ])('%s: open with run_unknown, never applied on a guess, also after a restart; then applied', async (_n, set, clear) => {
    const o = start();
    await ping();
    set();
    const s = stop();
    await ping(2);
    expect([cloud.says(s), cloud.runs.get('run-1')!.status]).toEqual(['received:run_unknown', 'running']);
    boot();
    await ping();
    expect(cloud.says(s)).toBe('received:run_unknown');
    clear();
    boot();
    await ping();
    expect([cloud.says(s), sup.sprints.get(o.orderId)!.phase]).toEqual(['applied', 'ended']);
  });

  it('the order log cannot be read: told run_unknown once, not applied, nothing stopped', async () => {
    fs.mkdirSync(path.join(dir, 'cloud-orders.json'));
    const s = stop();
    await ping(3);
    expect([cloud.says(s), cloud.count('/outcome'), sup.stopped.size]).toEqual(['received:run_unknown', 1, 0]);
    fs.rmdirSync(path.join(dir, 'cloud-orders.json'));
    await ping();
    expect(cloud.says(s)).toBe('applied');
  });
});

describe('a member that did not answer the stop', () => {
  it('is named, asked again after a restart, ended when it answers, and the shorter list is reported', async () => {
    const o = start();
    await ping();
    await prompt(o, 'L-a', 501);
    await prompt(o, 'L-b', 502);
    members.reachable.clear();
    const s = stop();
    await ping();
    expect(cloud.of(s).body).toEqual({ state: 'applied', notEnded: ['mem-a', 'mem-b'] });
    boot();
    await ping(2);
    members.reachable.add('L-a');
    await ping();
    expect([cloud.runs.get('run-1')!.notEnded, members.killed]).toEqual([['mem-b'], [501]]);
    members.reachable.add('L-b');
    boot();
    await ping();
    expect([cloud.runs.get('run-1')!.notEnded, members.killed]).toEqual([[], [501, 502]]);
    const before = cloud.count('/outcome');
    await ping(3);
    expect(cloud.count('/outcome')).toBe(before);
  });

  it('its pid belongs to another process by then: that one is left alone, and the work counts as ended', async () => {
    const o = start();
    await ping();
    await prompt(o, 'L-a', 501);
    members.reachable.clear();
    const s = stop();
    await ping();
    members.procs.set(501, { mark: 'l-boot-999', dies: true });
    members.reachable.add('L-a');
    boot();
    await ping();
    expect([cloud.runs.get('run-1')!.notEnded, members.killed, members.procs.has(501), cloud.says(s)]).toEqual([[], [], true, 'applied']);
  });

  it('a second stop of the ended run answers with the members left then', async () => {
    const o = start();
    await ping();
    await prompt(o, 'L-a', 501);
    members.reachable.clear();
    stop();
    await ping();
    const again = stop({ orderNo: 3 });
    await ping();
    expect(cloud.of(again).body).toEqual({ state: 'applied', notEnded: ['mem-a'] });
    members.reachable.add('L-a');
    const third = stop({ orderNo: 4 });
    await ping();
    expect(cloud.of(third).body).toEqual({ state: 'applied' });
  });

  it('the server was restarted while the prompt ran on a member: it is found by its record, not by what this server remembers', async () => {
    const o = start();
    await ping();
    await prompt(o, 'L-a', 501, false);
    boot();
    const s = stop();
    await ping();
    expect(cloud.of(s).body).toEqual({ state: 'applied', notEnded: ['mem-a'] });
  });
});

describe('what must not hold up or lose anything', () => {
  it('a member that does not answer: the next start waits as busy, and starts once the work was ended', async () => {
    const o = start();
    await ping();
    await prompt(o, 'L-a', 77);
    Object.assign(sup.sprints.get(o.orderId)!, { phase: 'ended', end: { status: 'failed', terminalReason: 'crashed' } });
    members.reachable.delete('L-a');
    const next = start({ runId: 'run-2' });
    await ping(3);
    expect([cloud.says(next), sup.spawned.length]).toEqual(['received:member_busy', 1]);
    members.reachable.add('L-a');
    await ping();
    expect([cloud.says(next), members.killed, sup.spawned.length]).toEqual(['applied', [77], 2]);
  });
  it('the cloud answers 429 to every claim: a stop is carried out all the same', async () => {
    const o = start();
    await ping();
    boot();
    cloud.fault = (w) => (w.endsWith('/claim') ? err(429, 'rate_limited') : undefined);
    const s = stop();
    await ping();
    expect([cloud.says(s), sup.sprints.get(o.orderId)!.phase]).toEqual(['applied', 'ended']);
  });
  it('the sprint had ended with a result that the cloud does not know yet: a stop does not take it away', async () => {
    const o = start();
    await ping();
    Object.assign(sup.sprints.get(o.orderId)!, { phase: 'ended', end: { status: 'success', verdict: 'PASS', prUrl: 'https://git.example/pr/1' } });
    const s = stop();
    await ping();
    expect([cloud.says(s), cloud.runs.get('run-1')!.status]).toEqual(['applied', 'success']);
    expect(log().get(o.orderId)!.runEnd).toMatchObject({ status: 'success', reported: true, body: { status: 'success', verdict: 'PASS', prUrl: 'https://git.example/pr/1' } });
  });
  it('"resend" for a run that a stop ended: reported as stopped', async () => {
    start();
    await ping();
    stop();
    await ping();
    expect(cloud.runs.get('run-1')!.status).toBe('cancelled');
    cloud.runs.get('run-1')!.status = 'running';
    device.runsHint([{ runId: 'run-1', action: 'resend' }]);
    await ping();
    expect(cloud.runs.get('run-1')).toMatchObject({ status: 'failed', reason: 'stopped' });
  });
  it('an answer about a run that is not known here: said once, asked again ever more rarely, nothing ends', async () => {
    const o = start();
    await ping();
    boot();
    cloud.fault = (w) => (w.endsWith('/claim') ? err(418, 'run.odd') : undefined);
    const before = cloud.count('/claim');
    await ping(40, 15_000);
    expect(cloud.count('/claim') - before).toBeLessThan(7);
    expect(lines.filter((l) => l.includes('418 run.odd'))).toHaveLength(1);
    expect(sup.sprints.get(o.orderId)!.phase).toBe('running');
  });
  it('a start whose answer was lost, and then its project has another generation: what became of it is still said', async () => {
    sup.fault = (route) => (route.endsWith('/start') ? 'lost' : route.startsWith('GET /api/cloud-orders/') ? 'drop' : undefined);
    const o = start();
    await ping();
    expect(log().get(o.orderId)!.state).toBe('applying');
    sup.fault = () => undefined;
    cloud.generation = 4;
    boot();
    await ping();
    expect([log().get(o.orderId)!.state, sup.spawned.length]).toEqual(['applied', 1]);
  });
  it('a damaged order log that the heartbeat reads first: the fleet log still says so', async () => {
    start();
    await ping();
    fs.appendFileSync(path.join(dir, 'cloud-orders.json'), 'x');
    device.heartbeat();
    await ping();
    expect(lines.filter((l) => l.includes('was damaged; a copy is kept'))).toHaveLength(1);
  });
  it('the cloud gives no list for a long time: what is left on a member that is back is ended all the same, and reported later', async () => {
    const o = start();
    await ping();
    await prompt(o, 'L-a', 77);
    members.reachable.delete('L-a');
    const s = stop();
    await ping();
    expect(cloud.of(s).body.notEnded).toEqual(['mem-a']);
    cloud.seq++;
    cloud.fault = (w) => (w === 'GET /device/orders' ? err(429, 'rate_limited') : undefined);
    members.reachable.add('L-a');
    await ping(2);
    expect(members.killed).toEqual([77]);
    expect(cloud.runs.get('run-1')!.notEnded).toEqual(['mem-a']);
    cloud.fault = () => undefined;
    await ping(2);
    expect(cloud.runs.get('run-1')!.notEnded).toEqual([]);
  });
  it('blocked for a while, then started: its end is reported at the next ping', async () => {
    cloud.fault = (w) => (w.endsWith('/claim') ? err(409, 'run.blocked') : undefined);
    const o = start();
    await ping(60, 15_000);
    cloud.fault = () => undefined;
    cloud.seq++;
    await ping(1, 1000);
    expect(cloud.says(o)).toBe('applied');
    Object.assign(sup.sprints.get(o.orderId)!, { phase: 'ended', end: { status: 'success', verdict: 'PASS' } });
    await ping(1, 1000);
    expect(cloud.runs.get('run-1')!.status).toBe('success');
  });
  it('members that are left are asked again ever more rarely', async () => {
    const o = start();
    await ping();
    await prompt(o, 'L-a', 77);
    members.reachable.delete('L-a');
    const s = stop();
    await ping();
    expect(cloud.of(s).body.notEnded).toEqual(['mem-a']);
    let asked = 0;
    const exec = members.exec;
    const end = work.end;
    (work as any).end = (...a: Parameters<typeof end>) => { asked++; return end(...a); };
    await ping(40, 15_000);
    expect(exec).toBe(members.exec);
    expect(asked).toBeGreaterThan(3);
    expect(asked).toBeLessThan(8);
  });
});

describe('a prompt in an interactive session', () => {
  /** The session is process 900 of member L-a, or one whose process is not known. */
  async function session(o: Listed, pid: number | null = 900): Promise<void> {
    if (pid !== null) members.procs.set(pid, { mark: `l-boot-${pid}`, dies: true });
    unconfirmed = true;
    members.prompts.set('L-a', `cloud-${o.orderId}`);
    work.note({ memberId: 'L-a', sprintId: `cloud-${o.orderId}`, pid, message: 'msg-1' });
    await work.idle();
  }
  const restart = () => { members.prompts.clear(); unconfirmed = false; boot(); };

  it.each([[900], [null]])('restart, then stop (session process %s): the member is named, the session is never ended, and its answer clears it', async (pid) => {
    const o = start();
    await ping();
    await session(o, pid);
    restart();
    const s = stop();
    await ping();
    expect(cloud.of(s).body).toEqual({ state: 'applied', notEnded: ['mem-a'] });
    await ping(3);
    expect([cloud.runs.get('run-1')!.notEnded, members.killed, device.heartbeat().left]).toEqual([['mem-a'], [], ['mem-a']]);
    work.answered('another');
    work.answered('msg-1');
    await ping();
    expect([cloud.runs.get('run-1')!.notEnded, work.records(), device.heartbeat().left]).toEqual([[], [], undefined]);
  });
  it('stop without a restart, and the call gave up waiting: named until the session is closed', async () => {
    const o = start();
    await ping();
    await session(o);
    const s = stop();
    await ping();
    members.prompts.clear();
    await ping();
    expect(cloud.of(s).body.notEnded).toEqual(['mem-a']);
    members.procs.delete(900);
    await ping();
    expect([cloud.runs.get('run-1')!.notEnded, members.killed]).toEqual([[], []]);
  });
  it('left over from an earlier order: the next start waits as busy while the session lives, then starts by itself', async () => {
    const o = start();
    await ping();
    await session(o);
    Object.assign(sup.sprints.get(o.orderId)!, { phase: 'ended', end: { status: 'failed', terminalReason: 'crashed' } });
    restart();
    const next = start({ runId: 'run-2' });
    await ping(3);
    expect([cloud.says(next), sup.spawned.length]).toEqual(['received:member_busy', 1]);
    expect(lines.filter((l) => l.includes('an interactive session (process 900)'))).toHaveLength(1);
    work.answered('msg-1');
    await ping();
    expect([cloud.says(next), sup.spawned.length]).toEqual(['applied', 2]);
  });
});

describe('work of an earlier sprint on a member', () => {
  async function leftover(dies: boolean): Promise<void> {
    const o = start();
    await ping();
    await prompt(o, 'L-a', 501, dies);
    // Its sprint process crashed; the prompt goes on.
    Object.assign(sup.sprints.get(o.orderId)!, { phase: 'ended', end: { status: 'failed', terminalReason: 'crashed' } });
    boot();
    await ping();
    expect(cloud.runs.get('run-1')).toMatchObject({ status: 'failed', reason: 'crashed' });
  }
  it('of an order: ended and seen to be gone before the next sprint starts', async () => {
    await leftover(true);
    sup.fault = (r) => { if (r.endsWith('/check') || r.endsWith('/start')) expect(members.killed).toEqual([501]); return undefined; };
    const next = start({ runId: 'run-2' });
    await ping();
    expect([cloud.says(next), sup.spawned.length]).toEqual(['applied', 2]);
  });
  it('of an order, and it cannot be ended: refused with that reason, nothing started', async () => {
    await leftover(false);
    const next = start({ runId: 'run-2' });
    await ping();
    expect([cloud.says(next), sup.spawned.length]).toEqual(['refused:leftover_not_ended', 1]);
  });
  it('that is not certain to be ours: never ended; the order says which member and what to do', async () => {
    fs.writeFileSync(path.join(dir, 'cloud-order-work.json'), JSON.stringify({ version: 1, records: [{ sprintId: `cloud-${'1'.repeat(26)}`, memberId: 'L-a', pid: 77, mark: null, server: 's', at: 1 }] }));
    members.procs.set(77, { mark: 'l-boot-77', dies: true });
    boot();
    const o = start();
    await ping(2);
    expect([cloud.says(o), members.killed, sup.spawned.length]).toEqual(['refused:leftover_not_ended', [], 0]);
    expect(cloud.of(o).body.message).toMatch(/^member "builder": process 77 .*may still run\. End it if it is a prompt\. Then start again$/);
    members.procs.delete(77);
    const next = start({ runId: 'run-2' });
    await ping();
    expect(cloud.says(next)).toBe('applied');
  });
  it('that nobody can see: the order and the log say so once; deleting the file clears it without a restart', async () => {
    const file = path.join(dir, 'cloud-order-work.json');
    fs.writeFileSync(file, JSON.stringify({ version: 1, records: [{ sprintId: `cloud-${'1'.repeat(26)}`, memberId: 'L-a', pid: null, mark: null, server: 's', at: 1 }] }));
    boot();
    const o = start();
    await ping(3);
    expect([cloud.says(o), cloud.of(o).body.message]).toEqual(['refused:leftover_not_ended', expect.stringContaining(`member "builder": it cannot be seen`)]);
    expect(cloud.of(o).body.message).toContain('cloud-order-work.json');
    expect(lines.filter((l) => l.includes('it cannot be seen'))).toHaveLength(1);
    fs.rmSync(file);
    const next = start({ runId: 'run-2' });
    await ping();
    expect(cloud.says(next)).toBe('applied');
  });
});

describe('a sprint that runs', () => {
  it.each<[string, () => Response | 'drop']>([
    ['no answer', () => 'drop'], ['500', () => json(500, {})], ['429', () => json(429, { error: { code: 'rate_limited', retryAfterSec: 1 } })], ['401', () => json(401, {})],
    ['a code that is not in the list', () => err(409, 'run.something')], ['a final code with another status', () => err(500, 'run.not-waiting')],
    ['a final code with 400', () => err(400, 'run.not-waiting')], ['a final code with 403', () => err(403, 'run.stale-generation')], ['the final code of a 403 with 409', () => err(409, 'run.not-claimant')], ['a gateway page', () => new Response('<html>', { status: 404 })],
  ])('the claim after a restart gets %s: it goes on', async (_n, answer) => {
    const o = start();
    await ping();
    boot();
    cloud.fault = (w) => (w.endsWith('/claim') ? answer() : undefined);
    await ping(4);
    expect([sup.sprints.get(o.orderId)!.phase, sup.stopped.size]).toEqual(['running', 0]);
    expect(device.heartbeat().runs).toEqual([{ runId: 'run-1', status: 'running' }]);
    cloud.fault = () => undefined;
    await ping();
    expect(sup.sprints.get(o.orderId)!.phase).toBe('running');
  });

  it('the cloud ended the run: the hint makes the device ask, and the refused claim ends this sprint, no other', async () => {
    const o = start();
    await ping();
    await prompt(o, 'L-a', 501);
    sup.sprints.set('LOCAL', { runId: 'local', phase: 'running', members: ['x'] });
    device.runsHint([{ runId: 'run-1', action: 'stop' }]);
    await ping();
    expect(sup.sprints.get(o.orderId)!.phase).toBe('running');
    cloud.runs.get('run-1')!.status = 'failed';
    device.runsHint([{ runId: 'run-1', action: 'stop' }]);
    await ping(2);
    expect([sup.sprints.get(o.orderId)!.phase, sup.sprints.get('LOCAL')!.phase, members.killed, [...sup.stopped]]).toEqual(['ended', 'running', [501], ['run-1']]);
    expect([device.heartbeat().runs, cloud.count('/report')]).toEqual([undefined, 0]);
  });

  it('the cloud ended the run while a member does not answer: its process is ended when it does, also after a restart', async () => {
    const o = start();
    await ping();
    await prompt(o, 'L-a', 501);
    members.reachable.clear();
    cloud.runs.get('run-1')!.status = 'failed';
    device.runsHint([{ runId: 'run-1', action: 'stop' }]);
    await ping(2);
    expect([sup.sprints.get(o.orderId)!.phase, members.killed]).toEqual(['ended', []]);
    boot();
    members.reachable.add('L-a');
    const before = cloud.count('/outcome');
    await ping(2);
    expect([members.killed, cloud.count('/outcome') - before, device.heartbeat().runs]).toEqual([[501], 0, undefined]);
  });

  it('"resend" after a stop of a run that had ended: the end is sent again and does not stay open', async () => {
    const o = start();
    await ping();
    Object.assign(sup.sprints.get(o.orderId)!, { phase: 'ended', end: { status: 'failed', verdict: 'FAIL', terminalReason: 'max-cycles' } });
    await ping();
    stop();
    await ping();
    cloud.runs.get('run-1')!.status = 'running';
    device.runsHint([{ runId: 'run-1', action: 'resend' }]);
    await ping(2);
    expect([cloud.runs.get('run-1')!.status, device.heartbeat().runs]).toEqual(['failed', undefined]);
  });

  it('a hint about a run that no order started here, or nonsense, does nothing', async () => {
    await ping();
    for (const h of [[{ runId: 'someone', action: 'stop' }], 'x', [null, 5], { a: 1 }]) device.runsHint(h);
    await ping();
    expect(sup.stopped.size).toBe(0);
  });

  it('its end is kept until the cloud took it, and sent again on "resend"', async () => {
    const o = start();
    await ping();
    cloud.fault = (w) => (/claim|report/.test(w) ? 'drop' : undefined);
    Object.assign(sup.sprints.get(o.orderId)!, { phase: 'ended', end: { status: 'failed', verdict: 'FAIL', terminalReason: 'max-cycles' } });
    await ping();
    sup.up = false;
    boot();
    expect(device.heartbeat().runs).toEqual([{ runId: 'run-1', status: 'failed', terminalAt: expect.any(Number) }]);
    cloud.fault = () => undefined;
    await ping();
    expect(cloud.runs.get('run-1')).toMatchObject({ status: 'failed', verdict: 'FAIL', reason: 'max-cycles' });
    cloud.runs.get('run-1')!.status = 'running';
    device.runsHint([{ runId: 'run-1', action: 'resend' }]);
    await ping();
    expect(cloud.runs.get('run-1')!.status).toBe('failed');
  });

  it.each(['stopped', 'Workflow run cancelled: Stop requested via dashboard /stop endpoint', null])('stopped on the computer itself (saved reason %j): the run is reported as failed, stopped', async (terminalReason) => {
    const o = start();
    await ping();
    Object.assign(sup.sprints.get(o.orderId)!, { phase: 'ended', end: { status: 'cancelled', verdict: null, terminalReason } });
    await ping();
    expect(cloud.runs.get('run-1')).toMatchObject({ status: 'failed', reason: 'stopped' });
  });
});

describe('what a heartbeat says', () => {
  it('the ability only while the supervisor of a project here answers; an empty list withdraws it', async () => {
    expect(device.heartbeat()).toEqual({});
    await ping();
    expect(device.heartbeat().supervisors).toHaveLength(1);
    sup.up = false;
    await ping();
    expect(device.heartbeat()).toEqual({ supervisors: [] });
    sup.up = true; sup.name = 'not of a project';
    await ping();
    expect(device.heartbeat()).toEqual({ supervisors: [] });
  });
  it('without an order there is no file and no request but the two reads, and no word to the supervisor but the question who it is', async () => {
    await ping(5);
    expect(cloud.requests.filter((r) => r !== 'GET /bootstrap')).toEqual(['GET /device/orders']);
    expect(new Set(sup.asked.map((a) => a.route))).toEqual(new Set(['GET /api/cloud-orders']));
    expect(fs.readdirSync(dir).filter((f) => f.startsWith('cloud-order'))).toEqual([]);
  });
});
