// =============================================================================
// Sprint set-up check -- the member, repository and beads probes a launch and
// POST /api/sprints/check share (docs/supervisor-api.md "Set-up check").
//
// READ-ONLY by construction: the only fleet calls are member_detail (without
// `refresh`) and the commands listed in readMember(). No fetch, stash,
// checkout, reservation, beads set-up or pull, credential or file write.
//
// Two steps: readMember() gathers facts per member, in parallel, under ONE
// time budget; judge() turns the facts into findings. A finding is an ERROR
// only when the sprint process is certain to stop on the same fact later. A
// fact that is missing, late, or that the launch repairs itself is a WARNING,
// so a launch that works without this check still works with it.
// =============================================================================

import { createMemberLookup, createRoleMemberResolver, pruneMissingRoleMembers, describeEmptiedRoles } from '../../fleet-sprint/role-members.mjs';
import { ROLE_BACKLOG, selectBacklogMember } from '../../fleet-sprint/backlog-role.mjs';
import { ROLE_KB_MAINTAINER } from '../../fleet-sprint/kb-maintainer.mjs';
import { ROLES } from '../../fleet-sprint/contracts.mjs';
import { computeBranchEnsureMembers } from '../../fleet-sprint/runner.js';
import { BEADS_READING_ROLES, createBeadsIdentityProber, verifyPinnedToolVersions } from '../../fleet-sprint/beads-identity-check.mjs';
import { compareIdentity, hasBeadsDatabase, remoteAddressLine } from '../../fleet-sprint/beads-identity.mjs';
import { BeadsIdentityError, BEADS_IDENTITY_FAILURE_REASONS } from '../../fleet-sprint/errors.mjs';
import { discoverScope } from '../../fleet-sprint/beads-scope.mjs';
import { BEADS_VERSION, TOOL_VERSION_PROBES, checkPinnedVersion, parseVersionLine } from '../../fleet-sprint/tool-version-pin.mjs';
import { GIT_NO_PROMPT_FLAGS } from '../../fleet-sprint/dolt-sync.mjs';
import { getSeCommands } from '../../fleet-sprint/se-os-commands.mjs';
import { assertPrMemberProviderMatchesRepo, redactUrlUserinfo, VCS_PROVIDER_MISMATCH } from '../../fleet-sprint/vcs-auth.mjs';
import { fleetMembersUnavailableReason } from './fleet-members.mjs';
import { createScopeGuard, formatMissingRoots, formatScopeConflict } from './scope-overlap.mjs';
import { extractTeardownSection, parseTeardownSection, selectTeardown, teardownProblem, teardownShellOf } from '../../fleet-sprint/teardown.mjs';

/** Total time for all member probes of one launch. */
export const LAUNCH_CHECK_BUDGET_MS = 8_000;
/** Total time for all member probes of one POST /api/sprints/check. */
export const CHECK_ONLY_BUDGET_MS = 30_000;

/** What a check without findings still does not prove. */
export const CHECK_NOTES = Object.freeze([
    'An LLM credential that is present on a member is no proof that the provider accepts it: only the first prompt shows that.',
    'The check changes nothing and reserves nothing, so the state can change before the launch.',
]);

const DEPLOY_FILE = 'deploy.md';
const PLAYBOOK_FILE = 'integ-test-playbook.md';

/** Normal for many repositories: listed, but no reason to warn at each launch. */
export const QUIET_CODES = new Set(['deploy_file_missing', 'playbook_missing']);

/** One line of printable ASCII, without URL credentials, capped. */
export function plainText(text, max = 300) {
    const t = redactUrlUserinfo(String(text ?? '')).replace(/[^\x20-\x7e]+/g, ' ').replace(/\s+/g, ' ').trim();
    return t.length > max ? `${t.slice(0, max)}...` : t;
}

/** `about`: the members of a finding that is about more than one. @returns {{ code: string, member?: string, members?: string[], level: 'error'|'warning', sentence: string }} */
export function finding(level, code, sentence, member, about) {
    return { code, ...(member ? { member } : {}), ...(about ? { members: about } : {}), level, sentence: plainText(sentence, 2000) };
}

