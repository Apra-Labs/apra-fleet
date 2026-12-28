/** A made-up cloud and computer for member orders: the real log, registry and device steps, git from a local repository. */
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createMemberDevice, type MemberDevice, type MemberDeviceDeps } from '../../src/services/cloud-member-device.js';
import type { GitTrouble, MemberGit } from '../../src/services/cloud-member-git.js';
import { createMemberOrders, type MemberOrders, type MemberOrdersDeps } from '../../src/services/cloud-member-orders.js';
import { MemberOrderLog, type MemberOrderReport } from '../../src/services/cloud-member-order-log.js';
import type { CloneUse } from '../../src/services/cloud-clone-use.js';
import { writeAtomic } from '../../src/services/cloud-command-state.js';
import type { DeviceCredentials } from '../../src/services/cloud-joined.js';
import { getAllAgents, removeAgent } from '../../src/services/registry.js';
import { bareRepo } from './git-http.js';
import { BEADS_COMMANDS } from '../../src/services/cloud-beads-sync.js';
import { BEADS_VERSION } from '../../src/cli/beads-pin.js';
import { DEV, MEM, WS, newKey, signedMemberOrder, type ListedMember } from './signed-orders.js';

export const T = 1766016000000;
export const TOKEN = 'ghp_madeUpToken0123456789';
export const key = newKey();
export const CREDS: DeviceCredentials = { server: 'https://cloud.invalid', workspaceId: WS, deviceId: DEV, installId: 'i', credential: 'fc_secret_credential' };
const json = (status: number, body: unknown): Response => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
const refusal = (status: number, code: string): Response => json(status, { error: { code, message: code } });

export type Rig = Awaited<ReturnType<typeof createRig>>;

