/**
 * From a verified sprint order to a request for the supervisor of this
 * computer: which local member each cloud member is, and what each field may
 * hold. The signature proves who gave an order, not that it is harmless, so
 * every rule is checked here again.
 *
 * Pure: it reads no file, asks nobody and starts nothing (cloud-order-run.ts
 * does).
 *
 * Three results:
 *  - request: the body of POST /api/sprints, or what to stop. The set-up check
 *    of the supervisor, the member rules and the permissions still decide;
 *    nothing here switches one of them off;
 *  - refused: the order can never be carried out as it is;
 *  - open: something about this computer is not known yet; ask again later.
 * What is wrong for certain wins over what is not known.
 *
 * Checked elsewhere: that an item exists and is open, that members are free,
 * and that requirementsFile is a tracked file of the repository (this needs
 * the folder of the supervisor; here only its path is checked).
 */
import type { OrderBody, OrderMember, StartSprintArgs, StopSprintArgs } from './cloud-command-verify.js';
import { remoteKey } from './cloud-sprint-sync.js';
import type { Agent } from '../types.js';

/** What a local member is, as far as an order needs it. */
export type LocalMember = Pick<Agent, 'id' | 'friendlyName' | 'agentType' | 'cloudMember'>;

export interface OrderMapContext {
  deviceId: string;
  /** Every member registered here, as it is now. */
  members: readonly LocalMember[];
  /** The supervisor member (cloud id) and beads prefix of the order's project; undefined while not known. */
  project?: { supervisorMemberId: string; prefix: string | null };
  /** The origin of the member's work folder; null when it could not be read. */
  origin(member: LocalMember): string | null;
  /** The default branch of the repository's origin; null while not known. */
  defaultBranch: string | null;
}

/** The body of POST /api/sprints. Has no field that relaxes a check. */
export interface OrderLaunchRequest {
  issue: string;
  members: string[];
  branch: string;
  base: string;
  roleMap?: Record<string, string[]>;
  goal?: string;
  maxCycles?: number;
  budget?: number;
  phases?: { regression: 'run' | 'skip' };
  requirementsFile?: string;
}

export type OrderRefusal =
  | 'member_not_linked' | 'member_ambiguous' | 'member_relay' | 'role_not_allowed'
  | 'repository_mismatch' | 'item_not_found' | 'branch_not_allowed' | 'requirements_file_refused';
export type OrderOpen = 'project_unknown' | 'prefix_unknown' | 'origin_unknown' | 'default_branch_unknown';

export type StartMapResult =
  | { kind: 'request'; supervisor: string; request: OrderLaunchRequest }
  /** `members`: the cloud ids it is about. */
  | { kind: 'refused'; code: OrderRefusal; message: string; members?: string[] }
  | { kind: 'open'; code: OrderOpen };

/** The roles an order may fill (contract, member roles). */
export const ORDER_ROLES: ReadonlySet<string> = new Set([
  'planner', 'plan-reviewer', 'doer', 'reviewer', 'deployer', 'integ-test-runner', 'regression-test-runner', 'ci-watcher', 'harvester', 'backlog', 'kb_maintainer',
]);

/** The most a report takes. */
const MAX_MESSAGE = 500;

/** Why a branch name is refused; undefined when it is allowed. Stricter than for a local start: it goes into git commands. */
function branchProblem(name: string): string | undefined {
  if (!/^[A-Za-z0-9._/-]{1,200}$/.test(name)) return 'has characters that are not allowed or is too long';
  if (/^[-/.]/.test(name)) return 'starts with -, / or .';
  if (/[/.]$/.test(name)) return 'ends with / or .';
  if (/\.\.|\/\/|\/\./.test(name)) return 'holds .., // or /.';
  if (name.split('/').some((p) => p.toLowerCase().endsWith('.lock'))) return 'has a part that ends with .lock';
  if (/^(?:[A-Z]+_)?HEAD$/i.test(name)) return 'is a name git uses itself';
  // Another spelling of a branch: git takes heads/main for main.
  if (/^(?:refs|heads|tags|remotes|origin)(?:\/|$)/i.test(name)) return 'must be the plain name, without refs, heads, tags, remotes or origin in front';
  return undefined;
}

/** Names that differ in case only are one branch, as for a local start. The other spellings a local start knows are refused above. */
const branchKey = (name: string): string => name.toLowerCase();

function filePathOk(file: string): boolean {
  return file.length >= 1 && file.length <= 500 && !/[\\:\p{Cc}]/u.test(file) && !/^[-/]/.test(file)
    && !file.split('/').some((p) => p === '' || p === '.' || p === '..' || p.toLowerCase() === '.git');
}

