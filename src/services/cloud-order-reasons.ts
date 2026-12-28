/**
 * Why a sprint order waits, was refused or could not end everything, in the
 * words of the cloud (docs/api-contract.md "Reasons"): one shape for every
 * report and for the `problems` of a heartbeat.
 *
 * This is the last place before a text leaves the computer. A finding of the
 * supervisor passes with its own sentence only when its code is in SENTENCES.
 * Every other one, also one that a later version adds, gets a fixed text: its
 * sentence may hold an address, a folder or the output of a command.
 */
import type { SupervisorFinding } from './cloud-order-supervisor.js';

/** `members`: cloud ids. */
export interface Reason { code: string; message?: string; members?: string[] }
/** One of the `problems` of a heartbeat. */
export type Problem = Reason & { runId?: string };

const MAX_MESSAGE = 500;
const MAX_MEMBERS = 50;
const CODE_RE = /^[a-z][a-z0-9_.-]{0,63}$/;

/** One line of plain text, as long as a report takes. */
export const plain = (text: string): string => text.replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]+/gu, ' ').trim().slice(0, MAX_MESSAGE);

export function reason(code: string, message?: string, members: readonly string[] = []): Reason {
  const text = message === undefined ? '' : plain(message);
  const ids = [...new Set(members)].slice(0, MAX_MEMBERS);
  return { code, ...(text ? { message: text } : {}), ...(ids.length ? { members: ids } : {}) };
}

/** The same for the cloud: members count as a set. */
export function sameReason(a: Reason | undefined, b: Reason | undefined): boolean {
  if (!a || !b) return a === b;
  const set = (r: Reason): string => [...(r.members ?? [])].sort().join('\n');
  return a.code === b.code && a.message === b.message && set(a) === set(b);
}

/** Several things at once: the code of the first one, every text once, and the members the code is about. */
export function together(list: readonly Reason[]): Reason {
  const { code } = list[0];
  return reason(code, [...new Set(list.map((r) => r.message).filter(Boolean))].join('; '), list.filter((r) => r.code === code).flatMap((r) => r.members ?? []));
}

/** `"a", "b"`, for a text. */
export const quoted = (names: readonly string[]): string => names.map((n) => `"${n}"`).join(', ');

export const SUPERVISOR_RECORD = 'the file "cloud-orders.json" of the supervisor cannot be used: it is damaged, or a newer version wrote it';
export const WORK_RECORD = 'the file "cloud-order-work.json" of the fleet server cannot be used: it is damaged, or a newer version wrote it';

/** Texts of refusals that are not about a finding, or have no sentence of their own. */
const REASONS: Readonly<Record<string, string>> = {
  stopped: 'the sprint was stopped before it started',
  already_started: 'the sprint was started by an earlier order',
  last_start_failed: 'the last start of these items failed; look at that sprint, then start again and confirm it',
  requirements_file_refused: 'the requirements file cannot be used: it must be a tracked file of the repository, inside it, of at most 256 KB',
  request_invalid: 'the supervisor did not take the order',
  not_started: 'the sprint process did not start',
  order_over: 'the order was over before the sprint started',
};
const CHECK_FAILED = 'the set-up check of the supervisor found a problem; the fleet log of that computer has more';
export const reasonText = (code: string): string => REASONS[code] ?? CHECK_FAILED;

/** Findings that may pass by themselves, and what the cloud is told while they last. */
const PASSING: Readonly<Record<string, string>> = {
  member_in_use: 'member_busy', member_busy: 'member_busy', item_in_use: 'item_in_use',
  fleet_server_stopped: 'fleet_server_stopped', backlog_member_not_ready: 'backlog_member_not_ready', backlog_member_unverified: 'backlog_member_not_ready',
  member_offline: 'member_offline', items_unverified: 'items_unverified', origin_unreadable: 'origin_unreadable',
  base_branch_unverified: 'repository_unreadable',
};
/** Warnings that hold back an order. A start on the computer itself goes on with them. */
const HOLDING_WARNINGS: ReadonlySet<string> = new Set(['member_busy', 'base_branch_unverified']);