const names = (list) => list.map((m) => `'${m}'`).join(', ');
const firstLine = (text) => String(text ?? '').trim().split(/\r?\n/)[0].trim();

// ---------------------------------------------------------------------------
// Items: judged on rows of the supervisor's tracker copy
// ---------------------------------------------------------------------------

/**
 * Are the requested items open? `fresh` rows were read by this very launch; an
 * older copy can miss a reopened or new item, so it only warns.
 * @param {{ rows: object[], fresh: boolean, issueRoots: string[] }} opts
 */
export function checkItemsOpen({ rows, fresh, issueRoots }) {
    const { byId, scopeIds } = discoverScope(rows, issueRoots);
    const isClosed = (id) => byId.get(id)?.status === 'closed';
    const closedRoots = issueRoots.filter(isClosed);
    if (closedRoots.length === 0) return [];
    if ([...scopeIds].every(isClosed)) {
        return [finding(fresh ? 'error' : 'warning', 'items_all_closed',
            `Nothing to do: ${names(issueRoots)} and everything below are closed. Reopen an item or choose an open one.`)];
    }
    return [finding('warning', 'item_closed', `${names(closedRoots)} is closed. The sprint only works on the open items in its scope.`)];
}

/**
 * Items existing, open and free, judged without a beads pull.
 * @param {{ snapshot: { rows: object[]|null, asOf: number|null }, ledger: object, issueRoots: string[] }} opts
 */
export async function previewItems({ snapshot, ledger, issueRoots }) {
    if (!snapshot || !Array.isArray(snapshot.rows)) {
        return [finding('warning', 'items_unverified', 'The supervisor has not read the tracker yet, so the items were not checked. The launch checks them.')];
    }
    const { rows, asOf } = snapshot;
    const out = [];
    const { missingRoots, suggestions, conflicts } = await createScopeGuard({ ledger, listAllBeads: async () => rows }).checkLaunch(issueRoots);
    if (missingRoots.length > 0) {
        const when = Number.isFinite(asOf) ? ` of ${new Date(asOf).toISOString()}` : '';
        out.push(finding('warning', 'item_not_found',
            `${formatMissingRoots(missingRoots, suggestions).split('. ')[0]}. This is the supervisor's copy${when}; the launch reads the tracker again and refuses if they are still missing.`));
    }
    if (conflicts.length > 0) out.push(finding('error', 'item_in_use', formatScopeConflict(conflicts)));
    return [...out, ...checkItemsOpen({ rows, fresh: false, issueRoots })];
}

// ---------------------------------------------------------------------------
// Members: who must work, facts, judgement
// ---------------------------------------------------------------------------

/**
 * Registration findings plus the member sets the sprint process will use,
 * resolved with the engine's own role rules. The member list takes exact names,
 * as the sprint process does; a role map entry may be anything the fleet
 * server accepts. The engine's rules see the entries as written; the returned
 * sets hold registered names.
 */