export function mapStartOrder(order: OrderBody, ctx: OrderMapContext): StartMapResult {
  const args = order.args as StartSprintArgs;
  const refused = (code: OrderRefusal, message: string, members: string[] = []): StartMapResult => ({ kind: 'refused', code, message: message.slice(0, MAX_MESSAGE), ...(members.length ? { members } : {}) });
  /** For a text only: the name here, else the one the cloud sent. */
  const named = (ids: string[]): string => ids.map((id) => ctx.members.find((m) => m.cloudMember?.id === id && m.cloudMember.deviceId === ctx.deviceId)?.friendlyName
    ?? [...args.members, ...Object.values(args.roles).flat()].find((m) => m.id === id)?.name ?? 'the supervisor of the project').join(', ');

  // Fields first: these need nothing of this computer.
  for (const field of ['branch', 'base'] as const) {
    const problem = branchProblem(args[field]);
    if (problem !== undefined) return refused('branch_not_allowed', `the ${field} name ${problem}`);
  }
  if (branchKey(args.branch) === branchKey(args.base)) return refused('branch_not_allowed', 'the branch is the base branch');
  if (args.requirementsFile !== undefined && !filePathOk(args.requirementsFile)) return refused('requirements_file_refused', 'the requirements file is not a path inside the repository');
  const doubles = args.items.filter((x, i) => args.items.indexOf(x) !== i);
  if (doubles.length) return refused('item_not_found', `named twice: ${[...new Set(doubles)].join(', ')}`);

  const roles = Object.entries(args.roles);
  const unknownRoles = roles.map(([role]) => role).filter((role) => !ORDER_ROLES.has(role));
  if (unknownRoles.length) return refused('role_not_allowed', `this version does not know the role ${unknownRoles.join(', ')}`);
  const listed = new Set(args.members.map((m) => m.id));
  for (const [role, list] of roles) {
    const stray = role === 'backlog' ? [] : list.filter((m) => !listed.has(m.id));
    if (stray.length) return refused('role_not_allowed', `the role ${role} names a member that is not in the member list: ${named(stray.map((m) => m.id))}`, stray.map((m) => m.id));
  }

  // Members: by the link the cloud stored here, for this device. A name in the order is only for a text.
  const { project } = ctx;
  if (project) {
    const others = (args.roles.backlog ?? []).filter((m) => m.id !== project.supervisorMemberId);
    if (others.length) return refused('role_not_allowed', 'the role backlog can only be the supervisor of the project', others.map((m) => m.id));
  }
  const wanted = new Set([...(project ? [project.supervisorMemberId] : []), ...listed]);
  const local = new Map<string, LocalMember>();
  const bad: Record<'member_not_linked' | 'member_ambiguous' | 'member_relay', string[]> = { member_not_linked: [], member_ambiguous: [], member_relay: [] };
  for (const id of wanted) {
    const found = ctx.members.filter((m) => m.cloudMember?.id === id && m.cloudMember.deviceId === ctx.deviceId);
    if (found.length === 0) bad.member_not_linked.push(id);
    else if (found.length > 1) bad.member_ambiguous.push(id);
    else if (found[0].agentType === 'relay') bad.member_relay.push(id);
    // The supervisor takes members by name, in any letter case: a name two members have names neither.
    else if (ctx.members.filter((m) => m.friendlyName.toLowerCase() === found[0].friendlyName.toLowerCase()).length > 1) bad.member_ambiguous.push(id);
    else local.set(id, found[0]);
  }
  if (bad.member_not_linked.length) return refused('member_not_linked', `not registered on this computer: ${named(bad.member_not_linked)}`, bad.member_not_linked);
  if (bad.member_ambiguous.length) return refused('member_ambiguous', `cannot be told apart on this computer (two members with this link, or with this name): ${named(bad.member_ambiguous)}`, bad.member_ambiguous);
  if (bad.member_relay.length) return refused('member_relay', `reached through another apra-fleet server: ${named(bad.member_relay)}`, bad.member_relay);

  // Every folder the sprint works in must be a clone of the ordered repository.
  const repository = remoteKey(args.repositoryUrl);
  const origins = [...local].map(([id, m]) => { const url = ctx.origin(m); return { id, key: url === null ? null : remoteKey(url) }; });
  const elsewhere = origins.filter((o) => o.key !== null && repository !== null && o.key !== repository);
  if (repository === null) return refused('repository_mismatch', 'the repository of the order is not an address of a git server');
  if (elsewhere.length) return refused('repository_mismatch', `the work folder is a clone of another repository: ${named(elsewhere.map((o) => o.id))}. Choose members whose work folder is a clone of the ordered one, or clone it into a new folder`, elsewhere.map((o) => o.id));

  if (project && project.prefix !== null) {
    const foreign = args.items.filter((x) => !x.startsWith(`${project.prefix}-`));
    if (foreign.length) return refused('item_not_found', `not an item of this project: ${foreign.join(', ')}`);
  }
  if (ctx.defaultBranch !== null && branchKey(args.branch) === branchKey(ctx.defaultBranch)) return refused('branch_not_allowed', 'the branch is the default branch of the repository');

  if (!project) return { kind: 'open', code: 'project_unknown' };
  if (project.prefix === null) return { kind: 'open', code: 'prefix_unknown' };
  if (origins.some((o) => o.key === null)) return { kind: 'open', code: 'origin_unknown' };
  if (ctx.defaultBranch === null) return { kind: 'open', code: 'default_branch_unknown' };

  const names = (list: OrderMember[]): string[] => [...new Set(list.map((m) => local.get(m.id)!.friendlyName))];
  // An empty list fills no role: the supervisor picks, as for a local start without it.
  const roleMap = Object.fromEntries(roles.filter(([, list]) => list.length).map(([role, list]) => [role, names(list)]));
  const { budgetUsd, maxCycles } = args.limits;
  return {
    kind: 'request',
    supervisor: local.get(project.supervisorMemberId)!.friendlyName,
    request: {
      issue: args.items.join(','),
      members: names(args.members),
      branch: args.branch,
      base: args.base,
      ...(Object.keys(roleMap).length ? { roleMap } : {}),
      ...(args.goal !== undefined ? { goal: args.goal } : {}),
      ...(maxCycles !== undefined ? { maxCycles } : {}),
      ...(budgetUsd !== undefined ? { budget: budgetUsd } : {}),
      ...(args.phases !== undefined ? { phases: { regression: args.phases.regression } } : {}),
      ...(args.requirementsFile !== undefined ? { requirementsFile: args.requirementsFile } : {}),
    },
  };
}

/** What a stop is about: a run of the cloud and the number of the order. Never a sprint name or a process. */
export function mapStopOrder(order: OrderBody): { projectId: string; runId: string; orderNo: number } {
  const { runId, orderNo } = order.args as StopSprintArgs;
  return { projectId: order.projectId, runId, orderNo };
}
