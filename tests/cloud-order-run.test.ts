/**
 * Sprint orders carried out, from the marker to the last report: the real
 * receiver, order log, runner and record of work against a simulated cloud
 * (the rules of the contract), a simulated supervisor and simulated processes.
 * A restart is a new device on the same files.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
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
  orders = new Map<string, Listed & { end?: string; body?: any; waiting?: string; why?: any }>();
  /** Every outcome, as it came. */
  outcomes: any[] = [];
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
    if (what === 'GET /bootstrap') return json(200, { commandKeys: [key.key], members: AGENTS.map((a) => ({ id: a.cloudMember!.id, deviceId: DEV, projectId: PROJ })), projects: [{ id: PROJ, supervisor: { memberId: 'mem-sup', generation: this.generation } }] });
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
    this.outcomes.push(body);
    const run = this.runs.get((o.payload.body.args as any).runId)!;
    const isStart = o.payload.body.cmd === 'startSprint';
    if (o.end) { if (o.end !== body.state) return err(409, 'order.closed'); if (body.notEnded) { run.notEnded = body.notEnded; o.body = body; } return json(200, {}); }
    if (body.state === 'received') { o.state = 'received'; o.waiting = body.waiting?.code; o.why = body.waiting; return json(200, {}); }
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
  noBacklog = false;
  findings: { level: string; code: string; sentence?: string; member?: string; members?: string[] }[] = [];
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
    if (route === 'GET /api/cloud-orders') return json(200, { version: 1, storeId: this.storeId, supervisor: this.name, ...(this.noBacklog ? { noBacklog: true } : {}), reserved: [...this.reserved, ...[...this.sprints].filter(([, s]) => s.phase === 'running').map(([id, s]) => ({ sprintId: `cloud-${id}`, members: s.members }))], strays: this.strays, ...(this.damaged ? { damaged: this.damaged } : {}) });
    if (this.damaged) return json(503, { error: 'x', code: 'orders_damaged' });
    let m = /^POST \/api\/cloud-runs\/([^/]+)\/stop$/.exec(route);
    if (m) {
      this.stopped.add(m[1]);
      const mine = [...this.sprints].filter(([, s]) => s.runId === m![1]);
      if (this.ended) for (const [, s] of mine) if (s.phase === 'running') { s.phase = 'ended'; s.end = { status: 'cancelled', terminalReason: 'stopped' }; }
      return json(200, { ended: this.ended, sprints: mine.map(([orderId]) => ({ orderId, sprintId: `cloud-${orderId}`, stop: { notEnded: this.notEnded } })), strays: this.strays });
    }
    if (/\/gave-up$/.test(route)) return json(200, { reported: true });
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
  asked: string[] = [];
  procs = new Map<number, { mark: string; dies: boolean }>();
  reachable = new Set(['L-a', 'L-b', 'L-sup']);
  killed: number[] = [];
  prompts = new Map<string, string | null>();
  origins: Record<string, string> = {};
  git: string[] = [];
  /** `git remote get-url origin` of a member fails so; `remotes`: what `git remote` lists then. */
  broken: Record<string, { stderr: string; remotes?: string; gone?: boolean }> = {};
  online: Record<string, boolean> = {};
  renewable: (a: Agent, url: string | null) => boolean = () => false;
  /** `git ls-remote` fails, and origin/HEAD is not set: these are the branches of the last fetch. */
  fetched: string[] | null = null;
  specs = '+refs/heads/*:refs/remotes/origin/*\n';
  /** Members that give no answer at all. */
  silent = new Set<string>();
  /** What `git symbolic-ref` answers all the same. */
  head: string | null = null;
  /** What a shell profile writes to stderr at each command. */
  noise = '';
  asksDefault: (url: string) => string | null = () => null;
  /** Runs while something is being ended on a member. */
  ending: (memberId: string) => void = () => {};
  exec = async (agent: Agent, command: string): Promise<{ stdout: string }> => {
    if (!this.reachable.has(agent.id)) throw new Error('unreachable');
    if (!command.includes('fleet-work-end')) {
      const pids = [...command.match(/for p in ([\d ]+);/)![1].matchAll(/\d+/g)].map(Number);
      return { stdout: pids.map((p) => `fleet-work ${p} ${this.procs.get(p)?.mark ?? 'gone'};`).join('\n') };
    }
    this.ending(agent.id);
    const [, pid, mark] = command.match(/"\$\(id (\d+)\)" = "([^"]+)"/)!;
    const p = this.procs.get(Number(pid));
    if (p?.mark === mark && p.dies) { this.procs.delete(Number(pid)); this.killed.push(Number(pid)); }
    return { stdout: `${this.procs.get(Number(pid))?.mark === mark ? `fleet-work ${pid} ${mark};\n` : ''}fleet-work-end\n` };
  };
  run = async (agent: Agent, command: string) => {
    this.git.push(command);
    this.asked.push(`${agent.id} ${command}`);
    if (this.silent.has(agent.id)) throw new Error('timed out');
    const bad = this.broken[agent.id];
    if (bad && command === 'git remote') return bad.remotes === undefined ? { code: 128, stdout: '', stderr: bad.stderr } : { code: 0, stdout: bad.remotes, stderr: '' };
    if (bad && command.includes('get-url')) return { code: 2, stdout: '', stderr: bad.stderr };
    if (this.head !== null && command.includes('symbolic-ref')) return { code: 0, stdout: this.head, stderr: '' };
    if (this.fetched && /ls-remote|symbolic-ref/.test(command)) return { code: 128, stdout: '', stderr: 'fatal: Authentication failed' };
    if (this.fetched && command.startsWith('git config')) return { code: 0, stdout: this.specs, stderr: '' };
    if (this.fetched && command.startsWith('git branch')) return { code: 0, stdout: this.fetched.map((b) => `  origin/${b}\n`).join(''), stderr: '' };
    if (command.includes('ls-remote')) return { code: 0, stdout: 'ref: refs/heads/main\tHEAD\nabc\tHEAD\n' };
    if (command === 'echo fleet-here') return bad?.gone ? { code: 1, stdout: '', stderr: bad.stderr } : { code: 0, stdout: 'fleet-here\n', stderr: this.noise };
    return { code: 0, stdout: `${this.origins[agent.id] ?? 'git@git.example:acme/shop.git'}\n`, stderr: this.noise };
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
    supervisor: createOrderSupervisor({ fetch: sup.fetch, port: () => 8787 }), work, listMembers: () => AGENTS, runOnMember: members.run, online: (a) => members.online[a.id] ?? false, mayRenewAccess: (a, url) => members.renewable(a, url), askDefaultBranch: async (url) => members.asksDefault(url),
    runningPrompt: (id) => members.prompts.get(id), log: (m) => lines.push(m), now: () => clock, monotonic: () => clock,
  });
  device = createCloudOrders({ fetch: cloud.fetch, readCredentials: () => CREDS, log: (m) => lines.push(m), now: () => clock, monotonic: () => clock, random: () => 1, dir, syncOn: () => true, runner });
}
/** Every `problems` a heartbeat sent in this test. */
let problems: unknown[];
function beat() { const b = device.heartbeat(); problems.push(b.problems); return b; }
/** Some pings of the cloud (n), far enough apart for every wait. */
async function ping(n = 1, ms = 11 * 60_000): Promise<void> {
  for (let i = 0; i < n; i++) { clock += ms; device.marker(cloud.seq); await device.idle(); }
}
const log = () => new OrderLog(CREDS, { file: path.join(dir, 'cloud-orders.json'), now: () => clock });
const start = (over: Record<string, unknown> = {}, body: Record<string, unknown> = {}) => cloud.give(signedOrder(key, 'startSprint', clock, { args: startArgs(over), ...body }));
/** The orders the supervisor was told were given up. */
const gaveUp = () => sup.asked.map((a) => a.route).filter((x) => x.endsWith('/gave-up'));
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
  problems = [];
  clock = T; lines = []; unconfirmed = false; currentPid = undefined;
  cloud = new FakeCloud(); sup = new FakeSupervisor(); members = new Members();
  boot();
});
afterEach(() => {
  device.stop();
  // Nothing of a credential, a signature or a nonce is ever said.
  expect(lines.join('\n')).not.toMatch(/fc_secret|nonce-\d|tok-/);
  // Nor does a folder, an address or a login ever leave the computer as a reason.
  const told = JSON.stringify([cloud.outcomes.map((o) => [o.message, o.waiting?.message]), problems]);
  expect(told).not.toMatch(/:\/\/|git@|fc_secret|[A-Za-z]:[\\/]|["' (]\/[a-z]/);
  expect(told).not.toContain(JSON.stringify(dir).slice(1, -1));
  for (const o of cloud.outcomes) expect((o.message ?? o.waiting?.message ?? '').length).toBeLessThanOrEqual(500);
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
    ['the supervisor has no member yet', () => { sup.name = null; }, 'backlog_member_not_ready'],
    ['the supervisor has no backlog', () => { sup.name = null; sup.noBacklog = true; }, 'supervisor_other'],
    ['the supervisor of another project runs', () => { sup.name = 'somebody'; }, 'supervisor_other'],
    ['the supervisor changed its member during the check', () => { sup.refuse = { status: 503, code: 'supervisor_other' }; }, 'supervisor_other'],
    ['the fleet server does not answer the supervisor', () => { sup.findings = [{ level: 'error', code: 'fleet_server_stopped' }]; }, 'fleet_server_stopped'],
    ['a sprint has a member', () => { sup.reserved = [{ sprintId: 'local-1', members: ['Checker'] }]; }, 'member_busy'],
    ['a prompt without a sprint runs on a member', () => { members.prompts.set('L-a', null); }, 'member_busy'],
    ['a prompt of a local sprint runs on a member', () => { members.prompts.set('L-a', 'feat-x-1'); }, 'member_busy'],
    ['the check of the supervisor sees a busy member', () => { sup.findings = [{ level: 'warning', code: 'member_busy' }]; }, 'member_busy'],
    ['the item is in use', () => { sup.findings = [{ level: 'error', code: 'item_in_use' }]; }, 'item_in_use'],
    ['a member does not answer', () => { sup.findings = [{ level: 'error', code: 'member_offline' }]; }, 'member_offline'],
    ['the supervisor cannot read its orders', () => { sup.damaged = '/sup/cloud-orders.json'; }, 'order_record_damaged'],
    ['the supervisor is starting', () => { sup.refuse = { status: 503, code: 'supervisor_starting' }; }, 'supervisor_off'],
  ])('%s: it waits, unclaimed, and starts when that is over', async (_n, set, code) => {
    set();
    const o = start();
    await ping(3);
    expect([cloud.says(o), cloud.runs.get('run-1')!.status, sup.spawned.length]).toEqual([`received:${code}`, 'waiting', 0]);
    expect(cloud.count('/outcome')).toBe(2);
    sup.up = true; sup.name = 'boss'; sup.noBacklog = false; sup.reserved = []; sup.findings = []; sup.refuse = null; sup.damaged = undefined; members.prompts.clear();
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
  it('a start that waited is refused for good: the supervisor hears that it was given up, once; one that never asked for a start says nothing', async () => {
    sup.startRefuse = { status: 409, findings: [{ level: 'error', code: 'member_in_use' }] };
    const o = start();
    await ping(2);
    expect(gaveUp()).toEqual([]);
    sup.startRefuse = { status: 409, findings: [{ level: 'error', code: 'tool_missing' }] };
    await ping(4, 60_000);
    expect([cloud.says(o), gaveUp()]).toEqual(['refused:tool_missing', [`POST /api/cloud-orders/${o.orderId}/gave-up`]]);
    sup.startRefuse = null;
    sup.findings = [{ level: 'error', code: 'tool_missing' }];
    start({ runId: 'run-2' });
    await ping(2);
    expect(gaveUp()).toHaveLength(1);
  });
  it('a member got busy between the check and the launch: it stays claimed, waits, and is started once', async () => {
    sup.startRefuse = { status: 409, findings: [{ level: 'error', code: 'member_in_use' }] };
    const o = start();
    await ping(2);
    expect([cloud.says(o), cloud.runs.get('run-1')!.status]).toEqual(['received:member_busy', 'running']);
    sup.startRefuse = null;
    await ping(2);
    expect([cloud.says(o), sup.spawned.length]).toEqual(['applied', 1]);
    expect(gaveUp()).toEqual([]);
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

  it('the launch never arrived, and a stop came: refused at once, without another look at the members or a claim', async () => {
    const o = start();
    sup.fault = (r) => (r.endsWith('/start') ? 'drop' : undefined);
    await ping();
    expect(log().get(o.orderId)!.state).toBe('applying');
    sup.fault = () => undefined;
    const s = stop();
    sup.asked = []; members.asked = [];
    await ping(2);
    expect([cloud.says(s), log().get(o.orderId)!.state, log().get(o.orderId)!.error!.code]).toEqual(['applied', 'refused', 'stopped']);
    expect([sup.asked.filter((a) => /\/(check|start)$/.test(a.route)), members.asked, sup.spawned]).toEqual([[], [], []]);
  });
  it('a supervisor that is too old for the stop: the stop says so and waits', async () => {
    start();
    await ping();
    const real = sup.fetch;
    const s = stop();
    sup.fetch = async (input, init) => (String(input).endsWith('/stop') ? json(404, {}) : real(input, init));
    boot();
    await ping();
    expect(cloud.of(s).why).toEqual({ code: 'run_unknown', message: expect.stringMatching(/too old for orders of the cloud\. Wait until no sprint runs, or stop it/) });
    sup.fetch = real;
    boot();
    await ping();
    expect(cloud.says(s)).toBe('applied');
  });
  it('the answer of the launch was lost, and a stop came first: its sprint is found, and its run counts as cancelled', async () => {
    const o = start();
    sup.fault = (r) => (r.endsWith('/start') ? 'lost' : r.startsWith('GET') && r.includes(o.orderId) ? 'drop' : undefined);
    await ping();
    expect(log().get(o.orderId)!.state).toBe('applying');
    sup.fault = () => undefined;
    const s = stop();
    await ping(2);
    expect([cloud.says(s), log().get(o.orderId)]).toEqual(['applied', expect.objectContaining({ state: 'applied', runEnd: { status: 'cancelled', reported: true } })]);
    expect([cloud.count('/report'), device.heartbeat().runs]).toEqual([0, undefined]);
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
    cloud.seq++;
    sup.sprints.clear();
    await ping(2);
    expect([cloud.says(o), sup.spawned.length]).toEqual(['applied', 1]);
  });

  it.each<[string, () => void, string]>([
    ['refused', () => { sup.findings = [{ level: 'error', code: 'base_branch_missing' }]; }, 'refused:base_branch_missing'],
    ['started', () => {}, 'applied'],
  ])('%s in the round that told it as received: the list is not asked for again, and nothing is told twice', async (_n, set, end) => {
    set();
    const o = start();
    await ping();
    expect(cloud.says(o)).toBe(end);
    const told = cloud.outcomes.length;
    await ping(3);
    expect([cloud.count('GET /device/orders'), cloud.outcomes.length]).toEqual([1, told]);
  });

  it('the answer that ended it got lost: it is told again, once', async () => {
    sup.findings = [{ level: 'error', code: 'base_branch_missing' }];
    const o = start();
    let lost = 0;
    cloud.fault = (what, body) => (what.endsWith('/outcome') && body.state === 'refused' && !lost++ ? 'drop' : undefined);
    await ping(4, 60_000);
    expect(cloud.says(o)).toBe('refused:base_branch_missing');
    expect(lost).toBe(2);
  });

  it('claimed here, then ended by the cloud before the launch: not started', async () => {
    sup.startRefuse = { status: 409, findings: [{ level: 'error', code: 'member_in_use' }] };
    const o = start();
    await ping();
    cloud.of(o).end = 'replaced'; cloud.runs.get('run-1')!.status = 'failed'; cloud.seq++;
    sup.startRefuse = null;
    await ping(2);
    expect([sup.spawned.length, log().get(o.orderId)!.state]).toEqual([0, 'refused']);
    expect(gaveUp()).toEqual([`POST /api/cloud-orders/${o.orderId}/gave-up`]);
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
    expect(cloud.of(s).body).toEqual({ state: 'applied', notEnded: ['mem-a', 'mem-b'], message: expect.stringMatching(/^member "builder": process 501 .*; member "checker": process 502 /) });
    boot();
    await ping(2);
    members.reachable.add('L-a');
    await ping();
    expect([cloud.runs.get('run-1')!.notEnded, members.killed]).toEqual([['mem-b'], [501]]);
    expect(cloud.of(s).body.message).toMatch(/^member "checker": process 502 /);
    members.reachable.add('L-b');
    boot();
    await ping();
    expect([cloud.runs.get('run-1')!.notEnded, members.killed]).toEqual([[], [501, 502]]);
    expect(cloud.of(s).body).toEqual({ state: 'applied', notEnded: [] });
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
    expect(cloud.of(again).body).toEqual({ state: 'applied', notEnded: ['mem-a'], message: expect.stringContaining('process 501') });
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
    expect(cloud.of(s).body).toEqual({ state: 'applied', notEnded: ['mem-a'], message: expect.stringContaining('member "builder": ') });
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
    expect(cloud.of(s).body).toEqual({ state: 'applied', notEnded: ['mem-a'], message: expect.stringContaining('member "builder": ') });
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
  it.each<[string, string | null]>([['a person', null], ['a local sprint', 'my-local-sprint']])('while it is ended on one member, a prompt of %s starts on the next: it is left alone, and the start waits', async (_n, by) => {
    const o = start();
    await ping();
    await prompt(o, 'L-a', 501);
    await prompt(o, 'L-b', 502);
    Object.assign(sup.sprints.get(o.orderId)!, { phase: 'ended', end: { status: 'failed', terminalReason: 'crashed' } });
    boot();
    await ping();
    const ended = vi.spyOn(work, 'end');
    members.ending = (id) => { if (id === 'L-a') members.prompts.set('L-b', by); };
    const next = start({ runId: 'run-2' });
    await ping();
    expect(cloud.of(next).why).toEqual({ code: 'member_busy', message: 'another prompt runs on "checker"', members: ['mem-b'] });
    expect([members.prompts.get('L-b'), ended.mock.calls, members.killed, sup.spawned.length]).toEqual([by, [[`cloud-${o.orderId}`, 'L-a']], [501], 1]);
    members.ending = () => {};
    members.prompts.delete('L-b');
    await ping();
    expect([cloud.says(next), members.killed]).toEqual(['applied', [501, 502]]);
  });
  it('the same on a member that nothing was left on: the run is not even claimed', async () => {
    const o = start();
    await ping();
    await prompt(o, 'L-a', 501);
    Object.assign(sup.sprints.get(o.orderId)!, { phase: 'ended', end: { status: 'failed', terminalReason: 'crashed' } });
    boot();
    await ping();
    members.ending = () => { members.prompts.set('L-b', null); };
    const next = start({ runId: 'run-2' });
    await ping();
    expect([cloud.says(next), cloud.requests.filter((r) => r.includes('run-2') && r.endsWith('/claim')), members.killed]).toEqual(['received:member_busy', [], [501]]);
  });
  it('the same between two leftovers of one member; and nothing that is not of an order is ever ended', async () => {
    const o = start();
    await ping();
    await prompt(o, 'L-a', 501);
    Object.assign(sup.sprints.get(o.orderId)!, { phase: 'ended', end: { status: 'failed', terminalReason: 'crashed' } });
    const older = { orderId: '2'.repeat(26) } as Listed;
    await prompt(older, 'L-a', 503);
    boot();
    await ping();
    members.ending = () => { members.prompts.set('L-a', null); };
    const next = start({ runId: 'run-2' });
    await ping();
    expect([cloud.says(next), members.killed.length, members.prompts.get('L-a')]).toEqual(['received:member_busy', 1, null]);
    members.prompts.set('L-b', 'my-local-sprint');
    expect([await work.end('my-local-sprint', 'L-b'), await work.end(null as unknown as string, 'L-a'), members.prompts.get('L-b')]).toEqual(['unknown', 'unknown', 'my-local-sprint']);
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
    expect(beat()).toEqual({ supervisors: [], problems: [{ code: 'supervisor_off', message: expect.stringContaining(os.hostname()), members: ['mem-sup'] }] });
    sup.up = true; sup.name = 'not of a project';
    await ping();
    expect(beat()).toEqual({ supervisors: [], problems: [{ code: 'supervisor_other', message: expect.stringContaining('runs for "not of a project"'), members: ['mem-sup'] }] });
    sup.name = 'boss';
    await ping();
    expect(beat()).not.toHaveProperty('problems');
  });
  it('without an order there is no file and no request but the two reads, and no word to the supervisor but the question who it is', async () => {
    await ping(5);
    expect(cloud.requests.filter((r) => r !== 'GET /bootstrap')).toEqual(['GET /device/orders']);
    expect(new Set(sup.asked.map((a) => a.route))).toEqual(new Set(['GET /api/cloud-orders']));
    expect(fs.readdirSync(dir).filter((f) => f.startsWith('cloud-order'))).toEqual([]);
  });
});

describe('what a person is told', () => {
  const reports = () => cloud.count('/outcome');

  it.each<[string, () => void, object]>([
    ['a local sprint has two members', () => { sup.reserved = [{ sprintId: 'feat-x-1', members: ['Checker', 'builder'] }]; }, { code: 'member_busy', message: 'sprint feat-x-1 works on "builder"; sprint feat-x-1 works on "checker"', members: ['mem-a', 'mem-b'] }],
    ['a prompt of a person', () => { members.prompts.set('L-b', null); }, { code: 'member_busy', message: 'another prompt runs on "checker"', members: ['mem-b'] }],
    ['a sprint has a member, as the supervisor says it', () => { sup.findings = [{ level: 'error', code: 'member_in_use', sentence: "member overlap rejects launch: sprint 's-1' already claims [builder] (release it with POST /api/reservations/s-1/force-release (admin role))" }]; }, { code: 'member_busy', message: 'sprint s-1 works on "builder"', members: ['mem-a'] }],
    ['an item is in use', () => { sup.findings = [{ level: 'error', code: 'item_in_use', sentence: "issue-scope overlap rejects launch: sprint 's-1' already claims [shop-1]" }]; }, { code: 'item_in_use', message: "sprint 's-1' already claims [shop-1]" }],
    ['a member is off, and the reason has a folder', () => { sup.findings = [{ level: 'error', code: 'member_offline', member: 'builder', sentence: "Member 'builder' cannot be used: no such folder /home/me/w." }]; }, { code: 'member_offline', message: '"builder" cannot be used: it does not answer, its work folder is missing, or it must be registered again', members: ['mem-a'] }],
    ['the backlog member, with a raw error', () => { sup.findings = [{ level: 'error', code: 'backlog_member_not_ready', sentence: 'not ready: ENOENT C:/x' }]; }, { code: 'backlog_member_not_ready', message: 'the supervisor cannot work with the backlog of a member yet' }],
    ['the record of the supervisor is damaged', () => { sup.damaged = '/sup/cloud-orders.json'; }, { code: 'order_record_damaged', message: expect.stringContaining('"cloud-orders.json" of the supervisor') }],
    ['the record of work is damaged', () => { fs.writeFileSync(path.join(dir, 'cloud-order-work.json'), '{'); boot(); }, { code: 'work_record_damaged', message: expect.stringContaining('"cloud-order-work.json" of the fleet server') }],
    ['no clone', () => { members.broken['L-a'] = { stderr: 'fatal: not a git repository (or any of the parent directories): .git' }; }, { code: 'origin_unreadable', message: 'the work folder of "builder" is no git clone', members: ['mem-a'] }],
    ['a clone without origin, and one whose origin is a folder', () => { members.broken['L-a'] = { stderr: "error: No such remote 'origin'", remotes: 'upstream\n' }; members.origins['L-b'] = '/srv/git/shop.git'; }, { code: 'origin_missing', message: 'the clone of "builder" has no git remote "origin"; the git remote "origin" of "checker" is not an address on a git server', members: ['mem-a'] }],
    ['origin is a folder', () => { members.origins['L-b'] = 'C:/git/shop.git'; }, { code: 'origin_not_on_server', message: 'the git remote "origin" of "checker" is not an address on a git server', members: ['mem-b'] }],
    ['origin cannot be read', () => { members.broken['L-a'] = { stderr: 'fatal: bad config line 3 in file /w/.git/config' }; }, { code: 'origin_unknown', message: 'the address of the git remote "origin" could not be read on "builder"', members: ['mem-a'] }],
    ['a member that does not answer', () => { members.silent.add('L-a'); }, { code: 'member_offline', message: '"builder" does not answer, or its work folder is missing', members: ['mem-a'] }],
    ['the folder is gone', () => { members.broken['L-a'] = { stderr: 'sh: 1: cd: can\'t cd to /w/builder', gone: true }; }, { code: 'member_offline', message: '"builder" does not answer, or its work folder is missing', members: ['mem-a'] }],
    ['two members cannot ask the repository: a warning for a local start, a wait for an order', () => { sup.findings = [{ level: 'warning', code: 'base_branch_unverified', members: ['Builder', 'checker', 'not registered'], sentence: "builder: fatal: could not read from https://me:fc_secret@git.example/x" }]; }, { code: 'repository_unreadable', message: '"Builder", "checker" could not ask the repository for the base branch', members: ['mem-a', 'mem-b'] }],
  ])('waiting: %s; the same text is not told again, also after a restart', async (_n, set, why) => {
    set();
    const o = start();
    await ping(3);
    expect(cloud.of(o).why).toEqual(why);
    const before = reports();
    await ping(5, 15_000);
    boot();
    await ping(2);
    expect([reports(), sup.spawned.length]).toEqual([before, 0]);
  });

  describe('a member that cannot ask the repository', () => {
    const unread = (...names: string[]) => [{ level: 'warning' as const, code: 'base_branch_unverified', members: names, sentence: 'fatal: Authentication failed' }];
    it('the sprint may renew its access: it starts at once', async () => {
      members.renewable = (_a, url) => url === 'https://git.example/acme/shop.git';
      members.origins = { 'L-a': 'https://git.example/acme/shop.git', 'L-b': 'https://git.example/acme/shop.git' };
      sup.findings = unread('builder', 'checker');
      const o = start();
      await ping();
      expect(cloud.says(o)).toBe('applied');
    });
    it('of two only one may be renewed: it waits for the other alone, and starts by itself after that was repaired', async () => {
      members.renewable = (a) => a.id === 'L-a';
      sup.findings = unread('builder', 'checker');
      const o = start();
      await ping(3);
      expect([cloud.of(o).why, sup.spawned.length]).toEqual([{ code: 'repository_unreadable', message: '"checker" could not ask the repository for the base branch', members: ['mem-b'] }, 0]);
      sup.findings = unread('builder');
      // Nothing tells of it: it is looked at again after 5 minutes at the latest.
      await ping(1, 5 * 60_000);
      expect(cloud.says(o)).toBe('applied');
    });
    it('no answer once: it starts at the first round after 30 seconds', async () => {
      sup.findings = unread('checker');
      const o = start();
      await ping();
      sup.findings = [];
      await ping(1, 15_000);
      expect(cloud.says(o)).toBe('received:repository_unreadable');
      await ping(1, 15_000);
      expect(cloud.says(o)).toBe('applied');
    });
    it('a supervisor that does not name the members, or names one that is not known here: it goes on', async () => {
      sup.findings = [{ level: 'warning', code: 'base_branch_unverified', sentence: 'x' }, ...unread('nobody')];
      const o = start();
      await ping();
      expect(cloud.says(o)).toBe('applied');
    });
    it('the default branch cannot be asked for: a branch that the last fetch did not bring is not it; one that it brought waits', async () => {
      members.renewable = () => true;
      members.fetched = ['main', 'develop'];
      const o = start();
      await ping();
      expect(cloud.says(o)).toBe('applied');
      // A clone that leaves branches out may have left out the default one.
      members.specs = '+refs/heads/*:refs/remotes/origin/*\n^refs/heads/feat/*\n';
      const n = start({ runId: 'run-9' });
      sup.sprints.clear();
      await ping();
      expect(cloud.says(n)).toBe('received:default_branch_unknown');
      cloud.of(n).end = 'expired';
      members.specs = '+refs/heads/*:refs/remotes/origin/*\n';
      members.fetched = ['main', 'feat/x'];
      const p = start({ runId: 'run-2' });
      await ping();
      expect(cloud.of(p).why).toEqual({ code: 'default_branch_unknown', message: '"boss" could not read the default branch of the repository, and a sprint never works on that branch. Repair the git access of this member', members: ['mem-sup'] });
      // The App of this server does not need the sign-in of the member.
      const asked: string[] = [];
      members.asksDefault = (url) => { asked.push(url); return 'main'; };
      sup.sprints.clear();
      await ping();
      expect([cloud.says(p), asked]).toEqual(['applied', ['https://git.example/acme/shop']]);
      members.asksDefault = () => 'feat/x';
      sup.sprints.clear();
      const q = start({ runId: 'run-3' });
      await ping();
      expect(cloud.says(q)).toBe('refused:branch_not_allowed');
    });
  });

  it('an order on the default branch is refused, also with an expired token, no App and other text before the answer', async () => {
    members.fetched = ['develop'];
    for (const [i, head] of ['origin/main\n', 'Welcome\norigin/main\n', 'Welcome\r\norigin/main\r\nbye\r\n'].entries()) {
      members.head = head;
      const o = start({ branch: 'main', base: 'develop', runId: `run-${i + 1}` });
      await ping();
      expect(cloud.says(o)).toBe('refused:branch_not_allowed');
    }
    // One that is not understood says nothing: not that it is another branch either.
    members.head = 'Welcome\n';
    const o = start({ branch: 'main', base: 'develop', runId: 'run-4' });
    await ping();
    expect([cloud.says(o), sup.spawned.length]).toEqual(['received:default_branch_unknown', 0]);
  });
  it('an address with other text around it is no answer: it waits and is not refused as another repository', async () => {
    members.origins['L-a'] = 'git@git.example:acme/shop.git\nbye';
    const o = start();
    await ping();
    expect(cloud.says(o)).toBe('received:origin_unknown');
  });

  it('a shell profile that complains about another folder: the member is there, and it starts', async () => {
    members.noise = "/home/me/.bashrc: line 3: cd: /old/project: No such file or directory\nSet-Location : Cannot find path 'C:/old' because it does not exist.\n+ FullyQualifiedErrorId : PathNotFound";
    const o = start();
    await ping();
    expect(cloud.says(o)).toBe('applied');
    // Also when git has something else to say.
    members.broken['L-a'] = { stderr: `${members.noise}\nerror: No such remote 'origin'`, remotes: 'upstream\n' };
    const p = start({ runId: 'run-2' });
    await ping();
    expect(cloud.says(p)).toBe('received:origin_missing');
  });

  it('a member that answers, but not so that it is understood: the address is not known', async () => {
    const run = members.run;
    members.run = async (a, c) => { if (a.id === 'L-a') throw Object.assign(new Error('x'), { answered: true }); return run(a, c); };
    boot();
    const o = start();
    await ping();
    expect(cloud.says(o)).toBe('received:origin_unknown');
  });
  it('a member that gives no answer is in no problem of a heartbeat', async () => {
    members.online = { 'L-a': true };
    members.silent.add('L-a');
    await ping(1, 1000);
    await expect.poll(() => members.asked.length).toBeGreaterThan(0);
    await device.idle();
    expect(device.heartbeat().problems).toBeUndefined();
  });
  it('the fleet log has the whole of a long finding, in one line', async () => {
    const o = start();
    sup.findings = [{ level: 'warning', code: 'base_branch_unverified', members: ['builder'], sentence: `Not every member could ask: ${'x'.repeat(600)}\nfatal: https://me:fc_secret@git.example/x: the end` }];
    await ping();
    expect(cloud.says(o)).toBe('received:repository_unreadable');
    const line = lines.filter((l) => l.includes('the set-up check found'));
    expect(line).toEqual([expect.stringMatching(/x{600}\?fatal: https:\/\/git\.example\/x: the end$/)]);
  });

  it('the fleet log has the answer of git to a member, without the login; the cloud does not', async () => {
    sup.findings = [{ level: 'warning', code: 'base_branch_unverified', members: ['builder'], sentence: 'builder: fatal: Authentication failed for https://me:fc_secret@git.example/x' }];
    const o = start();
    await ping(2);
    expect(lines.filter((l) => l.includes('Authentication failed for https://git.example/x'))).toHaveLength(1);
    expect(lines.join() + JSON.stringify(cloud.of(o))).not.toContain('fc_secret');
    expect(JSON.stringify(cloud.of(o).why)).not.toContain('git.example');
  });

  it('it is told again when the text or the set of members changes, and not when only their order does', async () => {
    const busy = (...names: string[]) => { sup.findings = [{ level: 'warning', code: 'base_branch_unverified', members: names }]; };
    busy('builder');
    const o = start();
    await ping(2);
    let before = reports();
    busy('builder', 'checker');
    await ping();
    expect([reports() - before, cloud.of(o).why.members]).toEqual([1, ['mem-a', 'mem-b']]);
    before = reports();
    const file = path.join(dir, 'cloud-orders.json');
    const doc = JSON.parse(fs.readFileSync(file, 'utf8'));
    doc.orders[o.orderId].waitingTold.members.reverse();
    fs.writeFileSync(file, JSON.stringify(doc));
    await ping(2);
    expect(reports()).toBe(before);
  });

  it('refused: every finding that counts is in one text, with the code of the first; no address, folder or output leaves', async () => {
    sup.findings = [
      { level: 'warning', code: 'deploy_file_missing', sentence: 'not said' },
      { level: 'error', code: 'item_in_use', sentence: "sprint 's-1' already claims [shop-1]" },
      { level: 'error', code: 'origin_differs', members: ['builder', 'checker'], sentence: 'builder = https://me:fc_secret@git.example/a, checker = git@git.example:b' },
      { level: 'error', code: 'tool_missing', member: 'checker', sentence: "'bd' is not installed on member 'checker' or not on its PATH." },
      { level: 'error', code: 'brand_new_check', member: 'builder', sentence: 'see /home/me/secret for git@git.example:x' },
      { level: 'error', code: 'tool_version', member: 'builder', sentence: "Member 'builder' has bd in C:/tools/bd" },
    ];
    const o = start();
    await ping();
    expect(cloud.of(o).body).toEqual({
      state: 'refused', code: 'origin_differs', members: ['mem-a', 'mem-b'],
      message: 'the git remote "origin" is not the same address, written the same way, on "builder", "checker" (a clone of another repository: use another member or a new clone); \'bd\' is not installed on member \'checker\' or not on its PATH; the set-up check of the supervisor found a problem; the fleet log of that computer has more; a tool on "builder" has a version that does not fit; sprint \'s-1\' already claims [shop-1]',
    });
  });
  it('a gate of an item: the code of the contract, and the item', async () => {
    sup.findings = [{ level: 'error', code: 'relaunch_gate', sentence: "relaunch of 'shop-1' refused: its prior incarnation ended with FAIL in /x" }];
    const o = start();
    await ping();
    expect(cloud.of(o).body).toEqual({ state: 'refused', code: 'last_start_failed', message: 'shop-1: the last start of these items failed; look at that sprint, then start again and confirm it' });
  });
  it('of a long list only 500 characters are sent', async () => {
    sup.findings = Array.from({ length: 40 }, (_, i) => ({ level: 'error', code: 'tool_missing', member: `m${i}`, sentence: `'bd' is not installed on member 'm${i}'.` }));
    const o = start();
    await ping();
    expect([cloud.of(o).body.message.length, cloud.of(o).body.members]).toEqual([500, undefined]);
  });
  it('the claim is final: the code and the message of the cloud', async () => {
    cloud.fault = (w) => (w.endsWith('/claim') ? json(409, { error: { code: 'run.members-missing', message: 'A member was removed.' } }) : undefined);
    const o = start();
    await ping();
    expect(cloud.of(o).body).toEqual({ state: 'refused', code: 'run.members-missing', message: 'A member was removed.' });
  });
  it('a stop that cannot be judged says why', async () => {
    start();
    await ping();
    sup.ended = false;
    const s = stop();
    await ping();
    expect(cloud.of(s).why).toEqual({ code: 'run_unknown', message: expect.stringContaining('did not see the sprint process end yet') });
  });

  it('an older cloud refuses the new fields: the old form is sent once more, and then nothing is repeated', async () => {
    cloud.fault = (w, b) => (w.endsWith('/outcome') && ((b.message !== undefined && b.state !== 'refused') || b.members || b.waiting?.message || b.waiting?.members) ? err(400, 'bad_args') : undefined);
    members.prompts.set('L-a', null);
    const o = start();
    await ping();
    expect(cloud.of(o).why).toEqual({ code: 'member_busy' });
    const before = reports();
    await ping(3);
    expect(reports()).toBe(before);
    members.prompts.clear();
    sup.findings = [{ level: 'error', code: 'tool_missing', member: 'builder' }];
    await ping();
    expect(cloud.of(o).body).toEqual({ state: 'refused', code: 'tool_missing', message: 'a tool is missing on "builder"' });
    sup.findings = [];
    cloud.runs.get('run-1')!.status = 'waiting';
    const p = start({ orderNo: 3 });
    await ping();
    await prompt(p, 'L-a', 501);
    members.reachable.clear();
    const s = stop();
    await ping();
    expect(cloud.of(s).body).toEqual({ state: 'applied', notEnded: ['mem-a'] });
  });
});

describe('an order log of another version', () => {
  const edit = (change: (orders: Record<string, any>) => void) => {
    const file = path.join(dir, 'cloud-orders.json');
    const doc = JSON.parse(fs.readFileSync(file, 'utf8'));
    change(doc.orders);
    fs.writeFileSync(file, JSON.stringify(doc));
  };
  it('an older one, with a code only, is read; the text is told once', async () => {
    members.prompts.set('L-a', null);
    const o = start();
    await ping();
    edit((orders) => { delete orders[o.orderId].waitingTold; });
    boot();
    let before = cloud.count('/outcome');
    await ping();
    expect([cloud.count('/outcome') - before, cloud.of(o).why.message]).toEqual([1, 'another prompt runs on "builder"']);
    before = cloud.count('/outcome');
    await ping(3);
    expect(cloud.count('/outcome')).toBe(before);
  });
  it('an older version reads the new one: the format and `waiting` are as before; what it wrote since then counts', async () => {
    members.prompts.set('L-a', null);
    const o = start();
    await ping();
    const doc = JSON.parse(fs.readFileSync(path.join(dir, 'cloud-orders.json'), 'utf8'));
    expect([doc.version, doc.orders[o.orderId].waiting]).toEqual([1, 'member_busy']);
    // It knows no waitingTold and leaves it as it is.
    edit((orders) => { orders[o.orderId].waiting = 'supervisor_off'; });
    boot();
    const before = cloud.count('/outcome');
    await ping();
    expect([cloud.count('/outcome') - before, cloud.of(o).why.code]).toEqual([1, 'member_busy']);
  });
  it('a refusal and a stop of an older version are answered as they were written', async () => {
    const o = start({ branch: 'main' });
    await ping();
    edit((orders) => { orders[o.orderId].error = { code: 'branch_not_allowed', message: 'old' }; });
    delete cloud.of(o).end;
    boot();
    await ping();
    expect(cloud.of(o).body).toEqual({ state: 'refused', code: 'branch_not_allowed', message: 'old' });
  });
});

describe('the problems of a heartbeat', () => {
  const settle = () => new Promise((r) => setTimeout(r, 10));
  const codes = () => (beat().problems ?? []).map((p) => p.code);

  it('the damaged records, a lost sprint with its run, and nothing once they are over', async () => {
    const o = start();
    await ping();
    expect(codes()).toEqual([]);
    const kept = sup.sprints.get(o.orderId)!;
    sup.sprints.clear();
    await ping();
    expect(beat().problems).toEqual([{ code: 'sprint_lost', message: expect.stringContaining('no trace'), runId: 'run-1' }]);
    sup.damaged = '/sup/cloud-orders.json';
    fs.writeFileSync(path.join(dir, 'cloud-order-work.json'), '{');
    await ping();
    expect(codes()).toEqual(['order_record_damaged', 'work_record_damaged', 'sprint_lost']);
    sup.damaged = undefined; sup.sprints.set(o.orderId, kept);
    fs.rmSync(path.join(dir, 'cloud-order-work.json'));
    await ping();
    expect(codes()).toEqual([]);
  });
  it('orders that cannot be checked, the clock, an order of another version, and the log itself', async () => {
    const wrong = cloud.give(signedOrder(key, 'startSprint', clock + 24 * 3_600_000, { args: startArgs() }));
    const unknown = cloud.give(signedOrder(newKey(), 'startSprint', clock, { args: startArgs({ runId: 'run-2' }) }));
    await ping();
    expect(beat().problems).toEqual(expect.arrayContaining([{ code: 'clock_wrong' }, { code: 'orders_unchecked', message: expect.stringContaining('a key that this computer does not have') }]));
    expect(codes()).toHaveLength(2);
    for (const o of [wrong, unknown]) cloud.of(o).end = 'expired';
    cloud.seq++;
    await ping();
    expect(codes()).toEqual([]);

    const o = start();
    await ping();
    const file = path.join(dir, 'cloud-orders.json');
    const doc = JSON.parse(fs.readFileSync(file, 'utf8'));
    doc.orders[o.orderId].state = 'paused';
    fs.writeFileSync(file, JSON.stringify(doc));
    delete cloud.of(o).end;
    cloud.seq++;
    await ping();
    expect(beat().problems).toEqual([{ code: 'order_left_open', message: expect.stringContaining('another version'), runId: 'run-1' }]);

    fs.writeFileSync(file, JSON.stringify({ ...doc, version: 2 }));
    expect(codes()).toContain('order_log_unusable');
    expect(beat().problems![0].message).toContain('a newer version of apra-fleet wrote it');
    fs.writeFileSync(file, JSON.stringify(doc));
    expect(codes()).toEqual(['order_left_open']);
  });
  it('the log is locked: a problem only when it stays so', async () => {
    start();
    await ping();
    const o = start({ runId: 'run-2' });
    const lock = path.join(dir, 'cloud-orders.json.lock');
    fs.writeFileSync(lock, `${process.pid} other`);
    await ping();
    expect(codes()).toEqual([]);
    const later = new Date(Date.now() + 60_000);
    fs.utimesSync(lock, later, later);
    await ping();
    expect(codes()).toEqual(['order_log_unusable']);
    fs.rmSync(lock);
    await ping();
    expect(codes()).toEqual([]);
    expect(log().get(o.orderId)).toBeDefined();
  }, 30_000);
  it('the log was locked and works again, and the round fails for another reason: no problem of the log any more', async () => {
    start();
    await ping();
    const o = start({ runId: 'run-2' });
    const lock = path.join(dir, 'cloud-orders.json.lock');
    fs.writeFileSync(lock, `${process.pid} other`);
    const later = new Date(Date.now() + 60_000);
    fs.utimesSync(lock, later, later);
    await ping(2);
    expect(codes()).toEqual(['order_log_unusable']);
    fs.rmSync(lock);
    cloud.fault = (w) => (w.includes(o.orderId) ? err(401, 'device.invalid') : undefined);
    await ping();
    expect([log().get(o.orderId)!.state, codes()]).toEqual(['received', []]);
  }, 30_000);
  it('the supervisor has no trace of ten sprints: eight entries, one for each run', async () => {
    for (let i = 0; i < 10; i++) { const runId = `many-${i}`; cloud.runs.set(runId, { status: 'waiting' }); start({ runId }); await ping(); sup.sprints.clear(); }
    await ping();
    const list = beat().problems!;
    expect([list.length, new Set(list.map((p) => p.runId)).size]).toEqual([8, 8]);
  });

  it('members known to be online are looked at once an hour, sooner with a problem, and after a change of the folder; the others never', async () => {
    const cloudMachine = { ...member('L-c', 'burst', 'mem-c'), cloud: {} } as unknown as Agent;
    AGENTS.push(cloudMachine);
    try {
      members.online = { 'L-a': true, 'L-c': true };
      members.broken['L-a'] = { stderr: 'x', remotes: '' };
      await ping(1, 1000); await settle();
      expect(members.asked).toEqual(['L-a git remote get-url origin', 'L-a echo fleet-here', 'L-a git remote']);
      expect(beat().problems).toEqual([
        { code: 'origin_missing', message: 'the clone of "builder" has no git remote "origin"', members: ['mem-a'] },
      ]);
      await ping(9, 60_000); await settle();
      expect(members.asked).toHaveLength(3);
      // A person may have repaired it.
      await ping(1, 60_000); await settle();
      expect(members.asked).toHaveLength(6);
      const a = AGENTS.find((x) => x.id === 'L-a')!;
      const folder = a.workFolder;
      a.workFolder = '/w/other';
      expect(codes()).toEqual([]);
      delete members.broken['L-a'];
      await ping(1, 1000); await settle();
      a.workFolder = folder;
      expect(members.asked).toHaveLength(7);
      await ping(20, 60_000); await settle();
      expect(members.asked).toHaveLength(8);
      await ping(1, 61 * 60_000); await settle();
      expect(members.asked).toHaveLength(9);
      members.broken['L-a'] = { stderr: 'x', remotes: '' };
      await ping(1, 61 * 60_000); await settle();
      expect(codes()).toEqual(['origin_missing']);
      members.online = {};
      await ping(1, 66 * 60_000); await settle();
      expect(codes()).toEqual([]);
      expect(members.asked.some((x) => /L-(b|c|sup)/.test(x))).toBe(false);
    } finally { AGENTS.splice(AGENTS.indexOf(cloudMachine), 1); }
  });
  it('the end of a round and of a look says that the heartbeat may have changed', async () => {
    members.online = { 'L-a': true };
    members.broken['L-a'] = { stderr: 'x', remotes: '' };
    const told: string[][] = [];
    device.subscribe!(() => { told.push(codes()); });
    sup.up = false;
    await ping(1, 1000); await settle();
    expect(told.at(-1)).toEqual(expect.arrayContaining(['supervisor_off', 'origin_missing']));
    device.stop();
    const n = told.length;
    await ping();
    expect(told).toHaveLength(n);
  });
  it('a look that never answers or fails holds up no round, no beat and no order', async () => {
    members.online = { 'L-a': true, 'L-b': true, 'L-sup': true };
    const run = members.run;
    let hang = true;
    members.run = async (a, c) => { if (hang) { if (a.id === 'L-a') return new Promise(() => {}); throw new Error('lost'); } return run(a, c); };
    boot();
    await ping(2); await settle();
    expect(codes()).toEqual([]);
    hang = false;
    const o = start();
    await ping();
    expect(cloud.says(o)).toBe('applied');
  });
});
