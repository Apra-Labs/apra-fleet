/**
 * Carries out the sprint orders that cloud-orders.ts received and verified:
 * starts a sprint, stops one, and follows the ones it started.
 *
 * The states of a start, in the order log. Each is on disk before the step
 * after it, so a restart at any point goes on from there:
 *   received   checked again at every marker; nothing was done
 *   claiming   the cloud was asked for the run; the same claim is asked again
 *   claimed    the run is this device's; checked again, claimed again, started
 *   applying   the supervisor may have been asked to start it. What the
 *              supervisor says about the order decides; asking it to start the
 *              order again never makes a second process
 *   applied    its process was started. The end of the run is reported later
 *   refused    after a claim only once the cloud knows that the run failed
 *
 * Rules:
 *  - A refusal needs a reason that holds. What may pass (a busy member, a
 *    supervisor that is off) waits.
 *  - A stop is applied when the supervisor says that nothing runs under the
 *    run. Members whose work was not seen to end are named, asked again, and
 *    told to the cloud when fewer are left.
 *  - Work of an earlier order on a member of a start is ended first. Work of
 *    anything else is never touched: the start waits.
 *  - A sprint is ended for the cloud only when it was started by an order and
 *    the cloud refuses its claim with a final code.
 *  - No timer: everything here runs because a marker came.
 */
import type { Agent } from '../types.js';
import { mapStartOrder, type LocalMember } from './cloud-order-map.js';
import { ORDER_SPRINT_ID_RE, type EndResult, type OrderWork } from './cloud-order-work.js';
import type { OrderLog, OrderLogEntry, OpenWork } from './cloud-order-log.js';
import type { OrderBody, StartSprintArgs } from './cloud-command-verify.js';
import type { OrderSupervisor, SprintEnd, SupervisorFinding, SupervisorOverview } from './cloud-order-supervisor.js';
import type { DeviceCredentials } from './cloud-joined.js';
import { logSafe } from './cloud-http.js';

/** What one round of cloud-orders.ts gives. */
export interface OrderRound {
  creds: DeviceCredentials;
  log: OrderLog;
  /** A request to the cloud. null: no usable answer. */
  call(method: string, route: string, body?: unknown): Promise<{ status: number; body: unknown; code: string | null } | null>;
  /** projectId -> cloud id of its supervisor member, for the projects of this device. */
  supervisors(): Record<string, string>;
  nameOf(e: OrderLogEntry): string;
  /** Written, then reported. */
  refuse(e: OrderLogEntry, code: string, message: string): Promise<void>;
  /** Told to the cloud as open. The entry now, or null when it is over or the cloud did not take it. */
  leaveOpen(e: OrderLogEntry, waiting?: string): Promise<OrderLogEntry | null>;
  /** 'final': the cloud has another end for it. */
  reportEnd(e: OrderLogEntry): Promise<'ok' | 'final' | 'again'>;
  /** Ask again at the next marker. */
  keepOpen(): void;
}

export interface OrderRunDeps {
  supervisor: OrderSupervisor;
  work: OrderWork;
  listMembers(): Agent[];
  /** A fixed command in the work folder of a member. */
  runOnMember(agent: Agent, command: string, timeoutMs: number): Promise<{ code: number; stdout: string }>;
  /** The sprint whose prompt runs on the member now (null: a prompt without one), undefined when none does. */
  runningPrompt(memberId: string): string | null | undefined;
  log(msg: string): void;
  now(): number;
  monotonic(): number;
}

export type SupervisorFact = { memberId: string; commands: Record<string, never>; orders: ('startSprint' | 'stopSprint')[] };

export interface OrderRunner {
  start(r: OrderRound, e: OrderLogEntry, order: OrderBody): Promise<void>;
  stop(r: OrderRound, e: OrderLogEntry): Promise<void>;
  /** A start that the cloud does not list any more, although it did not end here. */
  unlisted(r: OrderRound, e: OrderLogEntry): Promise<void>;
  /** Looks after what was started and stopped before. */
  tend(r: OrderRound): Promise<void>;
  /** What the cloud said about runs in the answer to a heartbeat. True: the orders are worth a look. */
  hint(runs: unknown): boolean;
  facts(): SupervisorFact[] | undefined;
  /** Another join: nothing that was known about the one before counts. */
  reset(): void;
}

