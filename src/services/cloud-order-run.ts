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
 *  - No timer: everything here runs because a marker came. A start that waits
 *    is looked at in full ever more rarely, and at once when something it may
 *    wait for has changed (`sign`).
 */
import os from 'node:os';
import type { Agent } from '../types.js';
import { mapStartOrder, type LocalMember } from './cloud-order-map.js';
import { CLOUD_ORDER_WORK_FILE, ORDER_SPRINT_ID_RE, type OrderWork } from './cloud-order-work.js';
import { SUPERVISOR_RECORD, WORK_RECORD, holding, judgeFindings, plain, quoted, reason, reasonText, sameReason, together, type Problem, type Reason } from './cloud-order-reasons.js';
import { remoteKey } from './cloud-sprint-sync.js';
import { MEMBER_ID_RE } from './cloud-member-status.js';
import type { OrderLog, OrderLogEntry, OpenWork } from './cloud-order-log.js';
import type { OrderBody, StartSprintArgs } from './cloud-command-verify.js';
import type { OrderSupervisor, SprintEnd, SupervisorAnswer, SupervisorFinding, SupervisorOverview } from './cloud-order-supervisor.js';
import type { DeviceCredentials } from './cloud-joined.js';
import { logLine, logSafe } from './cloud-http.js';

/** What one round of cloud-orders.ts gives. */
export interface OrderRound {
  creds: DeviceCredentials;
  log: OrderLog;
  /** A request to the cloud. null: no usable answer. */
  call(method: string, route: string, body?: unknown): Promise<{ status: number; body: unknown; code: string | null } | null>;
  /** projectId -> cloud id of its supervisor member, for the projects of this device. */
  supervisors(): Record<string, string>;
  /** Cloud ids of the members of those projects on this device. */
  members(): string[];
  nameOf(e: OrderLogEntry): string;
  /** Written, then reported. */
  refuse(e: OrderLogEntry, why: Reason): Promise<void>;
  /** Told to the cloud as open. The entry now, or null when it is over or the cloud did not take it. */
  leaveOpen(e: OrderLogEntry, waiting?: Reason): Promise<OrderLogEntry | null>;
  /** 'final': the cloud has another end for it. */
  reportEnd(e: OrderLogEntry): Promise<'ok' | 'final' | 'again'>;
  /** Ask again at the next marker. */
  keepOpen(): void;
  /** The markers of the cloud: another text when something changed there. */
  marks(): string;
  /** What a heartbeat says may have changed. */
  changed(): void;
}

export interface OrderRunDeps {
  supervisor: OrderSupervisor;
  work: OrderWork;
  listMembers(): Agent[];
  /** A fixed command in the work folder of a member. */
  runOnMember(agent: Agent, command: string, timeoutMs: number): Promise<{ code: number; stdout: string; stderr?: string }>;
  /** What this server knows without asking. `unsure` is never asked for the problems of a heartbeat. */
  online(agent: Agent): boolean;
  /** Whether a sprint may repair the sign-in of a member to its repository (`url`; null: not known) by itself. False only when that is certain. */
  mayRenewAccess(agent: Agent, url: string | null): boolean;
  /** The default branch as this computer can ask for it without a member; null: it cannot. */
  askDefaultBranch(url: string, timeoutMs: number): Promise<string | null>;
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
  /** What became of a begun start that cannot be checked any more. True: settled. Starts nothing. */
  settle(r: OrderRound, e: OrderLogEntry): Promise<boolean>;
  /** Asks the supervisor about itself; before anything else in a round. */
  look(r: OrderRound): Promise<void>;
  /** Looks after what was started and stopped before. */
  tend(r: OrderRound): Promise<void>;
  /** The part of tend() that needs no cloud: ends what is left on members. What changed is reported later. */
  endLeft(r: OrderRound): Promise<void>;
  /** What the cloud said about runs in the answer to a heartbeat. True: the orders are worth a look. */
  hint(runs: unknown): boolean;
  facts(): SupervisorFact[] | undefined;
  /** Cloud ids of the members where work of a sprint may still run after its prompt or its stop is over. Asks nothing. */
  left(c: DeviceCredentials, entries: OrderLogEntry[]): string[];
  /** What would hold an order back now, as far as it is known. `members`: of the projects of this device. Asks nothing. */
  problems(c: DeviceCredentials, entries: OrderLogEntry[], members: string[]): Problem[];
  /** Another join: nothing that was known about the one before counts. */
  reset(): void;
}

const GIT_MS = 30 * 1000;
const APP_MS = 10 * 1000;
/** The wait before a waiting start is looked at in full again when nothing seems to have changed: twice as long each time. */
const LOOK_MIN_MS = 30 * 1000;
const LOOK_MAX_MS = 5 * 60 * 1000;
const LEFT_MIN_MS = 15 * 1000;
const LEFT_MAX_MS = 10 * 60 * 1000;
/** The repository of a member is looked at for the problems of a heartbeat this often at the most. */
const ORIGIN_LOOK_MS = 60 * 60 * 1000;
/** One with a problem sooner: a person may have repaired it. */
const ORIGIN_AGAIN_MS = 10 * 60 * 1000;
/** The time that the next look may take to come. */
const ORIGIN_GRACE_MS = 5 * 60 * 1000;
const SPRINT_ID_RE = /^[A-Za-z0-9._-]{1,100}$/;
/** The most a digest takes. */
const MAX_RUNS = 50;

/** The answers that end a claim and a report (contract, "Final answers"). Everything else is asked again. */
const FINAL_CLAIM: ReadonlySet<string> = new Set([
  '404 not_found', '403 run.not-claimant', '409 run.stale-generation', '409 order.expired', '409 order.replaced', '409 run.not-waiting', '409 run.not-its-order',
  '409 run.members-missing', '409 run.members-required', '409 run.members-elsewhere', '409 run.runner-missing', '409 run.no-claimant', '400 run.members-too-many',
]);
const FINAL_REPORT: ReadonlySet<string> = new Set(['404 not_found', '403 run.not-claimant', '409 run.stale-generation', '409 run.not-running', '409 run.stale-claim']);