/** The findings whose sentence has only names, ids, roles, tiers, providers, tools and versions in it. */
const SENTENCES: ReadonlySet<string> = new Set([
  'items_all_closed', 'item_in_use', 'item_not_found', 'member_not_registered', 'role_without_member', 'kb_maintainer_not_in_members', 'tool_missing', 'tool_version',
  'base_branch_missing', 'tier_not_served', 'git_provider_mismatch', 'origin_unreadable',
]);
/** The others. `who`: the names of the members, or "a member". */
const OWN: Readonly<Record<string, (who: string) => string>> = {
  member_in_use: (who) => `another sprint works on ${who}`,
  member_busy: (who) => `another prompt runs on ${who}`,
  item_in_use: () => 'another sprint works on an item of this one',
  fleet_server_stopped: () => 'the fleet server does not answer the supervisor',
  backlog_member_not_ready: (who) => `the supervisor cannot work with the backlog of ${who} yet`,
  backlog_member_unverified: (who) => `the supervisor could not check ${who}, which works with the backlog`,
  member_offline: (who) => `${who} cannot be used: it does not answer, its work folder is missing, or it must be registered again`,
  items_unverified: () => 'the supervisor could not read the backlog, so the items were not checked',
  origin_unreadable: (who) => `the work folder of ${who} is no git clone, or has no git remote "origin"`,
  base_branch_unverified: (who) => `${who} could not ask the repository for the base branch`,
  origin_differs: (who) => `the git remote "origin" is not the same address, written the same way, on ${who} (a clone of another repository: use another member or a new clone)`,
  beads_other_project: (who) => `the backlog in the work folder of ${who} is not the one of this project`,
  beads_not_pushed: () => 'the backlog on this computer has changes that were not pushed',
  items_all_closed: () => 'every item is closed',
  item_not_found: () => 'an item is not in the backlog',
  base_branch_missing: (who) => `the base branch is not at the origin of ${who}`,
  tier_not_served: () => 'no member serves a model tier that the sprint needs',
  role_without_member: () => 'a role has no member that can fill it',
  tool_missing: (who) => `a tool is missing on ${who}`,
  tool_version: (who) => `a tool on ${who} has a version that does not fit`,
  backlog_member_mismatch: () => 'the role backlog can only be the supervisor of the project',
  branch_same_as_base: () => 'the branch is the base branch',
};
/** Looks like an address, a folder or a login. A sentence should never have one; this is the second look. */
const PRIVATE_RE = /:\/\/|\\|\b[A-Za-z]:\/|(?:^|[\s'"(=,[])(?:~|\.{0,2})\/|[^\s'"]@[^\s'"]+[:.]/;

/** The names in a sentence of a supervisor that does not list them. */
const namesIn = (sentence: string): string[] => [
  ...[...sentence.matchAll(/\bmember '([^']+)'/gi)].map((m) => m[1]),
  ...[...sentence.matchAll(/already claims \[([^\]]*)\]/g)].flatMap((m) => m[1].split(', ')),
];

function ofFinding(f: SupervisorFinding, idsOf: (names: string[]) => string[]): Reason {
  const names = [...new Set(f.members ?? (f.member !== undefined ? [f.member] : f.code === 'item_in_use' ? [] : namesIn(f.sentence ?? '')))];
  // Without what is for a person at this computer.
  const sentence = (f.sentence ?? '').replace(/^(?:\[Arg Contract\]|issue-scope overlap rejects launch:) /, '').replace(/(?:\. No sprint was launched .*|\.)$/, '');
  const own = OWN[f.code]?.(names.length ? quoted(names) : 'a member');
  let text = sentence && SENTENCES.has(f.code) && !PRIVATE_RE.test(sentence) ? sentence : own ?? reasonText(f.code);
  if (f.code === 'relaunch_gate') text = `${/^relaunch of '([A-Za-z0-9._-]+)'/.exec(sentence)?.[1] ?? 'an item'}: ${REASONS.last_start_failed}`;
  // Only one sprint holds them: it can be named.
  const holders = [...sentence.matchAll(/\bsprint '([A-Za-z0-9._-]{1,100})' already/g)];
  if (f.code === 'member_in_use' && holders.length === 1) text = text.replace('another sprint', `sprint ${holders[0][1]}`);
  const code = f.code === 'relaunch_gate' ? 'last_start_failed' : PASSING[f.code] ?? (CODE_RE.test(f.code) ? f.code : 'check_failed');
  return reason(code, text, idsOf(names));
}

/** The findings that hold an order back. */
export const holding = (findings: readonly SupervisorFinding[]): SupervisorFinding[] => findings.filter((f) => f.level === 'error' || HOLDING_WARNINGS.has(f.code));

/**
 * What the findings of a set-up check mean for an order. null: nothing holds
 * it back. What stays wins over what may pass; the text has all of them.
 */
export function judgeFindings(findings: readonly SupervisorFinding[], idsOf: (names: string[]) => string[]): { kind: 'wait' | 'refuse'; why: Reason } | null {
  const counts = holding(findings);
  if (!counts.length) return null;
  const stays = counts.filter((f) => PASSING[f.code] === undefined);
  const why = together([...stays, ...counts.filter((f) => !stays.includes(f))].map((f) => ofFinding(f, idsOf)));
  return { kind: stays.length ? 'refuse' : 'wait', why };
}