const GIT_MS = 30 * 1000;
const LEFT_MIN_MS = 15 * 1000;
const LEFT_MAX_MS = 10 * 60 * 1000;
/** The most a digest takes. */
const MAX_RUNS = 50;

/** The answers that end a claim and a report (contract, "Final answers"). Everything else is asked again. */
const FINAL_CLAIM: ReadonlySet<string> = new Set([
  '404 not_found', '403 run.not-claimant', '409 run.stale-generation', '409 order.expired', '409 order.replaced', '409 run.not-waiting', '409 run.not-its-order',
  '409 run.members-missing', '409 run.members-required', '409 run.members-elsewhere', '409 run.runner-missing', '409 run.no-claimant', '400 run.members-too-many',
]);
const FINAL_REPORT: ReadonlySet<string> = new Set(['404 not_found', '403 run.not-claimant', '409 run.stale-generation', '409 run.not-running', '409 run.stale-claim']);

/** Findings of the supervisor that may pass by themselves, and what the cloud is told while they last. */
const PASSING: Readonly<Record<string, string>> = {
  member_in_use: 'member_busy', item_in_use: 'member_busy', member_busy: 'member_busy',
  fleet_server_stopped: 'supervisor_off', backlog_member_not_ready: 'supervisor_off', backlog_member_unverified: 'supervisor_off',
  member_offline: 'member_offline', items_unverified: 'items_unverified', origin_unreadable: 'origin_unreadable',
};
/** Texts of refusals. Fixed: nothing the order or a command said gets into a report. */
const REASONS: Readonly<Record<string, string>> = {
  stopped: 'the sprint was stopped before it started',
  already_started: 'the sprint was started by an earlier order',
  last_start_failed: 'the last start of these items failed; look at that sprint, then start again and confirm it',
  leftover_not_ended: 'work of an earlier sprint is still running on a member and could not be ended',
  requirements_file_refused: 'the requirements file cannot be used: it must be a tracked file of the repository, inside it, of at most 256 KB',
  request_invalid: 'the supervisor did not take the order',
  not_started: 'the sprint process did not start',
  order_over: 'the order was over before the sprint started',
  beads_not_pushed: 'the backlog on this computer has changes that were not pushed',
  items_all_closed: 'every item is closed',
  item_not_found: 'an item is not in the backlog',
  base_branch_missing: 'the base branch is not at the origin of a member',
  origin_differs: 'a work folder is a clone of another repository',
  tier_not_served: 'no member serves a model tier that the sprint needs',
  role_without_member: 'a role has no member that can fill it',
  tool_missing: 'a tool is missing on a member',
  tool_version: 'a tool on a member is too old',
};
const reasonText = (code: string): string => REASONS[code] ?? 'the set-up check of the supervisor found a problem; start the sprint on the computer itself to see it';

type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => typeof v === 'object' && v !== null && !Array.isArray(v);

/** `wait`: a code the cloud is told. */
type Verdict<T> = { kind: 'go' } & T | { kind: 'wait'; code: string } | { kind: 'refuse'; code: string; message: string };
const wait = (code: string) => ({ kind: 'wait', code }) as const;
const no = (code: string, message = reasonText(code)) => ({ kind: 'refuse', code, message }) as const;