function planMembers({ members, roleMap, rows, allowMissingMembers }) {
    const findings = [];
    const registered = new Map(rows.filter((r) => r && r.name).map((r) => [r.name, r]));
    const find = createMemberLookup(rows);
    const has = (m) => find(m) !== undefined;
    const canonical = (m) => find(m)?.name ?? m;
    const valid = members.filter((m) => registered.has(m));
    const missing = members.filter((m) => !registered.has(m));
    const none = members.length > 0 && valid.length === 0;
    for (const m of missing) {
        const hint = has(m) ? ` The member list needs the exact name: '${canonical(m)}'.` : '';
        findings.push(finding(allowMissingMembers && !none ? 'warning' : 'error', 'member_not_registered',
            allowMissingMembers && !none
                ? `Member '${m}' is not registered with the fleet. The sprint runs without it.${hint}`
                : `Member '${m}' is not registered with the fleet. Register it or take it out of the list.${hint}`, m));
    }

    let map = roleMap && typeof roleMap === 'object' ? roleMap : null;
    if (allowMissingMembers) {
        const pruned = pruneMissingRoleMembers(map, has);
        map = pruned.roleMap ?? null;
        for (const e of describeEmptiedRoles({ members: valid, pruned })) {
            findings.push(finding(e.fatal ? 'error' : 'warning', 'role_without_member', e.sentence));
        }
    }
    const listOf = (role) => (map && Array.isArray(map[role]) ? map[role] : []);
    const { getMemberForRole, getMembersForRole } = createRoleMemberResolver({ members: valid, roleMap: map });
    const known = (list) => new Set(list.filter((m) => typeof m === 'string' && m).map(canonical));
    const backlog = canonical(selectBacklogMember({ roleMap: map ?? undefined, members: valid }).member);
    const branchMembers = known(computeBranchEnsureMembers(getMembersForRole, null, []));
    const beadsMembers = known([...valid, backlog, ...BEADS_READING_ROLES.flatMap(getMembersForRole)]);
    const mustWork = new Set([...branchMembers, ...beadsMembers]);

    const strayMaintainers = listOf(ROLE_KB_MAINTAINER).filter((m) => !valid.includes(m) && !missing.includes(m));
    for (const m of strayMaintainers) {
        findings.push(finding('error', 'kb_maintainer_not_in_members', `Member '${m}' has the role '${ROLE_KB_MAINTAINER}' but is not in the member list. Add it to the list or remove it from the role map.`, m));
    }
    const roleOnly = new Map();
    for (const role of Object.keys(map ?? {})) {
        if (role === ROLE_KB_MAINTAINER) continue;
        for (const m of listOf(role)) if (!members.includes(m)) roleOnly.set(m, [...(roleOnly.get(m) ?? []), role]);
    }
    for (const [m, roles] of roleOnly) {
        if (has(m)) continue;
        findings.push(finding(mustWork.has(m) ? 'error' : 'warning', 'member_not_registered',
            `Member '${m}' (role ${names(roles)}) is not registered with the fleet. Register it or take it out of the role map.`, m));
    }

    const reservable = valid.filter((m) => !registered.get(m).unreservable);
    const aligned = reservable.length > 0 ? reservable : valid;
    return {
        findings, registered, canonical, backlog,
        harvester: canonical(getMemberForRole('harvester')),
        deployer: canonical(getMemberForRole('deployer')),
        probed: [...known([...mustWork, ...roleOnly.keys()])].filter(has),
        mustWork, beadsMembers,
        identityMembers: known([...valid, backlog]),
        aligned,
        originMembers: new Set([...branchMembers, ...(aligned.length > 1 ? aligned : [])]),
        llmMembers: known(ROLES.flatMap(getMembersForRole)),
    };
}

/** A parsed member_detail answer that says "offline". */
const isOffline = (detail) => detail?.connectivity?.status === 'offline';

/**
 * Gather one member's facts. Every key stays undefined until its probe
 * answered, so an unfinished probe can be told apart at the deadline. Never
 * rejects. Each command is one plain call without quoting or expansion, the
 * same text in PowerShell, Git Bash, macOS and Linux; the one path that
 * differs per shell comes from the SE command builders.
 */