export async function createRig() {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'mo-')));
  const main = path.join(root, 'members');
  const data = path.join(root, 'data');
  fs.mkdirSync(main);
  fs.mkdirSync(data);
  const repo = bareRepo(path.join(root, 'shop.git'), { 'README.md': 'shop\n' });
  const all: MemberOrders[] = [];

  const rig = {
    root, main, data, repo,
    clock: T, mono: 0, creds: { ...CREDS } as DeviceCredentials, joinedAt: T - 1000,
    lines: [] as string[],
    orders: new Map<string, ListedMember & { end?: string }>(),
    reports: [] as { orderId: string; body: MemberOrderReport }[],
    requests: [] as string[],
    /** Answers a request before the rules do. */
    fault: (_what: string, _body: any): Response | 'drop' | undefined => undefined,
    value: (): Response => refusal(503, 'unavailable'),
    entry: { id: 'sec-1', name: 'GH', kind: 'static', valueVersion: 1, expiresAt: null, updatedAt: 1, networkPolicy: 'allow', deviceLinked: false, members: [MEM] } as any,
    allowed: ['github.com/acme'], mainFolder: main as string | undefined,
    use: 'free' as CloneUse,
    clones: [] as string[], signIns: [] as (string | undefined)[],
    trouble: null as GitTrouble | null, probeTrouble: null as GitTrouble | null,
    /** Runs while a clone does. */
    during: null as ((signal?: AbortSignal) => Promise<void>) | null,
    /** What the device knows of its secrets, as right after a start. */
    manifestKnown: true, valueThere: true, detached: false,
    /** What git's settings make of an address. */
    addressOf: (url: string): string => url,
    beats: 0, beads: [] as string[], beadsWork: true,
    /** The git sign-in that the member had at each backlog command in its folder. */
    beadsSignIn: [] as (string | undefined)[],
    writes: 0, stopAtWrite: 0,
    device: {} as MemberDevice,

    give(cmd: 'addMember' | 'removeMember', args: Record<string, unknown> = {}, over: Record<string, unknown> = {}): ListedMember {
      const o = signedMemberOrder(key, cmd, rig.clock, args, over);
      if (cmd === 'removeMember') for (const x of rig.orders.values()) if (x.payload.body.cmd === 'addMember' && x.memberId === o.memberId && !x.end) x.end = 'replaced';
      rig.orders.set(o.orderId, { ...o });
      return o;
    },
    state: (o: ListedMember) => { const x = rig.orders.get(o.orderId)!; return x.end ?? x.state; },
    last: (o: ListedMember) => rig.reports.filter((r) => r.orderId === o.orderId).at(-1)?.body,
    log: () => new MemberOrderLog(CREDS, { file: path.join(data, 'cloud-member-orders.json'), now: () => rig.clock }),
    member: (id = MEM) => getAllAgents().find((a) => a.cloudOrder?.memberId === id),
    leftovers: () => fs.readdirSync(main).filter((n) => n.startsWith('.af-')),

    fetch: (async (input: unknown, init: RequestInit) => {
      const what = `${init.method} ${new URL(String(input)).pathname.replace(`/v1/ws/${WS}`, '')}`;
      const body = init.body === undefined ? undefined : JSON.parse(String(init.body));
      rig.requests.push(what);
      const f = rig.fault(what, body);
      if (f === 'drop') throw new Error('network');
      if (f) return f;
      if (what === 'GET /bootstrap') return json(200, { devices: [{ id: DEV, joinedAt: rig.joinedAt }], members: [], projects: [], commandKeys: [key.key] });
      if (what === 'POST /device/secrets/sec-1/value') return rig.value();
      const m = /^POST \/device\/members\/([^/]+)\/orders\/([^/]+)\/outcome$/.exec(what);
      if (!m) return refusal(404, 'not_found');
      const o = rig.orders.get(m[2]);
      rig.reports.push({ orderId: m[2], body });
      if (!o) return refusal(404, 'not_found');
      if (o.end) return o.end === body.state ? json(200, { state: o.end }) : refusal(409, o.end === 'replaced' ? 'order.replaced' : 'order.closed');
      if (body.state === 'applied' || body.state === 'refused') o.end = body.state;
      else if (body.state === 'begun') o.state = 'begun';
      else if (o.state === 'sent') o.state = 'received';
      return json(200, { state: o.end ?? o.state });
    }) as unknown as typeof fetch,

    start(over: Partial<MemberOrdersDeps> = {}, deviceOver: Partial<MemberDeviceDeps> = {}): MemberOrders {
      rig.device = createMemberDevice({
        log: (m) => { rig.lines.push(m); }, git, settings: () => ({ ...(rig.mainFolder ? { mainFolder: rig.mainFolder } : {}), allowedGit: rig.allowed }),
        cloneUse: async () => rig.use,
        beads: async (agent, command) => {
          rig.beads.push(command);
          if (agent.id) rig.beadsSignIn.push(agent.vcsCredentials?.github?.cloudSecret?.id);
          const db = path.join(agent.workFolder, '.beads', 'embeddeddolt');
          if (command === BEADS_COMMANDS.version) return { code: 0, stdout: `bd version ${BEADS_VERSION.replace(/^v/, '')}` };
          if (command.includes('--dry-run')) return { code: 0, stdout: JSON.stringify({ has_existing: fs.existsSync(db), action: 'sync' }) };
          if (command.includes('bootstrap')) { if (rig.beadsWork) fs.mkdirSync(db, { recursive: true }); return { code: rig.beadsWork ? 0 : 1, stdout: '' }; }
          if (command.includes('issue_prefix')) return { code: 0, stdout: '{"value":"acme"}' };
          return { code: 0, stdout: JSON.stringify([{ name: 'origin', url: 'git+https://github.com/acme/shop.git' }]) };
        },
        ...deviceOver,
      });
      const m = createMemberOrders({
        fetch: rig.fetch, readCredentials: () => rig.creds, log: (l) => { rig.lines.push(l); }, device: rig.device, dir: data, now: () => rig.clock, monotonic: () => rig.mono, syncOn: () => true,
        secrets: {
          manifestKnown: () => rig.manifestKnown,
          secretById: (id) => (rig.entry?.id === id ? { entry: rig.entry, detached: rig.detached, listed: true } : { detached: false, listed: false }),
          usableValue: (id) => (rig.valueThere && !rig.detached && rig.entry?.id === id ? { value: TOKEN, valueVersion: 1 } : null),
        },
        heartbeat: async () => { rig.beats++; },
        write: (file, d) => {
          if (rig.stopAtWrite && ++rig.writes >= rig.stopAtWrite) throw Object.assign(new Error('the process ends here'), { code: 'STOPPED' });
          writeAtomic(file, d);
        },
        ...over,
      });
      all.push(m);
      return m;
    },
    /** One list of orders, as a round of the sprint orders hands it over. */
    async list(m: MemberOrders, complete = true): Promise<void> {
      rig.mono += 61_000;
      m.take(rig.creds, [...rig.orders.values()].filter((o) => !o.end).map((o) => ({ ...o, end: undefined })), complete);
      await m.idle();
    },
    async close(): Promise<void> {
      for (const m of all) m.stop();
      for (const m of all) await m.idle();
      for (const a of getAllAgents()) removeAgent(a.id);
      fs.rmSync(root, { recursive: true, force: true, maxRetries: 5 });
    },
  };

  const run = (cwd: string, ...args: string[]): string => execFileSync('git', args, { cwd, encoding: 'utf-8', stdio: ['ignore', 'pipe', 'ignore'] });
  const git: MemberGit = {
    problem: async () => null,
    addressOf: async (url) => rig.addressOf(url),
    probe: async (_url, signIn) => { rig.signIns.push(signIn?.token); return rig.probeTrouble; },
    clone: async (url, dir, signIn, signal) => {
      rig.clones.push(dir);
      rig.signIns.push(signIn?.token);
      if (rig.trouble) { fs.mkdirSync(dir); fs.writeFileSync(path.join(dir, 'half'), ''); await rig.during?.(signal); return rig.trouble; }
      run(root, 'clone', '-q', repo, dir);
      run(dir, 'remote', 'set-url', 'origin', url);
      await rig.during?.(signal);
      return signal?.aborted ? 'aborted' : null;
    },
    origin: async (dir) => { try { return fs.existsSync(path.join(dir, '.git')) ? run(dir, 'config', '--get', 'remote.origin.url').trim() : null; } catch { return null; } },
    dirty: async (dir) => run(dir, 'status', '--porcelain').trim() !== '',
    largeFiles: async () => 'none',
  } as MemberGit;
  /** A checkout that a person made. */
  const checkout = (name: string, url = 'https://github.com/acme/shop.git'): string => {
    const dir = path.join(main, name);
    run(root, 'clone', '-q', repo, dir);
    run(dir, 'remote', 'set-url', 'origin', url);
    return dir;
  };
  return Object.assign(rig, { checkout });
}