export function createOrderRunner(deps: OrderRunDeps): OrderRunner {
  const { supervisor, work } = deps;
  /** Order ids whose claim the cloud confirmed since this server started. */
  const confirmed = new Set<string>();
  let facts: SupervisorFact[] | undefined;
  /** Order id of a stop -> when the members that are left are asked again. */
  const nextLook = new Map<string, { at: number; wait: number }>();
  const resend = new Set<string>();

  const linked = (c: DeviceCredentials): Agent[] => deps.listMembers().filter((a) => a.cloudMember?.deviceId === c.deviceId);
  const startsOf = (r: OrderRound, e: Pick<OrderLogEntry, 'runId' | 'projectId'>): OrderLogEntry[] =>
    r.log.all().filter((x) => x.cmd === 'startSprint' && x.runId === e.runId && x.projectId === e.projectId);
  /** A stop of the run is being carried out right now. */
  const stopping = (r: OrderRound, e: OrderLogEntry): boolean =>
    r.log.all().some((x) => x.cmd === 'stopSprint' && x.runId === e.runId && x.projectId === e.projectId && x.state === 'applying');
  const stoppedHere = (r: OrderRound, e: OrderLogEntry): boolean =>
    r.log.all().some((x) => x.cmd === 'stopSprint' && x.runId === e.runId && x.projectId === e.projectId && (x.state === 'applied' || x.state === 'applying'));

  // --- The cloud's side of a run ---

  async function claim(r: OrderRound, e: OrderLogEntry): Promise<{ kind: 'ok'; token: string } | { kind: 'final'; code: string } | { kind: 'again'; code: string | null }> {
    const a = await r.call('POST', `/device/workflow-runs/${encodeURIComponent(e.runId!)}/claim`, { generation: e.generation, orderId: e.orderId });
    const run = a && a.status === 200 && isObj(a.body) ? (isObj(a.body.run) ? a.body.run : a.body) : null;
    if (run && typeof run.claimToken === 'string') { confirmed.add(e.orderId); return { kind: 'ok', token: run.claimToken }; }
    if (a && a.code !== null && FINAL_CLAIM.has(`${a.status} ${a.code}`)) return { kind: 'final', code: a.code };
    r.keepOpen();
    return { kind: 'again', code: a?.code ?? null };
  }

  /** Reports the end of a run. True when there is nothing more to say about it. */
  async function reportRun(r: OrderRound, e: OrderLogEntry, body: Obj): Promise<boolean> {
    const held = await claim(r, e);
    if (held.kind === 'final') return true;
    if (held.kind === 'again') return false;
    const a = await r.call('POST', `/device/workflow-runs/${encodeURIComponent(e.runId!)}/report`, { generation: e.generation, claimToken: held.token, ...body });
    if (a && ((a.status >= 200 && a.status < 300) || FINAL_REPORT.has(`${a.status} ${a.code}`))) return true;
    r.keepOpen();
    return false;
  }

  /** A start that will not happen. After a claim the run is reported as failed first: else it would run on in the cloud. */
  async function giveUp(r: OrderRound, e: OrderLogEntry, code: string, message: string): Promise<void> {
    if (e.state !== 'received' && !(await reportRun(r, e, { status: 'failed', terminalReason: 'not_started' }))) return;
    await r.refuse(e, code, message);
  }

  // --- A start ---

  const git = async (agent: Agent, command: string): Promise<string | null> => {
    try { const a = await deps.runOnMember(agent, command, GIT_MS); return a.code === 0 ? a.stdout : null; } catch { return null; }
  };
  async function defaultBranch(agent: Agent): Promise<string | null> {
    const remote = await git(agent, 'git -c credential.interactive=false ls-remote --symref origin HEAD');
    const named = remote?.match(/^ref: refs\/heads\/(\S+)\s+HEAD\s*$/m)?.[1];
    if (named) return named;
    return (await git(agent, 'git symbolic-ref --short refs/remotes/origin/HEAD'))?.trim().replace(/^origin\//, '') || null;
  }

  /** Whether the members are free of anything else, after the work of earlier orders on them was ended. */
  async function membersFree(orderId: string, members: Agent[], reserved: SupervisorOverview['reserved']): Promise<Verdict<object>> {
    const live = new Map(reserved.map((s) => [s.sprintId, new Set(s.members.map((m) => m.toLowerCase()))]));
    for (const m of members) for (const [id, names] of live) if (id !== `cloud-${orderId}` && names.has(m.friendlyName.toLowerCase())) return wait('member_busy');
    for (const m of members) {
      const now = deps.runningPrompt(m.id);
      // Not of an order: a person or a local sprint works there.
      if (now === null || (now !== undefined && !ORDER_SPRINT_ID_RE.test(now))) return wait('member_busy');
      let left: Set<string>;
      try { left = new Set([...work.records().filter((w) => w.memberId === m.id).map((w) => w.sprintId), ...(now !== undefined ? [now] : [])]); } catch { return wait('member_busy'); }
      left.delete(`cloud-${orderId}`);
      for (const sprintId of left) {
        if (live.has(sprintId)) return wait('member_busy');
        const result = await work.end(sprintId, m.id);
        deps.log(`cloud orders: order ${orderId}: work of the earlier sprint ${sprintId} on "${logSafe(m.friendlyName)}": ${result}`);
        if (result === 'running') return no('leftover_not_ended');
        if (result === 'unknown') return wait('member_busy');
      }
    }
    return { kind: 'go' };
  }

  function judge(findings: SupervisorFinding[]): Verdict<object> {
    const counts = findings.filter((f) => f.level === 'error' || f.code === 'member_busy');
    const holds = counts.find((f) => PASSING[f.code] === undefined);
    if (holds) return no(holds.code === 'relaunch_gate' ? 'last_start_failed' : /^[a-z][a-z0-9_.-]{0,63}$/.test(holds.code) ? holds.code : 'check_failed');
    return counts.length ? wait(PASSING[counts[0].code]) : { kind: 'go' };
  }

  type Ready = { request: Parameters<OrderSupervisor['start']>[1]; members: Agent[]; memberIds: string[] };
  async function prepare(r: OrderRound, e: OrderLogEntry, order: OrderBody): Promise<Verdict<Ready>> {
    const args = order.args as StartSprintArgs;
    const agents = linked(r.creds);
    const supervisorMemberId = r.supervisors()[order.projectId];
    const map = (origins: Map<string, string | null>, prefix: string | null, branch: string | null) => mapStartOrder(order, {
      deviceId: r.creds.deviceId, members: deps.listMembers() as LocalMember[], ...(supervisorMemberId ? { project: { supervisorMemberId, prefix } } : {}),
      origin: (m) => origins.get(m.id) ?? null, defaultBranch: branch,
    });
    // What the order itself says wrong, before anything is asked.
    const first = map(new Map(), null, null);
    if (first.kind === 'refused') return no(first.code, first.message);

    const seen = await supervisor.overview();
    if (!seen.ok || seen.body.supervisor === null) return wait('supervisor_off');
    const ids = new Set([...(supervisorMemberId ? [supervisorMemberId] : []), ...args.members.map((m) => m.id)]);
    const wanted = agents.filter((a) => ids.has(a.cloudMember!.id));
    const [projects, branch, ...urls] = await Promise.all([
      r.call('GET', '/device/beads'),
      (async () => { const a = agents.find((x) => x.cloudMember!.id === supervisorMemberId); return a ? defaultBranch(a) : null; })(),
      ...wanted.map((a) => git(a, 'git remote get-url origin')),
    ]);
    const listed = isObj(projects?.body) && Array.isArray(projects.body.projects) ? projects.body.projects : [];
    const project = listed.find((p) => isObj(p) && p.projectId === order.projectId) as Obj | undefined;
    const mapped = map(new Map(wanted.map((a, i) => [a.id, urls[i]?.trim() || null])), typeof project?.prefix === 'string' ? project.prefix : null, branch);
    if (mapped.kind === 'refused') return no(mapped.code, mapped.message);
    if (mapped.kind === 'open') return wait(mapped.code);
    if (mapped.supervisor.toLowerCase() !== seen.body.supervisor.toLowerCase()) return wait('supervisor_off');

    const members = wanted.filter((a) => args.members.some((m) => m.id === a.cloudMember!.id));
    const free = await membersFree(e.orderId, members, seen.body.reserved);
    if (free.kind !== 'go') return free;
    const request = { runId: e.runId!, supervisor: mapped.supervisor, launch: mapped.request, ...(args.retryFailed === true ? { retryFailed: true as const } : {}) };
    const check = await supervisor.check(e.orderId, request);
    if (!check.ok) return refusal(check);
    const verdict = judge(check.body.findings);
    if (verdict.kind !== 'go') return verdict;
    if (!check.body.ok) return no('check_failed');
    return { kind: 'go', request: { ...request, storeId: check.body.storeId }, members, memberIds: args.members.map((m) => m.id) };
  }

  /** What a refusal of the supervisor means. No code, or a 5xx: it may pass. */
  function refusal(a: { status: number; code: string | null; findings: SupervisorFinding[]; failedItems: string[] }): Verdict<object> & { kind: 'wait' | 'refuse' } {
    if (a.findings.length) { const v = judge(a.findings); if (v.kind !== 'go') return v; }
    if (a.code === null || a.status >= 500 || a.code === 'orders_unavailable') return wait('supervisor_off');
    if (a.code === 'last_start_failed') return no(a.code, `${a.failedItems.filter((x) => /^[A-Za-z0-9._-]{1,200}$/.test(x)).join(', ').slice(0, 300)}: ${reasonText(a.code)}`);
    return no(a.code);
  }

  async function started(r: OrderRound, e: OrderLogEntry): Promise<void> {
    // A stop that came in between has ended it, and its outcome ends the run.
    const over = stoppedHere(r, e) ? { runEnd: { status: 'cancelled' as const, reported: true } } : {};
    const entry = r.log.put({ ...e, state: 'applied', sprintId: `cloud-${e.orderId}`, reported: false, ...over });
    deps.log(`cloud orders: ${r.nameOf(entry)}: started as sprint ${entry.sprintId}`);
    // Refused for good: whether the run is still this device's is asked next.
    if (await r.reportEnd(entry) === 'final') confirmed.delete(e.orderId);
  }

  /** An order that may have been given to the supervisor: true when what became of it was settled. */
  async function settled(r: OrderRound, e: OrderLogEntry): Promise<boolean> {
    const s = await supervisor.state(e.orderId);
    if (!s.ok) { await r.leaveOpen(e, 'supervisor_off'); return true; }
    switch (s.body.phase) {
      case 'none': return false;
      case 'unknown': await r.leaveOpen(e, 'run_unknown'); return true;
      // Its launch runs now, and may still end without a process.
      case 'starting': await r.leaveOpen(e); return true;
      case 'not_started': await giveUp(r, e, 'not_started', reasonText('not_started')); return true;
      default: await started(r, e); return true;
    }
  }

  async function start(r: OrderRound, given: OrderLogEntry, order: OrderBody): Promise<void> {
    let e = given;
    if (e.state === 'received' && !e.receivedTold) {
      const told = await r.leaveOpen(e);
      if (!told) return;
      e = told;
    }
    if (e.state === 'applying' && await settled(r, e)) return;
    if (stoppedHere(r, e)) { await giveUp(r, e, 'stopped', reasonText('stopped')); return; }

    const ready = await prepare(r, e, order);
    if (ready.kind === 'wait') { await r.leaveOpen(e, ready.code); return; }
    if (ready.kind === 'refuse') { await giveUp(r, e, ready.code, ready.message); return; }

    if (e.state === 'received') e = r.log.put({ ...e, state: 'claiming', memberIds: ready.memberIds }, 'received');
    const held = await claim(r, e);
    if (held.kind === 'final') { await r.refuse(e, held.code, 'the cloud did not give the run to this device'); return; }
    if (held.kind === 'again') { if (held.code === 'run.blocked' || held.code === 'run.conflict') await r.leaveOpen(e, held.code); return; }
    if (e.state === 'claiming') e = r.log.put({ ...e, state: 'claimed' }, 'claiming');

    // The claim took a moment: a prompt may have come to a member since.
    if (ready.members.some((m) => deps.runningPrompt(m.id) !== undefined)) { await r.leaveOpen(e, 'member_busy'); return; }
    if (e.state === 'claimed') e = r.log.put({ ...e, state: 'applying', sentAt: deps.now() }, 'claimed');
    const answer = await supervisor.start(e.orderId, ready.request);
    if (answer.ok && (answer.body.phase === 'running' || answer.body.phase === 'ended')) { await started(r, e); return; }
    if (await settled(r, e) || answer.ok) return;
    // Nothing was started for it, for certain.
    const why = refusal(answer);
    if (why.kind === 'wait') await r.leaveOpen(e, why.code); else await giveUp(r, e, why.code, why.message);
  }

  async function unlisted(r: OrderRound, e: OrderLogEntry): Promise<void> {
    // The cloud ended it. A process that was started all the same is found, and the claim decides about it.
    if (e.state === 'applying' && await settled(r, e)) return;
    await giveUp(r, e, 'order_over', reasonText('order_over'));
  }

  // --- A stop ---

  /** Ends the work of sprints on their members. What is left, as the log keeps it. */
  async function endWork(r: OrderRound, list: OpenWork[]): Promise<OpenWork[]> {
    const left: OpenWork[] = [];
    for (const w of list) {
      const result: EndResult = await work.end(w.sprintId, w.memberId);
      if (result !== 'ended') left.push(w);
    }
    return left;
  }

  /** Members of the run as the cloud names them; the others are kept here only. */
  const cloudIds = (open: OpenWork[]): string[] => [...new Set(open.map((w) => w.cloudId).filter((x): x is string => x !== undefined))].slice(0, 50);

  /** Everything that sprints left on members: what is recorded, and what the supervisor could not end. */
  function openWork(r: OrderRound, sprints: { sprintId: string; stop: { notEnded?: unknown } | null }[], memberIds: string[] | undefined): OpenWork[] {
    const agents = deps.listMembers();
    const out = new Map<string, OpenWork>();
    const add = (sprintId: string, memberId: string) => {
      const link = agents.find((a) => a.id === memberId)?.cloudMember;
      const cloudId = link && link.deviceId === r.creds.deviceId && (memberIds === undefined || memberIds.includes(link.id)) ? link.id : undefined;
      out.set(`${sprintId} ${memberId}`, { sprintId, memberId, ...(cloudId !== undefined ? { cloudId } : {}) });
    };
    for (const s of sprints) {
      for (const w of work.records()) if (w.sprintId === s.sprintId) add(s.sprintId, w.memberId);
      for (const name of Array.isArray(s.stop?.notEnded) ? s.stop.notEnded : []) {
        const agent = agents.find((a) => typeof name === 'string' && a.friendlyName.toLowerCase() === name.toLowerCase());
        if (agent) add(s.sprintId, agent.id);
      }
    }
    return [...out.values()];
  }

  /** Stops what runs under a run. null: it cannot be told whether that ended everything. */
  async function stopRun(r: OrderRound, e: OrderLogEntry): Promise<OpenWork[] | null> {
    const starts = startsOf(r, e);
    const a = await supervisor.stopRun(e.runId!, starts.map((s) => s.orderId));
    if (!a.ok || !a.body.ended) return null;
    // A sprint of an order that neither side knows may be this run.
    if ((a.body.strays ?? []).some((id) => !r.log.get(id.slice('cloud-'.length)))) return null;
    const sprints = [...a.body.sprints, ...starts.filter((s) => !a.body.sprints.some((x) => x.orderId === s.orderId)).map((s) => ({ sprintId: `cloud-${s.orderId}`, stop: null }))];
    try { return await endWork(r, openWork(r, sprints, starts.find((s) => s.memberIds)?.memberIds)); } catch { return null; }
  }

  async function stop(r: OrderRound, given: OrderLogEntry): Promise<void> {
    let e = given;
    if (e.state === 'received') {
      if (!e.receivedTold) {
        const told = await r.leaveOpen(e);
        if (!told) return;
        e = told;
      }
      // From here on a start of the run is refused.
      e = r.log.put({ ...e, state: 'applying' }, 'received');
    }
    const left = await stopRun(r, e);
    if (left === null) { await r.leaveOpen(e, 'run_unknown'); return; }
    // The outcome of the stop ends the run in the cloud: no report of the run.
    for (const s of startsOf(r, e)) if (s.state === 'applied' && !s.runEnd?.reported) r.log.put({ ...s, runEnd: { status: 'cancelled', reported: true } });
    const ids = cloudIds(left);
    const entry = r.log.put({ ...e, state: 'applied', reported: false, ...(ids.length ? { notEnded: ids } : {}), ...(left.length ? { open: left } : {}) });
    deps.log(`cloud orders: ${r.nameOf(entry)}: applied${left.length ? `; the work on ${left.length} member${left.length === 1 ? '' : 's'} was not seen to end and is looked at again` : ''}`);
    await r.reportEnd(entry);
  }

  /** The members a stop, or the end of a lost run, could not end: asked again, not at every marker when they do not answer. */
  async function lookAgain(r: OrderRound, e: OrderLogEntry): Promise<void> {
    const next = nextLook.get(e.orderId);
    if (next && deps.monotonic() < next.at) return;
    let left: OpenWork[];
    try { left = await endWork(r, e.open!); } catch { left = e.open!; }
    if (left.length === e.open!.length) {
      const pause = Math.min(LEFT_MAX_MS, (next?.wait ?? LEFT_MIN_MS / 2) * 2);
      nextLook.set(e.orderId, { at: deps.monotonic() + pause, wait: pause });
      return;
    }
    nextLook.delete(e.orderId);
    const ids = cloudIds(left);
    const fewer = ids.length < (e.notEnded?.length ?? 0);
    const { open: _open, ...rest } = e;
    const entry = r.log.put({ ...rest, ...(left.length ? { open: left } : {}), ...(fewer ? { notEnded: ids, reported: false } : {}) });
    deps.log(`cloud orders: ${r.nameOf(entry)}: ${left.length ? `${left.length} of ${e.open!.length} members left whose work was not seen to end` : 'the work on every member has ended now'}`);
    if (fewer) await r.reportEnd(entry);
  }

  // --- What was started before ---

  const failure = (end: SprintEnd | null | undefined): Obj => ({
    status: 'failed',
    ...(end?.verdict && /^[A-Z_]{1,40}$/.test(end.verdict) ? { verdict: end.verdict } : {}),
    terminalReason: end?.terminalReason && /^[A-Za-z0-9_.:-]{1,100}$/.test(end.terminalReason) ? end.terminalReason : 'unknown',
  });

  async function follow(r: OrderRound, given: OrderLogEntry): Promise<void> {
    let e = given;
    // A stop of the run is being carried out: its outcome ends the run, not a report.
    if (stopping(r, e)) return;
    if (!e.runEnd) {
      const s = await supervisor.state(e.orderId);
      if (s.ok && (s.body.phase === 'ended' || s.body.phase === 'not_started')) {
        const { end } = s.body;
        const passed = end?.status === 'success-with-warnings' || (end?.status === 'success' && (end.verdict === null || end.verdict === 'PASS'));
        const pr = end?.prUrl && /^https?:\/\/[^\s@]{1,2000}$/.test(end.prUrl) ? { prUrl: end.prUrl } : {};
        const body = passed ? { status: 'success', verdict: 'PASS' } : failure(end);
        e = r.log.put({ ...e, runEnd: { status: end?.status === 'cancelled' ? 'cancelled' : passed ? 'success' : 'failed', at: deps.now(), body: { ...body, ...pr, engineRunId: e.sprintId! }, reported: false } });
        deps.log(`cloud orders: ${r.nameOf(e)}: its sprint has ended (${e.runEnd!.status})`);
      }
    }
    if (e.runEnd) {
      if (await reportRun(r, e, e.runEnd.body ?? { status: 'failed' })) { r.log.put({ ...e, runEnd: { ...e.runEnd, reported: true } }); confirmed.delete(e.orderId); }
      return;
    }
    if (confirmed.has(e.orderId)) return;
    const held = await claim(r, e);
    if (held.kind !== 'final') return;
    // The one way in which the cloud ends a sprint without an order: its own, and only with a final code.
    deps.log(`cloud orders: ${r.nameOf(e)}: the run is not this device's any more (${logSafe(held.code)}); its sprint is stopped`);
    const left = await stopRun(r, e);
    if (left === null) { r.keepOpen(); return; }
    r.log.put({ ...e, lost: true, runEnd: { status: 'cancelled', reported: true }, ...(left.length ? { open: left } : {}) });
  }

  async function tend(r: OrderRound): Promise<void> {
    const seen = await supervisor.overview();
    const name = seen.ok ? seen.body.supervisor?.toLowerCase() : undefined;
    const mine = new Set(Object.values(r.supervisors()));
    facts = linked(r.creds).filter((a) => name !== undefined && a.friendlyName.toLowerCase() === name && mine.has(a.cloudMember!.id))
      .map((a) => ({ memberId: a.cloudMember!.id, commands: {}, orders: ['startSprint', 'stopSprint'] }));
    for (const e of r.log.all()) {
      if (e.state !== 'applied') continue;
      if (e.cmd === 'startSprint' && e.runEnd?.reported && resend.has(e.runId!) && e.runEnd.body) await follow(r, r.log.put({ ...e, runEnd: { ...e.runEnd, reported: false } }));
      else if (e.cmd === 'startSprint' && !e.lost && !e.runEnd?.reported) await follow(r, e);
      else if (e.open?.length) await lookAgain(r, e);
    }
    resend.clear();
  }

  return {
    start, stop, unlisted, tend,
    hint(runs) {
      if (!Array.isArray(runs)) return false;
      let any = false;
      for (const h of runs.slice(0, MAX_RUNS)) {
        if (!isObj(h) || typeof h.runId !== 'string') continue;
        // Only a hint: the claim is asked again, and its answer decides.
        if (h.action === 'stop') { confirmed.clear(); any = true; }
        if (h.action === 'resend') { resend.add(h.runId); any = true; }
      }
      return any;
    },
    facts: () => facts,
    reset() { confirmed.clear(); resend.clear(); nextLook.clear(); facts = undefined; },
  };
}