async function readMember({ member, row, session, readGit, base, timeoutS, beadsGate, readBeads, facts }) {
    const run = (cmd) => session.run(member, cmd, timeoutS);
    const detail = session.memberDetail(member).then(
        (value) => { facts.detail = { value }; return value; },
        (err) => { facts.detail = { error: plainText(err && err.message ? err.message : err) }; return null; },
    );
    // execute_command starts a stopped cloud machine, so a member that was not
    // just seen online gets no command before member_detail says connected.
    const seenOnline = row.type === 'local' || (row.type === 'remote' && row.llm_auth && row.llm_auth !== 'offline');
    if (!seenOnline) {
        const d = await detail;
        if (!d || isOffline(d)) { facts.skipped = true; return; }
    }

    const git = async () => {
        facts.origin = await run('git remote get-url origin');
        if (!facts.origin.ok || !base) return;
        facts.refs = await run(`git ${GIT_NO_PROMPT_FLAGS} ls-remote origin ${base}`);
        const sha = headSha(facts.refs, base);
        // The commit is only readable when this clone already has it.
        if (sha) facts.files = await run(`git ls-tree --name-only ${sha} -- ${DEPLOY_FILE} ${PLAYBOOK_FILE}`);
        // Its Teardown section is checked only when deploy.md is there.
        if (sha && facts.files.ok && facts.files.output.split(/\r?\n/).some((l) => l.trim() === DEPLOY_FILE)) {
            facts.deployText = await run(`git show ${sha}:${DEPLOY_FILE}`);
        }
    };
    const bdVersion = run(TOOL_VERSION_PROBES.bd);
    const tools = async () => {
        try {
            await verifyPinnedToolVersions({
                members: [member], timeoutS,
                command: async (cmd) => {
                    if (cmd === TOOL_VERSION_PROBES.bd) return bdVersion;
                    const res = await run(cmd);
                    if (cmd !== TOOL_VERSION_PROBES.dolt) facts.fleetDolt = res;
                    return res;
                },
                // Only a Windows member's command depends on its shell, which
                // the member list does not give.
                memberShell: async () => {
                    if (row.os === 'linux' || row.os === 'macos') return getSeCommands({ os: row.os, shell: '' });
                    const d = await detail;
                    if (!d || !d.os) throw new Error('member OS unknown');
                    return getSeCommands({ os: d.os, shell: d.shell ?? '' });
                },
            });
            facts.tools = { ok: true };
        } catch (err) {
            facts.tools = { error: err };
        }
    };
    const beads = async () => {
        // A bd of another version may convert the database it opens.
        const bd = await bdVersion;
        if (!readBeads || !bd.ok || !checkPinnedVersion(bd.output, BEADS_VERSION).ok) return;
        facts.bdUsable = true;
        await beadsGate;
        facts.gateOpen = true;
        facts.beads = await createBeadsIdentityProber({ command: run, timeoutS }).probe(member);
    };
    await Promise.all([detail, readGit ? git() : null, tools(), beads()]);
}

/** `<sha> <ref>` lines of git ls-remote as ref -> sha. */
function parseRefs(output) {
    const refs = new Map();
    for (const line of String(output ?? '').split(/\r?\n/)) {
        // What a shell profile printed may stand before it in the line.
        const m = /([0-9a-f]{64}|[0-9a-f]{40})\s+(\S+)$/.exec(line.trim());
        if (m) refs.set(m[2], m[1]);
    }
    return refs;
}
const headSha = (res, base) => (res && res.ok ? parseRefs(res.output).get(`refs/heads/${base}`) : undefined);

function judgeReachable(member, plan, facts) {
    const { detail } = facts;
    const row = plan.registered.get(member);
    const why = plainText(detail.value.connectivity.error || 'no detail');
    if (detail.value.type === 'local') {
        return finding(plan.mustWork.has(member) ? 'error' : 'warning', 'member_offline', `Member '${member}' cannot be used: ${why}. Create its work folder or register the member again.`, member);
    }
    if (detail.value.cloud) {
        return finding('warning', 'member_offline', `Cloud member '${member}' is not running (${why}). The launch tries to start it.`, member);
    }
    // Two reads must agree before an SSH member counts as down.
    const certain = row.type === 'remote' && row.llm_auth === 'offline' && plan.mustWork.has(member);
    return finding(certain ? 'error' : 'warning', 'member_offline', `Member '${member}' cannot be reached (${why}). Switch it on or check its connection.`, member);
}

const NOT_THERE = /No such file|not found|not\s+recognized|cannot\s+find/i;

/**
 * The sprint uses the fleet's own dolt, else the one on PATH. So a wrong
 * version proves something only when the fleet's own one answered, or the
 * member clearly said that it is not there.
 */
function doltIsProven({ fleetDolt }) {
    if (!fleetDolt) return false;
    if (fleetDolt.ok) return Boolean(parseVersionLine(fleetDolt.output));
    return !fleetDolt.unreachable && NOT_THERE.test(fleetDolt.error);
}