type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => typeof v === 'object' && v !== null && !Array.isArray(v);

/** `why`: what the cloud is told. */
type Verdict<T> = { kind: 'go' } & T | { kind: 'wait'; why: Reason } | { kind: 'refuse'; why: Reason };
const wait = (...why: Parameters<typeof reason>) => ({ kind: 'wait', why: reason(...why) }) as const;
const no = (code: string, message = reasonText(code), members: string[] = []) => ({ kind: 'refuse', why: reason(code, message, members) }) as const;
/** The name of this computer, for a text. */
const HERE = JSON.stringify(os.hostname());
const OFF = `the supervisor on ${HERE} does not run, or does not answer`;

type OriginCode = 'member_offline' | 'origin_unreadable' | 'origin_missing' | 'origin_not_on_server' | 'origin_unknown';
const ORIGIN_TEXT: Readonly<Record<OriginCode, (who: string) => string>> = {
  member_offline: (who) => `${who} does not answer, or its work folder is missing`,
  origin_unreadable: (who) => `the work folder of ${who} is no git clone`,
  origin_missing: (who) => `the clone of ${who} has no git remote "origin"`,
  origin_not_on_server: (who) => `the git remote "origin" of ${who} is not an address on a git server`,
  origin_unknown: (who) => `the address of the git remote "origin" could not be read on ${who}`,
};