function judgeTools(member, plan, facts) {
    const err = facts.tools?.error;
    if (!err) return [];
    const surelyStops = plan.beadsMembers.has(member) ? 'error' : 'warning';
    const reason = err instanceof BeadsIdentityError ? err.reason : null;
    if (reason === BEADS_IDENTITY_FAILURE_REASONS.MISSING_TOOL) {
        return [finding(surelyStops, 'tool_missing', `'bd' is not installed on member '${member}' or not on its PATH. Run the fleet install for this member again.`, member)];
    }
    if (reason === BEADS_IDENTITY_FAILURE_REASONS.VERSION_MISMATCH) {
        return err.details.offenders.map((o) => {
            const proven = !o.notRunnable && /^\d+\.\d+/.test(o.found) && (o.tool !== 'dolt' || doltIsProven(facts));
            return proven
                ? finding(surelyStops, 'tool_version', `Member '${member}' has ${o.tool} ${o.found}; the sprint needs ${o.tool} ${o.expected}.x. Run the fleet install for this member again.`, member)
                : finding('warning', 'check_failed', o.tool === 'dolt' && !o.notRunnable
                    ? `The dolt that the sprint uses on member '${member}' could not be read; another one there says ${plainText(o.found)}.`
                    : `The ${o.tool} version of member '${member}' could not be read: ${plainText(o.found)}.`, member);
        });
    }
    return [finding('warning', 'check_failed', `The tool versions of member '${member}' could not be read: ${plainText(err.message ?? err)}.`, member)];
}

const FIELD_WORDS = { prefix: 'beads prefix', syncRemote: 'beads remote', repoRemote: "git 'origin'" };

function judgeBeads(member, plan, facts, expected) {
    if (!facts.beads) return [];
    const { identity } = facts.beads;
    if (!hasBeadsDatabase(identity) || (expected?.syncRemote && !identity.syncRemote)) {
        return [finding('warning', 'beads_setup_needed',
            `The beads database of member '${member}' is not set up, or could not be read. The launch sets it up from the shared remote; if that fails, run 'bd where' in the member's work folder.`, member)];
    }
    if (!expected) return [];
    return compareIdentity(expected, identity, { skipUnresolved: true }).mismatches.map((x) => finding(
        plan.identityMembers.has(member) ? 'error' : 'warning', 'beads_other_project',
        `Member '${member}' works on another project than this supervisor: its ${FIELD_WORDS[x.field] ?? x.field} is '${plainText(x.actual)}', expected '${plainText(x.expected)}'. Use a member whose work folder is a clone of this project.`, member));
}

const NO_ORIGIN = /No such remote|not a git repository/i;

function judgeOrigins(plan, factsOf) {
    const out = [];
    for (const m of plan.probed) {
        const { origin } = factsOf(m);
        if (!origin || origin.ok) continue;
        // Only git's own answer proves anything; a time-out or a lost
        // connection does not.
        out.push(!NO_ORIGIN.test(origin.error)
            ? finding('warning', 'check_failed', `The repository of member '${m}' could not be read: ${plainText(origin.error)}.`, m)
            : finding('error', 'origin_unreadable', `The work folder of member '${m}' has no git remote 'origin'. Point the member at a clone of the repository.`, m));
    }
    // The launch alignment compares the URLs as text, so the same repository
    // written in two ways is refused there too.
    // It leaves out members named only in the role map: those just warn.
    const read = plan.probed.filter((m) => factsOf(m).origin?.ok);
    const urls = read.map((m) => [m, remoteAddressLine(factsOf(m).origin.output)]).filter(([, u]) => u);
    const distinct = (list) => new Set(list.map(([, u]) => u)).size > 1;
    if (distinct(urls)) {
        out.push(finding(distinct(urls.filter(([m]) => plan.aligned.includes(m))) ? 'error' : 'warning', 'origin_differs',
            `The members do not have the same git 'origin': ${urls.map(([m, u]) => `${m} = ${plainText(u)}`).join(', ')}. For clones of the same repository, write the address the same way on every member. For a clone of another repository, do not change its address: use another member, or make a new clone in a new folder.`, undefined, urls.map(([m]) => m)));
        return out;
    }
    // The launch alignment takes the first line, so it would refuse them.
    const first = read.map((m) => [m, firstLine(factsOf(m).origin.output)]);
    const noisy = read.filter((m) => remoteAddressLine(factsOf(m).origin.output) !== firstLine(factsOf(m).origin.output));
    if (noisy.length > 0 && distinct(first.filter(([m]) => plan.aligned.includes(m)))) {
        out.push(finding('error', 'origin_unreadable', `The shell profile of ${names(noisy)} prints text before the answer of a command, so the launch cannot read the git 'origin' there. Let the profile print nothing when a command is run.`, undefined, noisy));
    }
    return out;
}

function judgeBase(plan, factsOf, base) {
    const out = [];
    const absent = [];
    let other = false;
    const failed = [];
    for (const m of plan.probed) {
        const { refs } = factsOf(m);
        if (!refs) continue;
        if (!refs.ok) { failed.push([m, plainText(refs.error, 160)]); continue; }
        const found = parseRefs(refs.output);
        if (found.has(`refs/heads/${base}`)) continue;
        // git fetch also takes a tag or a full ref name.
        if ([base, `refs/${base}`, `refs/tags/${base}`].some((r) => found.has(r))) other = true;
        else absent.push(m);
    }
    if (absent.length > 0) out.push(finding('error', 'base_branch_missing', `The base branch '${base}' does not exist on origin (asked by ${names(absent)}). Push it or choose another base.`, undefined, absent));
    if (other) out.push(finding('warning', 'base_not_a_branch', `The base '${base}' exists on origin, but not as a branch name. Use the plain name of a branch.`));
    if (failed.length > 0) out.push(finding('warning', 'base_branch_unverified', `Not every member could ask origin for the base branch '${base}': ${failed.map((f) => f.join(': ')).join('; ')}. Check the network and the git access of these members.`, undefined, failed.map(([m]) => m)));
    return out;
}

function judgeFiles(plan, factsOf, base) {
    const reads = plan.probed.map((m) => factsOf(m).files).filter(Boolean);
    if (reads.length === 0) return [];
    const read = reads.find((r) => r.ok);
    if (!read) {
        return [finding('warning', 'base_files_unverified', `${DEPLOY_FILE} and ${PLAYBOOK_FILE} could not be read on '${base}': no member has its newest commit yet. The launch fetches it.`)];
    }
    const present = new Set(read.output.split(/\r?\n/).map((l) => l.trim()));
    return [
        [DEPLOY_FILE, 'deploy_file_missing', 'Without it the sprint does not deploy and runs no integration test.'],
        [PLAYBOOK_FILE, 'playbook_missing', 'Without it the sprint runs no integration test.'],
    ].filter(([file]) => !present.has(file))
        .map(([file, code, effect]) => finding('warning', code, `${file} is not on the base branch '${base}'. ${effect} Add it if you need that.`))
        .concat(present.has(DEPLOY_FILE) ? judgeTeardown(plan, factsOf, base) : []);
}

/** deploy.md's Teardown on the base branch: missing or not runnable only warns, never refuses. */
function judgeTeardown(plan, factsOf, base) {
    const reads = plan.probed.map((m) => factsOf(m).deployText).filter(Boolean);
    const text = reads.find((r) => r.ok);
    if (!text) {
        // deploy.md is on the base branch but could not be read in time: say
        // the Teardown was not checked rather than skip it silently.
        return reads.length === 0 ? [] : [finding('warning', 'teardown_unchecked', `${DEPLOY_FILE}'s Teardown on the base branch '${base}' was not checked: reading it failed (${String(reads[0].output || reads[0].error || 'no output').trim().slice(0, 200)}). The sprint checks it again at start.`)];
    }
    const section = extractTeardownSection(text.output);
    if (section === null) {
        return [finding('warning', 'teardown_missing', `${DEPLOY_FILE} on the base branch '${base}' has no Teardown section, so instances its deploys start are left running. Add one: commands plus a Check line.`)];
    }
    const problem = teardownProblem(section);
    if (problem) {
        return [finding('warning', 'teardown_not_runnable', `${DEPLOY_FILE} on the base branch '${base}': ${problem}.`)];
    }
    // Runnable somewhere, but on the member that deploys?
    const detail = factsOf(plan.deployer)?.detail?.value;
    const kind = teardownShellOf(detail);
    if (kind !== null && !selectTeardown(parseTeardownSection(section), kind).runnable) {
        const [tag, label] = kind === 'posix' ? ['sh', 'a sh shell'] : ['powershell', 'PowerShell'];
        return [finding('warning', 'teardown_not_runnable', `${DEPLOY_FILE} on the base branch '${base}' has no Teardown commands and Check line for ${label}, which the deployer '${plan.deployer}' uses, so instances it deploys are not stopped by the sprint. Add a ${tag} block or an untagged one.`, plan.deployer)];
    }
    return [];
}