export function createOrderRunner(deps: OrderRunDeps): OrderRunner {
  const { supervisor, work } = deps;
  /** Order ids whose claim the cloud confirmed since this server started. */
  const confirmed = new Set<string>();
  let facts: SupervisorFact[] | undefined;
  /** Order id of a stop -> when the members that are left are asked again. */
  const nextLook = new Map<string, { at: number; wait: number }>();
  const resend = new Set<string>();
  /** Order id of a start that waits -> why, and when it is looked at in full again. */
  const waits = new Map<string, { why: Reason | undefined; sign: string; at: number; wait: number }>();
  /** Order id of a run -> when the cloud is asked about it again, after an answer that this version does not know. */
  const nextAsk = new Map<string, { at: number; wait: number }>();
  /** What the supervisor said about itself in this round. */
  let seenNow: SupervisorAnswer<SupervisorOverview> | null = null;
  /** What the last look at the supervisor found wrong for the projects here. */
  let supervisorProblems: Reason[] = [];
  /** Order ids of the sprints that the supervisor has no trace of. */
  const lost = new Set<string>();
  /** Member id -> what its repository showed last. `code` null: fine, or not known. */
  const origins = new Map<string, { folder: string; url: string | null; at: number; code: OriginCode | null }>();
  let looking = false;
  const said = new Set<string>();
  const once = (msg: string): void => {
    if (said.has(msg)) return;
    if (said.size > 1000) said.clear();
    said.add(msg);
    deps.log(msg);
  };
  /** The supervisor runs, but cannot read its record of orders. */
  const sayDamaged = (file: string): void => once(`cloud orders: the supervisor of this computer (${logSafe(os.hostname())}) cannot use its record of orders ${logSafe(file)}: no sprint is started or stopped for the cloud. Make sure that no sprint whose id begins with "cloud-" runs, delete the file, and restart the supervisor.`);

  const cloudId = (a: Agent): string => a.cloudMember!.id;
  /** The cloud ids of members that a text names. One without a link is left out. */
  const idsOf = (c: DeviceCredentials) => (names: string[]): string[] => {
    const wanted = new Set(names.map((n) => n.toLowerCase()));
    return linked(c).filter((a) => wanted.has(a.friendlyName.toLowerCase())).map(cloudId);
  };
  const linked = (c: DeviceCredentials): Agent[] => deps.listMembers().filter((a) => a.cloudMember?.deviceId === c.deviceId);
  const startsOf = (r: OrderRound, e: Pick<OrderLogEntry, 'runId' | 'projectId'>): OrderLogEntry[] =>
    r.log.all().filter((x) => x.cmd === 'startSprint' && x.runId === e.runId && x.projectId === e.projectId);
  /** A stop of the run is being carried out right now. */
  const stopping = (r: OrderRound, e: OrderLogEntry): boolean =>
    r.log.all().some((x) => x.cmd === 'stopSprint' && x.runId === e.runId && x.projectId === e.projectId && x.state === 'applying');
  const stoppedHere = (r: OrderRound, e: OrderLogEntry): boolean =>
    r.log.all().some((x) => x.cmd === 'stopSprint' && x.runId === e.runId && x.projectId === e.projectId && (x.state === 'applied' || x.state === 'applying'));

  // --- The cloud's side of a run ---

  /** An answer about a run that is neither yes nor final: said once, and asked again ever more rarely. */
  function strange(r: OrderRound, e: OrderLogEntry, a: { status: number; code: string | null } | null): void {
    r.keepOpen();
    if (!a) return;
    const wait = Math.min(LOOK_MAX_MS, (nextAsk.get(e.orderId)?.wait ?? LOOK_MIN_MS / 2) * 2);
    nextAsk.set(e.orderId, { at: deps.monotonic() + wait, wait });
    if (a.code !== 'run.blocked' && a.code !== 'run.conflict') once(`cloud orders: ${r.nameOf(e)}: the cloud gave an answer about its run that this version does not know (HTTP ${a.status}${a.code ? ` ${logSafe(a.code)}` : ''}); asked again later`);
  }

  async function claim(r: OrderRound, e: OrderLogEntry): Promise<{ kind: 'ok'; token: string } | { kind: 'final'; code: string; message?: string } | { kind: 'again'; code: string | null; answered: boolean }> {
    const a = await r.call('POST', `/device/workflow-runs/${encodeURIComponent(e.runId!)}/claim`, { generation: e.generation, orderId: e.orderId });
    const run = a && a.status === 200 && isObj(a.body) ? (isObj(a.body.run) ? a.body.run : a.body) : null;
    if (run && typeof run.claimToken === 'string') { confirmed.add(e.orderId); nextAsk.delete(e.orderId); return { kind: 'ok', token: run.claimToken }; }
    if (a && a.code !== null && FINAL_CLAIM.has(`${a.status} ${a.code}`)) {
      nextAsk.delete(e.orderId);
      const err = isObj(a.body) && isObj(a.body.error) ? a.body.error : {};
      return { kind: 'final', code: a.code, ...(typeof err.message === 'string' && plain(err.message) ? { message: plain(err.message) } : {}) };
    }
    strange(r, e, a);
    return { kind: 'again', code: a?.code ?? null, answered: a !== null };
  }

  /** Reports the end of a run. True when there is nothing more to say about it. */
  async function reportRun(r: OrderRound, e: OrderLogEntry, body: Obj): Promise<boolean> {
    const held = await claim(r, e);
    if (held.kind === 'final') return true;
    if (held.kind === 'again') return false;
    const a = await r.call('POST', `/device/workflow-runs/${encodeURIComponent(e.runId!)}/report`, { generation: e.generation, claimToken: held.token, ...body });
    if (a && ((a.status >= 200 && a.status < 300) || FINAL_REPORT.has(`${a.status} ${a.code}`))) { nextAsk.delete(e.orderId); return true; }
    strange(r, e, a);
    return false;
  }

  /** A start that will not happen. After a claim the run is reported as failed first: else it would run on in the cloud. */
  async function giveUp(r: OrderRound, e: OrderLogEntry, why: Reason): Promise<void> {
    if (e.state !== 'received' && !(await reportRun(r, e, { status: 'failed', terminalReason: 'not_started' }))) return;
    await refuseStart(r, e, why);
  }

  /** Refused for good. A supervisor that was asked for the start hears it: it may hold a message back while the order waits. */
  async function refuseStart(r: OrderRound, e: OrderLogEntry, why: Reason): Promise<void> {
    if (e.state === 'applying') await supervisor.gaveUp(e.orderId);
    await r.refuse(e, why);
  }

  // --- A start ---

  const git = async (agent: Agent, command: string): Promise<string | null> => {
    try { const a = await deps.runOnMember(agent, command, GIT_MS); return a.code === 0 ? a.stdout : null; } catch { return null; }
  };
  /** The default branch, '' when it is not known but certainly not `ordered`, else null. */
  async function defaultBranch(agent: Agent, ordered: string, url: string): Promise<string | null> {
    const remote = await git(agent, 'git -c credential.interactive=false ls-remote --symref origin HEAD');
    const named = remote?.match(/^ref: refs\/heads\/(\S+)\s+HEAD\s*$/m)?.[1];
    if (named) return named;
    // The sign-in of the member may have expired: the sprint renews it, and this must not wait for that.
    const asked = await deps.askDefaultBranch(url, APP_MS);
    if (asked) return asked;
    const kept = await git(agent, 'git symbolic-ref --short refs/remotes/origin/HEAD');
    // An answer that is not understood is none; it does not say that the branch is another.
    if (kept !== null) return kept.match(/^origin\/(\S+)\s*$/m)?.[1] ?? null;
    // A clone that fetches every branch has the default one, so a branch it does not have is another.
    const fetches = await git(agent, 'git config --get-all remote.origin.fetch');
    const specs = fetches?.split(/\r?\n/).map((l) => l.trim()) ?? [];
    // One that starts with ^ leaves branches out, and that may be the default one.
    if (specs.some((l) => l.startsWith('^')) || !specs.some((l) => /^\+?refs\/heads\/\*:refs\/remotes\/origin\/\*$/.test(l))) return null;
    const has = [...((await git(agent, 'git branch -r --no-color')) ?? '').matchAll(/^\s*origin\/(\S+)/gm)].map((m) => m[1].toLowerCase());
    return has.length && !has.includes(ordered.toLowerCase()) ? '' : null;
  }

  const damagedWork = () => reason('work_record_damaged', `${WORK_RECORD} (on ${HERE})`);
  const damagedRecord = () => reason('order_record_damaged', `${SUPERVISOR_RECORD} (on ${HERE})`);
  /** Not of an order, or of another one: a prompt that runs on the member now. */
  const promptOn = (m: Agent): Reason => reason('member_busy', `another prompt runs on "${m.friendlyName}"`, [cloudId(m)]);

  /**
   * Why the supervisor that was seen cannot take an order of a project whose
   * supervisor member is `ids`. null: it can, or `mine` was not compared yet.
   */
  function supervisorWhy(seen: Exclude<SupervisorAnswer<never>, { ok: true }> | SupervisorAnswer<SupervisorOverview>, ids: string[], mine?: string): Reason | null {
    if (!seen.ok) return seen.code === 'orders_damaged' ? damagedRecord() : reason('supervisor_off', seen.status === 404 ? `the supervisor on ${HERE} is too old for orders of the cloud. Wait until no sprint runs, or stop it; then stop the supervisor and start this version the way it was started before` : OFF, ids);
    if (seen.body.damaged !== undefined) return damagedRecord();
    if (seen.body.supervisor === null) {
      return seen.body.noBacklog === true ? reason('supervisor_other', `the supervisor on ${HERE} runs for no member: it has no backlog`, ids)
        : reason('backlog_member_not_ready', `the supervisor on ${HERE} cannot work with its backlog yet`, ids);
    }
    if (mine === undefined || mine.toLowerCase() === seen.body.supervisor.toLowerCase()) return null;
    return reason('supervisor_other', `the supervisor on ${HERE} runs for "${seen.body.supervisor}"`, ids);
  }

  const supervisorIds = (r: OrderRound, e: OrderLogEntry): string[] => [r.supervisors()[e.projectId]].filter((x) => x !== undefined);

  /** The address of `origin`, and what is wrong with it. */
  async function readOrigin(a: Agent): Promise<{ url: string | null; code: OriginCode | null }> {
    let answered = false;
    const run = async (command: string) => { try { const x = await deps.runOnMember(a, command, GIT_MS); answered = true; return x; } catch (err: any) { answered ||= err?.answered === true; return null; } };
    const folder = a.workFolder;
    const got = await run('git remote get-url origin');
    const lines = got?.code === 0 ? got.stdout.trim().split(/\r?\n/) : [];
    const url = lines.length === 1 ? lines[0] || null : null;
    // Whether the folder is there is asked with a command that cannot fail in it: the texts of a shell say too much and too little.
    const there = got && got.code !== 0 ? await run('echo fleet-here') : null;
    const gone = there !== null && !(there.code === 0 && there.stdout.includes('fleet-here'));
    let code: OriginCode | null = null;
    if (url !== null) code = remoteKey(url) === null ? 'origin_not_on_server' : null;
    else if (!answered) code = 'member_offline';
    else if (!got || lines.length > 1) code = 'origin_unknown';
    else if (gone) code = 'member_offline';
    else if (/not a git repository/i.test(got.stderr ?? '')) code = 'origin_unreadable';
    else {
      const list = await run('git remote');
      code = list?.code === 0 && !list.stdout.split(/\r?\n/).some((l) => l.trim() === 'origin') ? 'origin_missing' : 'origin_unknown';
    }
    // A member that may only be switched off is no problem of a heartbeat.
    origins.set(a.id, { folder, url, at: deps.monotonic(), code: code === 'origin_unknown' || !answered ? null : code });
    return { url, code };
  }
  /** One reason for each code, with all of its members. */
  function originReasons(list: { agent: Agent; code: OriginCode | null }[]): Reason[] {
    const codes = [...new Set(list.map((x) => x.code).filter((x): x is OriginCode => x !== null))];
    return codes.map((code) => {
      const of = list.filter((x) => x.code === code).map((x) => x.agent);
      return reason(code, ORIGIN_TEXT[code](quoted(of.map((a) => a.friendlyName))), of.map(cloudId));
    });
  }

  /**
   * Looks at the repositories of the members of the projects here, for the
   * problems of a heartbeat. Nobody waits for it, and nothing rests on it. A
   * cloud machine is never asked: a command would start it.
   */
  async function lookAtOrigins(r: OrderRound): Promise<void> {
    if (looking) return;
    looking = true;
    try {
      const ids = new Set(r.members());
      await Promise.all(linked(r.creds).map(async (a) => {
        if (!ids.has(cloudId(a)) || a.agentType === 'relay' || a.cloud) return;
        const last = origins.get(a.id);
        if (last && last.folder === a.workFolder && deps.monotonic() - last.at < (last.code ? ORIGIN_AGAIN_MS : ORIGIN_LOOK_MS)) return;
        if (deps.online(a)) await readOrigin(a);
      }));
    } catch { /* looked at again after the next round */ } finally { looking = false; r.changed(); }
  }

  /** A person or a local sprint works there now: that is never ended, the start waits. */
  const ofOthers = (m: Agent): boolean => { const now = deps.runningPrompt(m.id); return now === null || (now !== undefined && !ORDER_SPRINT_ID_RE.test(now)); };

  /** Whether the members are free of anything else, after the work of earlier orders on them was ended. */
  async function membersFree(orderId: string, members: Agent[], reserved: SupervisorOverview['reserved']): Promise<Verdict<object>> {
    const live = new Map(reserved.map((s) => [s.sprintId, new Set(s.members.map((m) => m.toLowerCase()))]));
    const busy = members.flatMap((m) => {
      const holders = [...live].filter(([id, names]) => id !== `cloud-${orderId}` && names.has(m.friendlyName.toLowerCase())).map(([id]) => id).sort();
      if (holders.length) return holders.map((id) => reason('member_busy', `${SPRINT_ID_RE.test(id) ? `sprint ${id}` : 'another sprint'} works on "${m.friendlyName}"`, [cloudId(m)]));
      return ofOthers(m) ? [promptOn(m)] : [];
    });
    if (busy.length) return { kind: 'wait', why: together(busy) };
    for (const m of members) {
      // The ending on the member before took a while.
      if (ofOthers(m)) return { kind: 'wait', why: promptOn(m) };
      const now = deps.runningPrompt(m.id);
      let left: Set<string>;
      try { left = new Set([...work.records().filter((w) => w.memberId === m.id).map((w) => w.sprintId), ...(typeof now === 'string' ? [now] : [])]); } catch { return { kind: 'wait', why: damagedWork() }; }
      left.delete(`cloud-${orderId}`);
      for (const sprintId of left) {
        if (live.has(sprintId)) return wait('member_busy', `sprint ${sprintId} still works on "${m.friendlyName}"`, [cloudId(m)]);
        if (ofOthers(m)) return { kind: 'wait', why: promptOn(m) };
        const result = await work.end(sprintId, m.id);
        const help = result === 'ended' ? '' : work.hint(sprintId, m.id);
        once(`cloud orders: order ${orderId}: ${help || `work of the earlier sprint ${sprintId} on "${logSafe(m.friendlyName)}" has ended`}`);
        // It ends by itself, or when it is asked again. Of the others a person has to know.
        if (result === 'session') return wait('member_busy', `an open session on "${m.friendlyName}" may still work for the earlier sprint ${sprintId}; this is over when it answers or is closed`, [cloudId(m)]);
        if (result === 'silent') return wait('member_busy', `work of the earlier sprint ${sprintId} on "${m.friendlyName}" was not seen to end yet`, [cloudId(m)]);
        if (result !== 'ended') return no('leftover_not_ended', `${work.hint(sprintId, m.id, CLOUD_ORDER_WORK_FILE)}. Then start again`, [cloudId(m)]);
      }
    }
    return { kind: 'go' };
  }

  /**
   * A member whose sign-in the sprint may renew by itself holds nothing back:
   * a token of an hour has often expired when an order comes. Nor does one of
   * which it is not known.
   */
  function notRenewed(e: OrderLogEntry, f: SupervisorFinding): SupervisorFinding[] {
    if (f.code !== 'base_branch_unverified' || f.level === 'error') return [f];
    const stay = (f.members ?? []).filter((name) => {
      const a = deps.listMembers().find((x) => x.friendlyName.toLowerCase() === name.toLowerCase());
      const seen = a && origins.get(a.id);
      return a !== undefined && !deps.mayRenewAccess(a, seen && seen.folder === a.workFolder ? seen.url : null);
    });
    if (stay.length < (f.members?.length ?? 1)) once(`cloud orders: order ${e.orderId}: not every member could ask the repository for the base branch; the start does not wait for those whose access the sprint may renew itself`);
    return stay.length ? [{ ...f, members: stay }] : [];
  }

  function judge(r: OrderRound, e: OrderLogEntry, all: SupervisorFinding[]): Verdict<object> {
    const findings = all.flatMap((f) => notRenewed(e, f));
    const v = judgeFindings(findings, idsOf(r.creds));
    if (!v) return { kind: 'go' };
    // The whole of it stays on this computer.
    for (const f of holding(findings)) if (f.sentence) once(`cloud orders: order ${e.orderId}: the set-up check found ${logSafe(f.code)}: ${logLine(f.sentence.replace(/\/\/[^\s/@]*@/g, '//'), 4000)}`);
    return v;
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
    if (first.kind === 'refused') return no(first.code, first.message, first.members);

    const seen = await supervisor.overview();
    const mineId = supervisorIds(r, e);
    const off = supervisorWhy(seen, mineId);
    if (off || !seen.ok) return { kind: 'wait', why: off! };
    const ids = new Set([...(supervisorMemberId ? [supervisorMemberId] : []), ...args.members.map((m) => m.id)]);
    const wanted = agents.filter((a) => ids.has(a.cloudMember!.id));
    const [projects, branch, ...read] = await Promise.all([
      r.call('GET', '/device/beads'),
      (async () => { const a = agents.find((x) => x.cloudMember!.id === supervisorMemberId); return a ? defaultBranch(a, args.branch, args.repositoryUrl) : null; })(),
      ...wanted.map((a) => readOrigin(a)),
    ]);
    const listed = isObj(projects?.body) && Array.isArray(projects.body.projects) ? projects.body.projects : [];
    const project = listed.find((p) => isObj(p) && p.projectId === order.projectId) as Obj | undefined;
    const mapped = map(new Map(wanted.map((a, i) => [a.id, read[i].url])), typeof project?.prefix === 'string' ? project.prefix : null, branch);
    if (mapped.kind === 'refused') return no(mapped.code, mapped.message, mapped.members);
    if (mapped.kind === 'open') {
      if (mapped.code === 'origin_unknown') return { kind: 'wait', why: together(originReasons(wanted.map((agent, i) => ({ agent, code: read[i].code })))) };
      if (mapped.code === 'default_branch_unknown') return wait(mapped.code, `${quoted(wanted.filter((a) => cloudId(a) === supervisorMemberId).map((a) => a.friendlyName))} could not read the default branch of the repository, and a sprint never works on that branch. Repair the git access of this member`, mineId);
      return wait(mapped.code);
    }
    const other = supervisorWhy(seen, mineId, mapped.supervisor);
    if (other) return { kind: 'wait', why: other };

    const members = wanted.filter((a) => args.members.some((m) => m.id === a.cloudMember!.id));
    const free = await membersFree(e.orderId, members, seen.body.reserved);
    if (free.kind !== 'go') return free;
    const request = { runId: e.runId!, supervisor: mapped.supervisor, launch: mapped.request, ...(args.retryFailed === true ? { retryFailed: true as const } : {}) };
    const check = await supervisor.check(e.orderId, request);
    if (!check.ok) return refusal(r, e, check);
    const verdict = judge(r, e, check.body.findings);
    if (verdict.kind !== 'go') return verdict;
    if (!check.body.ok) return no('check_failed');
    return { kind: 'go', request: { ...request, storeId: check.body.storeId }, members, memberIds: args.members.map((m) => m.id) };
  }

  /** What a refusal of the supervisor means. No code, or a 5xx: it may pass. */
  function refusal(r: OrderRound, e: OrderLogEntry, a: { status: number; code: string | null; findings: SupervisorFinding[]; failedItems: string[] }): Verdict<object> & { kind: 'wait' | 'refuse' } {
    if (a.findings.length) { const v = judge(r, e, a.findings); if (v.kind !== 'go') return v; }
    const ids = supervisorIds(r, e);
    if (a.code === 'orders_damaged') return { kind: 'wait', why: damagedRecord() };
    // It changed since it was asked about itself; the next look says for whom it runs.
    if (a.code === 'supervisor_other') return wait(a.code, `the supervisor on ${HERE} does not run for the supervisor member of the project`, ids);
    if (a.code === null || a.status >= 500 || a.code === 'orders_unavailable') return wait('supervisor_off', OFF, ids);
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
    if (!s.ok) { await r.leaveOpen(e, supervisorWhy(s, supervisorIds(r, e))!); return true; }
    switch (s.body.phase) {
      case 'none': return false;
      case 'unknown': await r.leaveOpen(e, reason('run_unknown', `the supervisor on ${HERE} cannot tell now whether the sprint runs`)); return true;
      // Its launch runs now, and may still end without a process.
      case 'starting': await r.leaveOpen(e); return true;
      case 'not_started': await giveUp(r, e, reason('not_started', reasonText('not_started'))); return true;
      default: await started(r, e); return true;
    }
  }

  /** What a waiting start may wait for, as far as it can be seen without asking a member or the cloud. */
  function sign(r: OrderRound): string {
    let records: unknown = null;
    try { records = work.records().map((w) => [w.sprintId, w.memberId, w.pid]); } catch { /* damaged */ }
    return JSON.stringify([r.marks(), seenNow?.ok ? seenNow.body : null, linked(r.creds).map((a) => [a.id, a.friendlyName, a.workFolder, deps.runningPrompt(a.id) ?? null, deps.runningPrompt(a.id) === undefined]), records]);
  }

  async function waitFor(r: OrderRound, e: OrderLogEntry, why: Reason | undefined): Promise<void> {
    const now = sign(r);
    const before = waits.get(e.orderId);
    const pause = before && sameReason(before.why, why) && before.sign === now ? Math.min(LOOK_MAX_MS, before.wait * 2) : LOOK_MIN_MS;
    waits.set(e.orderId, { why, sign: now, at: deps.monotonic() + pause, wait: pause });
    await r.leaveOpen(e, why);
  }

  async function start(r: OrderRound, e: OrderLogEntry, order: OrderBody): Promise<void> {
    await startNow(r, e, order);
    if (r.log.get(e.orderId)?.endedAt !== undefined) waits.delete(e.orderId);
  }

  async function startNow(r: OrderRound, given: OrderLogEntry, order: OrderBody): Promise<void> {
    let e = given;
    if (e.state === 'received' && !e.receivedTold) {
      const told = await r.leaveOpen(e);
      if (!told) return;
      e = told;
    }
    if (e.state === 'applying' && await settled(r, e)) return;
    if (stoppedHere(r, e)) { await giveUp(r, e, reason('stopped', reasonText('stopped'))); return; }

    const waiting = waits.get(e.orderId);
    if (waiting && deps.monotonic() < waiting.at && waiting.sign === sign(r)) { await r.leaveOpen(e, waiting.why); return; }

    const ready = await prepare(r, e, order);
    if (ready.kind === 'wait') { await waitFor(r, e, ready.why); return; }
    if (ready.kind === 'refuse') { await giveUp(r, e, ready.why); return; }

    if (e.state === 'received') e = r.log.put({ ...e, state: 'claiming', memberIds: ready.memberIds }, 'received');
    const held = await claim(r, e);
    if (held.kind === 'final') { await refuseStart(r, e, reason(held.code, held.message ?? 'the cloud did not give the run to this device')); return; }
    if (held.kind === 'again') { if (held.answered) await waitFor(r, e, held.code === 'run.blocked' || held.code === 'run.conflict' ? { code: held.code } : undefined); return; }
    if (e.state === 'claiming') e = r.log.put({ ...e, state: 'claimed' }, 'claiming');

    // The claim took a moment: a prompt may have come to a member since.
    const taken = ready.members.filter((m) => deps.runningPrompt(m.id) !== undefined);
    if (taken.length) { await waitFor(r, e, together(taken.map(promptOn))); return; }
    if (e.state === 'claimed') e = r.log.put({ ...e, state: 'applying', sentAt: deps.now() }, 'claimed');
    const answer = await supervisor.start(e.orderId, ready.request);
    if (answer.ok && (answer.body.phase === 'running' || answer.body.phase === 'ended')) { await started(r, e); return; }
    if (await settled(r, e) || answer.ok) return;
    // Nothing was started for it, for certain.
    const over = refusal(r, e, answer);
    if (over.kind === 'wait') await waitFor(r, e, over.why); else await giveUp(r, e, over.why);
  }

  async function unlisted(r: OrderRound, e: OrderLogEntry): Promise<void> {
    // The cloud ended it. A process that was started all the same is found, and the claim decides about it.
    if (e.state === 'applying' && await settled(r, e)) return;
    await giveUp(r, e, reason('order_over', reasonText('order_over')));
  }

  // --- A stop ---

  /** Ends the work of sprints on their members. What is left, as the log keeps it. */
  async function endWork(r: OrderRound, list: OpenWork[]): Promise<OpenWork[]> {
    const ended = new Set<OpenWork>();
    // One that does not answer holds up no other member.
    await Promise.all([...new Set(list.map((w) => w.memberId))].map(async (id) => {
      for (const w of list) if (w.memberId === id && await work.end(w.sprintId, id) === 'ended') ended.add(w);
    }));
    return list.filter((w) => !ended.has(w));
  }

  /** Members of the run as the cloud names them; the others are kept here only. */
  const cloudIds = (open: OpenWork[]): string[] => [...new Set(open.map((w) => w.cloudId).filter((x): x is string => x !== undefined))].slice(0, 50);

  /** What a person can do about them. */
  const leftText = (open: OpenWork[]): { leftMessage?: string } => {
    const text = plain(open.filter((w) => w.cloudId !== undefined).map((w) => work.hint(w.sprintId, w.memberId, CLOUD_ORDER_WORK_FILE)).join('; '));
    return text ? { leftMessage: text } : {};
  };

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

  /** Stops what runs under a run. A text: why it cannot be told whether that ended everything. */
  async function stopRun(r: OrderRound, e: OrderLogEntry): Promise<OpenWork[] | string> {
    const starts = startsOf(r, e);
    const a = await supervisor.stopRun(e.runId!, starts.map((s) => s.orderId));
    if (!a.ok) return supervisorWhy(a, [])!.message!;
    if (!a.body.ended) return `the supervisor on ${HERE} did not see the sprint process end yet`;
    // A sprint of an order that neither side knows may be this run.
    if ((a.body.strays ?? []).some((id) => !r.log.get(id.slice('cloud-'.length)))) return `a sprint of the cloud runs on ${HERE} that this computer has no record of, and it may be this one`;
    const sprints = [...a.body.sprints, ...starts.filter((s) => !a.body.sprints.some((x) => x.orderId === s.orderId)).map((s) => ({ sprintId: `cloud-${s.orderId}`, stop: null }))];
    try { return await endWork(r, openWork(r, sprints, starts.find((s) => s.memberIds)?.memberIds)); } catch { return `${WORK_RECORD} (on ${HERE})`; }
  }

  async function stop(r: OrderRound, given: OrderLogEntry): Promise<void> {
    let e = given;
    if (e.state === 'received') {
      if (!e.receivedTold) {
        const told = await r.leaveOpen(e);
        if (!told) return;
        e = told;
      }
      // How a sprint of the run ended before the stop is kept: that is its result.
      for (const s of startsOf(r, e)) if (s.state === 'applied' && !s.lost && !s.runEnd) await noteEnd(r, s);
      // From here on a start of the run is refused.
      e = r.log.put({ ...e, state: 'applying' }, 'received');
    }
    const left = await stopRun(r, e);
    if (typeof left === 'string') { await r.leaveOpen(e, reason('run_unknown', left)); return; }
    // The outcome of the stop ends the run in the cloud: no report of the run,
    // but of one that had ended before, and that comes first.
    for (const s of startsOf(r, e)) if (s.state === 'applied' && s.runEnd && !s.runEnd.reported) await tellEnd(r, s);
    for (const s of startsOf(r, e)) if (s.state === 'applied' && !s.runEnd) r.log.put({ ...s, runEnd: { status: 'cancelled', reported: true } });
    const ids = cloudIds(left);
    const entry = r.log.put({ ...e, state: 'applied', reported: false, ...(ids.length ? { notEnded: ids, ...leftText(left) } : {}), ...(left.length ? { open: left } : {}) });
    deps.log(`cloud orders: ${r.nameOf(entry)}: applied${left.length ? `; the work on ${left.length} member${left.length === 1 ? '' : 's'} was not seen to end and is looked at again` : ''}`);
    for (const w of left) once(`cloud orders: ${r.nameOf(entry)}: ${work.hint(w.sprintId, w.memberId)}`);
    await r.reportEnd(entry);
  }

  /** The members a stop, or the end of a lost run, could not end: asked again, not at every marker when they do not answer. */
  async function lookAgain(r: OrderRound, e: OrderLogEntry, tell = true): Promise<void> {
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
    const { open: _open, ...kept } = e;
    const { leftMessage: _text, ...rest } = kept;
    const entry = r.log.put({ ...(fewer ? rest : kept), ...(left.length ? { open: left } : {}), ...(fewer ? { notEnded: ids, ...leftText(left), reported: false } : {}) });
    deps.log(`cloud orders: ${r.nameOf(entry)}: ${left.length ? `${left.length} of ${e.open!.length} members left whose work was not seen to end` : 'the work on every member has ended now'}`);
    if (fewer && tell) await r.reportEnd(entry);
  }

  // --- What was started before ---

  /** A stop on the computer itself is saved with a sentence as its reason; the cloud has one word for it. */
  const failure = (end: SprintEnd | null | undefined): Obj => (end?.status === 'cancelled' ? { status: 'failed', terminalReason: 'stopped' } : {
    status: 'failed',
    ...(end?.verdict && /^[A-Z_]{1,40}$/.test(end.verdict) ? { verdict: end.verdict } : {}),
    terminalReason: end?.terminalReason && /^[A-Za-z0-9_.:-]{1,100}$/.test(end.terminalReason) ? end.terminalReason : 'unknown',
  });

  /** Writes down how the sprint of a start ended, when it did. */
  async function noteEnd(r: OrderRound, given: OrderLogEntry): Promise<OrderLogEntry> {
    let e = given;
    const s = await supervisor.state(e.orderId);
    if (s.ok) { if (s.body.phase === 'none') lost.add(e.orderId); else lost.delete(e.orderId); }
    if (s.ok && (s.body.phase === 'ended' || s.body.phase === 'not_started')) {
      const { end } = s.body;
      const passed = end?.status === 'success-with-warnings' || (end?.status === 'success' && (end.verdict === null || end.verdict === 'PASS'));
      const pr = end?.prUrl && /^https?:\/\/[^\s@]{1,2000}$/.test(end.prUrl) ? { prUrl: end.prUrl } : {};
      const body = passed ? { status: 'success', verdict: 'PASS' } : failure(end);
      e = r.log.put({ ...e, runEnd: { status: end?.status === 'cancelled' ? 'cancelled' : passed ? 'success' : 'failed', at: deps.now(), body: { ...body, ...pr, engineRunId: e.sprintId! }, reported: false } });
      deps.log(`cloud orders: ${r.nameOf(e)}: its sprint has ended (${e.runEnd!.status})`);
    } else if (s.ok && s.body.phase === 'none') {
      once(`cloud orders: ${r.nameOf(e)}: the supervisor has no trace of its sprint any more, so nobody can say how it ended; stop the sprint in the cloud to end its run`);
    }
    return e;
  }

  /** Reports how a run ended. Without a body it was stopped by an order. */
  async function tellEnd(r: OrderRound, e: OrderLogEntry): Promise<void> {
    if (await reportRun(r, e, e.runEnd!.body ?? { status: 'failed', terminalReason: 'stopped', engineRunId: e.sprintId! })) { r.log.put({ ...e, runEnd: { ...e.runEnd!, reported: true } }); confirmed.delete(e.orderId); }
  }

  async function follow(r: OrderRound, given: OrderLogEntry): Promise<void> {
    let e = given;
    // A stop of the run is being carried out: its outcome ends the run, not a report.
    if (stopping(r, e)) return;
    if (!e.runEnd) e = await noteEnd(r, e);
    if (deps.monotonic() < (nextAsk.get(e.orderId)?.at ?? -Infinity)) { r.keepOpen(); return; }
    if (e.runEnd) { await tellEnd(r, e); return; }
    if (confirmed.has(e.orderId)) return;
    const held = await claim(r, e);
    if (held.kind !== 'final') return;
    // The one way in which the cloud ends a sprint without an order: its own, and only with a final code.
    deps.log(`cloud orders: ${r.nameOf(e)}: the run is not this device's any more (${logSafe(held.code)}); its sprint is stopped`);
    const left = await stopRun(r, e);
    if (typeof left === 'string') { r.keepOpen(); return; }
    r.log.put({ ...e, lost: true, runEnd: { status: 'cancelled', reported: true }, ...(left.length ? { open: left } : {}) });
  }

  async function look(r: OrderRound): Promise<void> {
    const seen = seenNow = await supervisor.overview();
    if (seen.ok && seen.body.damaged !== undefined) sayDamaged(seen.body.damaged);
    const name = seen.ok ? seen.body.supervisor?.toLowerCase() : undefined;
    const mine = new Set(Object.values(r.supervisors()));
    const others = linked(r.creds).filter((a) => mine.has(cloudId(a)) && a.friendlyName.toLowerCase() !== name);
    // A project whose supervisor member is not registered here has that as its problem.
    const why = mine.size === 0 ? null : supervisorWhy(seen, [...mine]) ?? (others.length ? supervisorWhy(seen, others.map(cloudId), others[0].friendlyName) : null);
    supervisorProblems = why ? [why] : [];
    facts = linked(r.creds).filter((a) => name !== undefined && a.friendlyName.toLowerCase() === name && mine.has(a.cloudMember!.id))
      .map((a) => ({ memberId: a.cloudMember!.id, commands: {}, orders: ['startSprint', 'stopSprint'] }));
  }

  async function tend(r: OrderRound): Promise<void> {
    void lookAtOrigins(r);
    // A hint that comes while this runs is for the next time.
    const again = new Set(resend);
    /** Ended by a stop: only after its outcome was reported, which says more. */
    const stopTold = (e: OrderLogEntry) => r.log.all().every((x) => x.cmd !== 'stopSprint' || x.runId !== e.runId || x.projectId !== e.projectId || x.state !== 'applied' || x.reported);
    for (const e of r.log.all()) {
      if (e.state !== 'applied') continue;
      if (e.cmd === 'startSprint' && e.runEnd?.reported && again.has(e.runId!) && (e.runEnd.body || stopTold(e))) await follow(r, r.log.put({ ...e, runEnd: { ...e.runEnd, reported: false } }));
      else if (e.cmd === 'startSprint' && !e.lost && !e.runEnd?.reported) await follow(r, e);
      else if (e.open?.length) await lookAgain(r, e);
    }
    for (const id of again) resend.delete(id);
  }

  return {
    start, stop, unlisted, look, tend,
    async endLeft(r) { for (const e of r.log.all()) if (e.state === 'applied' && e.open?.length) await lookAgain(r, e, false); },
    async settle(r, e) { return e.state === 'applying' && settled(r, e); },
    hint(runs) {
      if (!Array.isArray(runs)) return false;
      let any = false;
      for (const h of runs.slice(0, MAX_RUNS)) {
        if (!isObj(h) || typeof h.runId !== 'string') continue;
        // Only a hint: the claim is asked again, and its answer decides.
        if (h.action === 'stop') { confirmed.clear(); nextAsk.clear(); any = true; }
        if (h.action === 'resend') { resend.add(h.runId); any = true; }
      }
      return any;
    },
    facts: () => facts,
    left(c, entries) {
      const ids = new Set(entries.flatMap((e) => (e.open ?? []).map((w) => w.memberId)));
      // Of a prompt with a process only a look can say whether it is over; a session says it.
      try { for (const w of work.records()) if (w.message !== undefined) ids.add(w.memberId); } catch { /* damaged: said elsewhere */ }
      return ids.size === 0 ? [] : linked(c).filter((a) => ids.has(a.id)).map((a) => a.cloudMember!.id);
    },
    problems(c, entries, members) {
      const out: Problem[] = [...supervisorProblems];
      try { work.records(); } catch { out.push(damagedWork()); }
      const ids = new Set(members);
      // Without a member id that the cloud takes it would be shown for the whole computer, or dropped.
      out.push(...originReasons(linked(c).filter((a) => ids.has(cloudId(a)) && MEMBER_ID_RE.test(cloudId(a)) && !a.cloud && a.agentType !== 'relay').map((agent) => {
        const last = origins.get(agent.id);
        // One that could not be looked at again says nothing about now.
        return { agent, code: last && last.folder === agent.workFolder && deps.monotonic() - last.at < ORIGIN_LOOK_MS + ORIGIN_GRACE_MS ? last.code : null };
      })));
      for (const e of entries) if (lost.has(e.orderId) && e.state === 'applied' && !e.lost && !e.runEnd) out.push({ ...reason('sprint_lost', `the supervisor on ${HERE} has no trace of this sprint any more, so nobody can say how it ended`), runId: e.runId! });
      return out;
    },
    reset() { supervisorProblems = []; lost.clear(); origins.clear(); confirmed.clear(); resend.clear(); nextLook.clear(); waits.clear(); nextAsk.clear(); facts = undefined; },
  };
}