async function judgeProvider(plan, factsOf) {
    const detail = plan.backlog && factsOf(plan.backlog).detail?.value;
    const origin = plan.harvester && factsOf(plan.harvester).origin;
    if (!detail || !origin?.ok || !remoteAddressLine(origin.output)) return [];
    try {
        await assertPrMemberProviderMatchesRepo({
            callTool: async () => ({ content: [{ type: 'text', text: JSON.stringify(detail) }] }),
            command: async () => ({ ok: true, output: remoteAddressLine(origin.output) }),
            member: plan.backlog,
        });
        return [];
    } catch (err) {
        if (err.code !== VCS_PROVIDER_MISMATCH) throw err;
        return [finding('error', 'git_provider_mismatch',
            `The repository is on '${err.repoProvider}', but member '${plan.backlog}', which opens the pull request, is registered for '${err.memberProvider}'. Register it for '${err.repoProvider}'.`, plan.backlog)];
    }
}

/** The gate for `bd` commands did not open in time: no member is to blame. */
const heldBack = (facts) => facts.bdUsable && !facts.gateOpen;

/** What a member still owed at the deadline, in words. */
function unfinished(facts, { readGit, base }) {
    if (facts.skipped) return [];
    const owed = [];
    if (!facts.detail) owed.push('connection and credential');
    if (readGit && (!facts.origin || (base && facts.origin.ok && !facts.refs) || (headSha(facts.refs, base) && !facts.files))) owed.push('repository');
    if (!facts.tools) owed.push('tool versions');
    if (facts.gateOpen && !facts.beads) owed.push('beads database');
    return owed;
}

/**
 * @param {{
 *   openSession: () => Promise<{ memberDetail: Function, run: Function, close: Function }>,
 *   expectedBeads?: () => object|null,
 * }} deps
 *   openSession: fleet-members.mjs openFleetSession(); expectedBeads: this
 *   supervisor's own beads identity, which every member must share.
 */
export function createMemberCheck({ openSession, expectedBeads = () => null }) {
    /**
     * Run the probes. Resolves the findings within `budgetMs`; never rejects.
     * @param {{ members: string[], roleMap?: object|null, membersList: object|object[]|undefined, base: string|null,
     *   allowMissingMembers?: boolean, budgetMs: number, beadsGate?: Promise<unknown>, heldMembers?: Set<string> }} opts
     *   beadsGate: resolves when commands that open a beads database may run.
     *   heldMembers: members of a running sprint. Their beads database, like
     *     that of a member reserved on the fleet server, is left alone.
     */
    return async function checkMembers({ members, roleMap, membersList, base, allowMissingMembers = false, budgetMs, beadsGate = Promise.resolve(), heldMembers = new Set() }) {
        const unavailable = membersList === undefined ? 'no answer' : fleetMembersUnavailableReason(membersList);
        if (unavailable) {
            return [finding('warning', 'member_list_unavailable', `The fleet server did not give the member list (${plainText(unavailable)}), so no member was checked.`)];
        }
        const rows = Array.isArray(membersList) ? membersList : (membersList.members ?? []);
        const failed = (err) => finding('warning', 'check_failed', `The members were not checked: ${plainText(err && err.message ? err.message : err)}.`);
        let plan;
        try {
            plan = planMembers({ members, roleMap, rows, allowMissingMembers });
        } catch (err) {
            return [failed(err)];
        }
        const allFacts = new Map(plan.probed.map((m) => [m, {}]));
        const factsOf = (m) => allFacts.get(m) ?? {};
        const readsGit = (m) => plan.originMembers.has(m);
        const heldNames = new Set([...heldMembers].map(plan.canonical));
        const held = (m) => heldNames.has(m) || (plan.registered.get(m).reservedBy && !plan.registered.get(m).unreservable);
        const readsBeads = (m) => plan.beadsMembers.has(m) && !held(m);

        if (plan.probed.length === 0) return plan.findings;
        let timer;
        const deadline = new Promise((resolve) => { timer = setTimeout(resolve, budgetMs); });
        const timeoutS = Math.max(1, Math.ceil(budgetMs / 1000));
        let session = null;
        let over = false;
        let openError = null;
        const gather = async () => {
            try {
                session = await openSession();
            } catch (err) {
                openError = err;
                return;
            }
            if (over) { session.close(); return; }
            await Promise.all(plan.probed.map((m) => readMember({
                member: m, row: plan.registered.get(m), session, timeoutS, beadsGate,
                readGit: readsGit(m), base, readBeads: readsBeads(m), facts: allFacts.get(m),
            }).catch((err) => { allFacts.get(m).error = err; })));
        };

        try {
            const gathering = gather();
            await Promise.race([gathering, deadline]);
            over = true;
            clearTimeout(timer);
            // Not awaited: closing cancels the commands that still run.
            if (session) Promise.resolve(session.close()).catch(() => {});
            if (openError) return [...plan.findings, failed(openError)];
            // Late answers must not change the facts while they are judged.
            for (const [m, f] of allFacts) allFacts.set(m, { ...f });

            const expected = expectedBeads();
            const out = [...plan.findings];
            for (const m of plan.probed) {
                const facts = factsOf(m);
                const { detail } = facts;
                if (detail?.value && isOffline(detail.value)) {
                    out.push(judgeReachable(m, plan, facts));
                    allFacts.set(m, {}); // everything else follows from this
                    continue;
                }
                if (detail?.error) out.push(finding('warning', 'check_failed', `Member '${m}' could not be read: ${detail.error}.`, m));
                if (facts.error) out.push(finding('warning', 'check_failed', `The check of member '${m}' failed: ${plainText(facts.error.message ?? facts.error)}.`, m));
                const owed = unfinished(facts, { readGit: readsGit(m), base });
                if (owed.length > 0 && !facts.error) {
                    out.push(finding('warning', 'check_not_finished', `The check of member '${m}' was not finished within ${timeoutS} s; not known: ${owed.join(', ')}. That can happen on a slow connection.`, m));
                }
                const d = detail?.value;
                if (d && plan.llmMembers.has(m) && d.llmProvider && d.llmProvider !== 'none' && d.llm_cli?.auth === 'none') {
                    out.push(finding('warning', 'llm_credential_missing', `No LLM credential was found on member '${m}'. Sign in on that member or run provision_llm_auth. Even a credential that is present does not prove that the provider accepts it.`, m));
                }
                if (d?.session?.status === 'busy') out.push(finding('warning', 'member_busy', `Member '${m}' is busy with another prompt. Its first role waits or fails if that is still running.`, m));
                out.push(...judgeTools(m, plan, facts), ...judgeBeads(m, plan, facts, expected));
            }
            if (plan.probed.some((m) => heldBack(factsOf(m)))) {
                out.push(finding('warning', 'check_not_finished', 'The beads databases of the members were not checked: the check for unpushed beads took too long.'));
            }
            out.push(...judgeOrigins(plan, factsOf), ...judgeBase(plan, factsOf, base), ...await judgeProvider(plan, factsOf), ...judgeFiles(plan, factsOf, base));
            return out;
        } catch (err) {
            return [...plan.findings, failed(err)];
        }
    };
}
