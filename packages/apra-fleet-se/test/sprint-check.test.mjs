// The sprint set-up check: one answer with every problem (POST
// /api/sprints/check and the same findings on a launch). Fake fleet, ledger
// and spawner -- no processes, sockets, credentials or fleet server.
// Every test also asserts that only read-only member calls were made.

import { test, describe, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { Readable } from 'node:stream';

import { composeBeforeLaunch } from '../bin/serve.mjs';
import { createSprintController, registerSprintRoutes, defaultMemberOverlapGuard, ApiError } from '../src/supervisor/api.mjs';
import { createMemberCheck, LAUNCH_CHECK_BUDGET_MS, CHECK_ONLY_BUDGET_MS } from '../src/supervisor/sprint-check.mjs';
import { listFleetMembers, markFleetMembersUnavailable } from '../src/supervisor/fleet-members.mjs';
import { HISTORY_EVENTS } from '../src/supervisor/history.mjs';
import { createScopeGuard } from '../src/supervisor/scope-overlap.mjs';
import { fleetDoltVersionCommand } from '../fleet-sprint/dolt-settle.mjs';
import { getSeCommands } from '../fleet-sprint/se-os-commands.mjs';
import { BEADS_VERSION, DOLT_VERSION } from '../fleet-sprint/tool-version-pin.mjs';

const SHA = 'a'.repeat(40);
const ORIGIN = 'https://github.com/acme/toy.git';
const REMOTE = 'git+https://github.com/acme/toy.git';
const IDENTITY = { prefix: 'toy', syncRemote: REMOTE, repoRemote: ORIGIN };
const REQUEST = { issue: 'toy-1', branch: 'feat/a', base: 'main', members: ['alice', 'bob'] };

const ok = (output) => ({ ok: true, output, error: '' });
const fail = (error, extra = {}) => ({ ok: false, output: '', error, ...extra });

const READ_ONLY = [
    /^git remote get-url origin$/,
    /^git -c credential\.interactive=never -c core\.askPass= ls-remote origin \S+$/,
    /^git ls-tree --name-only [0-9a-f]{40} -- deploy\.md integ-test-playbook\.md$/,
    /^git show [0-9a-f]{40}:deploy\.md$/,
    /^bd --version$/,
    /^dolt version$/,
    /^bd where --json$/,
    /^bd config get sync\.remote --json$/,
];

// The fleet's own dolt sits on another path per OS and shell.
const FLEET_DOLT = [['linux', 'bash'], ['macos', 'zsh'], ['windows', 'powershell'], ['windows', 'gitbash']]
    .map(([o, shell]) => fleetDoltVersionCommand(getSeCommands({ os: o, shell })));

let world = null;
afterEach(() => {
    if (!world) return;
    for (const { member, cmd } of world.commands) {
        if (FLEET_DOLT.includes(cmd)) continue;
        assert.ok(READ_ONLY.some((re) => re.test(cmd)), `not a known read-only command on ${member}: ${cmd}`);
        assert.doesNotMatch(cmd, /[;|&`$<>]|\n/, `one plain call only: ${cmd}`);
    }
    if (world.checkOnly) assert.deepEqual(world.changes, [], 'a check changes nothing');
    world = null;
});

/** What one healthy member answers, by the start of the command. */
const HEALTHY = {
    'git remote': ok(`${ORIGIN}\n`),
    'git -c': ok(`${SHA}\trefs/heads/main\n`),
    'git ls-tree': ok('deploy.md\ninteg-test-playbook.md\n'),
    'git show': ok('## Deploy\n```\nnpm start\n```\n## Teardown\n```\nnpm stop\n```\nCheck: `npm run status`\n'),
    'bd --version': ok(`bd version ${BEADS_VERSION}`),
    'dolt version': ok(`dolt version ${DOLT_VERSION.replace(/^v/, '')}`),
    'bd where': ok(JSON.stringify({ path: '/w/.beads', prefix: 'toy', database_path: '/w/.beads/dolt' })),
    'bd config': ok(JSON.stringify({ key: 'sync.remote', value: REMOTE })),
};
/** Every answer with other text before it. */
const noisy = (text) => Object.fromEntries(Object.entries(HEALTHY).map(([k, a]) => [k, ok(text + a.output)]));
const detailOf = (over = {}) => ({
    type: 'local', os: 'linux', shell: 'bash', vcsProvider: 'github', llmProvider: 'claude',
    connectivity: { status: 'connected' }, llm_cli: { auth: 'oauth' }, session: { status: 'idle' }, ...over,
});

/**
 * @param {{ members?: object, rows?: object[]|object, beads?: object[], budgetMs?: number, live?: object[], history?: object, deps?: object, checkOnly?: boolean, openSession?: Function }} opts
 *   members: name -> { row, detail, answers } overrides.
 */
function setup({ members = {}, rows, beads = [{ id: 'toy-1', status: 'open' }], budgetMs, live = [], history, deps = {}, openSession, supervisorIdentity = IDENTITY } = {}) {
    const all = { alice: {}, bob: {}, ...members };
    const w = { commands: [], details: [], closed: 0, changes: [], spawned: [], checkOnly: true };
    world = w;
    const session = {
        memberDetail: async (m) => {
            w.details.push(m);
            const d = all[m].detail;
            if (typeof d === 'function') return d();
            return detailOf(d);
        },
        run: async (member, cmd) => {
            w.commands.push({ member, cmd });
            const fleetDolt = FLEET_DOLT.includes(cmd) && all[member].fleetDolt;
            if (fleetDolt) return typeof fleetDolt === 'function' ? fleetDolt() : fleetDolt;
            const key = Object.keys({ ...HEALTHY, ...all[member].answers }).find((k) => cmd.startsWith(k));
            const answer = (all[member].answers ?? {})[key] ?? (key ? HEALTHY[key] : fail('No such file or directory'));
            return typeof answer === 'function' ? answer(cmd) : answer;
        },
        close: async () => { w.closed += 1; },
    };
    const list = rows ?? { members: Object.entries(all).filter(([, v]) => v.row !== null).map(([name, v]) => ({ id: `id-${name}`, name, type: 'local', os: 'linux', ...v.row })) };
    const check = createMemberCheck({ openSession: openSession ?? (async () => session), expectedBeads: () => supervisorIdentity });
    const ledger = {
        list: () => live, get: (id) => live.find((r) => r.sprintId === id), getScopeFreshness: () => null,
        claim: async (id, r) => { w.changes.push('claim'); return r; },
    };
    const listAllBeads = async () => { w.changes.push('fresh beads read'); return beads; };
    const controller = createSprintController({
        ledger, history,
        spawner: { spawnSprint: async (o) => { w.changes.push('spawn'); w.spawned.push(o); return { pid: 1, port: 2 }; } },
        listMembers: async () => list,
        getBuildVersion: () => null,
        releaseMemberReservation: async () => { w.changes.push('release'); return { ok: true, released: true }; },
        generateSprintName: async () => { w.changes.push('name prompt'); return { name: 'a name' }; },
        beadsSnapshot: () => ({ rows: beads, asOf: Date.UTC(2026, 0, 2) }),
        beforeLaunch: composeBeforeLaunch({ memberOverlapGuard: defaultMemberOverlapGuard(ledger), scopeGuard: createScopeGuard({ ledger, listAllBeads }) }),
        checkMembers: (o) => check({ ...o, ...(budgetMs ? { budgetMs } : {}) }),
        ...deps,
    });
    w.controller = controller;
    w.check = (body = {}) => controller.checkSetup({ ...REQUEST, ...body });
    w.launch = (body = {}) => { w.checkOnly = false; return controller.launch({ ...REQUEST, ...body }); };
    return w;
}

const brief = (findings) => findings.map((f) => `${f.level} ${f.code}${f.member ? ` ${f.member}` : ''}`).sort();
const refused = async (promise) => {
    try { await promise; } catch (err) { assert.ok(err instanceof ApiError, err.stack); return err; }
    return assert.fail('the launch was not refused');
};

describe('set-up check: result', () => {
    test('a healthy set-up has no findings, and says what it does not prove', async () => {
        const w = setup();
        const r = await w.check();
        assert.deepEqual(r.findings, []);
        assert.equal(r.ok, true);
        assert.match(r.notes.join(' '), /no proof that the provider accepts it/);
        assert.equal(w.closed, 1);
    });

    test('a pinned backlog member without an LLM and without its own origin is healthy too', async () => {
        const w = setup({
            members: { ledgerbox: { row: { unreservable: true, llmProvider: 'none' }, detail: { llmProvider: 'none', llm_cli: { auth: 'none' } }, answers: { 'git remote': fail("error: No such remote 'origin'") } } },
            deps: { backlogMember: { get: () => ({ status: 'ready', member: { name: 'ledgerbox' } }) } },
        });
        assert.deepEqual((await w.check()).findings, []);
    });

    test('many different problems come back in one answer', async () => {
        const w = setup({
            members: {
                alice: { detail: { llm_cli: { auth: 'none' } }, answers: { 'git -c': ok('') } },
                bob: { answers: { 'git remote': ok('https://github.com/acme/other.git'), 'bd --version': fail("bash: bd: command not found") } },
            },
            deps: { checkBeadsPushed: async () => ({ pending: true }) },
        });
        const r = await w.check({ members: ['alice', 'bob', 'ghost'], branch: 'main', maxCycles: 'x' });
        const codes = new Set(r.findings.map((f) => f.code));
        for (const c of ['branch_same_as_base', 'request_invalid', 'beads_not_pushed', 'member_not_registered', 'llm_credential_missing', 'tool_missing', 'origin_differs', 'base_branch_missing']) {
            assert.ok(codes.has(c), `${c} missing in ${[...codes]}`);
        }
        assert.equal(r.ok, false);
        for (const f of r.findings) {
            assert.match(f.level, /^(error|warning)$/);
            assert.match(f.sentence, /^[\x20-\x7e]+$/);
        }
    });

    test('every bad request field is named, not only the first', async () => {
        const w = setup();
        const r = await w.controller.checkSetup({ members: ['alice'], base: 'main', maxCycles: 'x', nonsense: 1 });
        const text = r.findings.filter((f) => f.code === 'request_invalid').map((f) => f.sentence).join('\n');
        for (const word of ['issue', 'branch', 'maxCycles', 'nonsense']) assert.match(text, new RegExp(word));
    });

    test('a body that is no object is a finding', async () => {
        const w = setup();
        const r = await w.controller.checkSetup([]);
        assert.equal(r.ok, false);
    });
});

/** name, set-up, expected findings, request override */
const CASES = [
    ['listed member not registered', {}, ['error member_not_registered ghost'], { members: ['alice', 'bob', 'ghost'] }],
    ['... allowed to be missing', {}, ['warning member_not_registered ghost'], { members: ['alice', 'bob', 'ghost'], allowMissingMembers: true }],
    ['... allowed, but none is left', {}, ['error member_not_registered ghost'], { members: ['ghost'], allowMissingMembers: true }],
    ['role map member not registered', {}, ['error member_not_registered ghost'], { roleMap: { doer: ['ghost'] } }],
    ['... in a role that a sprint can do without', {}, ['warning member_not_registered ghost'], { roleMap: { 'ci-watcher': ['ghost'] } }],
    ['... allowed: another member takes the role', {}, ['warning role_without_member'], { roleMap: { doer: ['ghost'] }, allowMissingMembers: true }],
    ['... allowed, but it is the backlog role', {}, ['error role_without_member'], { roleMap: { backlog: ['ghost'] }, allowMissingMembers: true }],
    ['KB maintainer outside the list', { members: { carol: {} } }, ['error kb_maintainer_not_in_members carol'], { roleMap: { kb_maintainer: ['carol'] } }],
    ['member list unavailable', { rows: markFleetMembersUnavailable({ members: [] }, 'down') }, ['warning member_list_unavailable']],
    ['fleet server unreachable for the probes', { openSession: async () => { throw new Error('refused'); } }, ['warning check_failed']],
    ['local work folder missing', { members: { bob: { detail: { connectivity: { status: 'offline', error: 'work folder missing' } } } } }, ['error member_offline bob']],
    ['SSH member offline in both reads', { members: { bob: { row: { type: 'remote', llm_auth: 'offline' }, detail: { type: 'remote', connectivity: { status: 'offline', error: 'timeout' } } } } }, ['error member_offline bob']],
    ['SSH member offline in one read only', { members: { bob: { row: { type: 'remote', llm_auth: 'oauth' }, detail: { type: 'remote', connectivity: { status: 'offline' } } } } }, ['warning member_offline bob']],
    ['stopped cloud member', { members: { bob: { row: { type: 'remote', llm_auth: 'offline' }, detail: { type: 'remote', cloud: { state: 'stopped' }, connectivity: { status: 'offline' } } } } }, ['warning member_offline bob']],
    ['member_detail fails', { members: { bob: { detail: () => { throw new Error('boom'); } } } }, ['warning check_failed bob']],
    ['no LLM credential', { members: { bob: { detail: { llm_cli: { auth: 'none' } } } } }, ['warning llm_credential_missing bob']],
    ['busy member', { members: { bob: { detail: { session: { status: 'busy' } } } } }, ['warning member_busy bob']],
    ['no origin', { members: { bob: { answers: { 'git remote': fail("error: No such remote 'origin'") } } } }, ['error origin_unreadable bob']],
    ['origin command fails without an answer of git', { members: { bob: { answers: { 'git remote': fail('Exit code: 124') } } } }, ['warning check_failed bob']],
    ['origin not readable because the member did not answer', { members: { bob: { answers: { 'git remote': fail('timed out', { unreachable: true }) } } } }, ['warning check_failed bob']],
    ['different origins', { members: { bob: { answers: { 'git remote': ok('https://user:hunter2@github.com/acme/other.git') } } } }, ['error beads_other_project bob', 'error origin_differs']],
    ['text of a shell profile before every answer, on every member', { members: Object.fromEntries(['alice', 'bob'].map((m) => [m, { answers: noisy('PowerShell 7.4.1\n') }])) }, []],
    ['... in the same line as an answer of git', { members: { alice: { answers: { 'git -c': ok(`Welcome ${SHA}\trefs/heads/main\n`) } } } }, []],
    ['... on one of two members: the launch could not read its origin', { members: { bob: { answers: noisy('PowerShell 7.4.1\n') } } }, ['error origin_unreadable']],
    ['... and the clone is of another repository', { members: { bob: { answers: { 'git remote': ok('Welcome\nhttps://github.com/acme/other.git\n') } } } }, ['error beads_other_project bob', 'error origin_differs']],
    ['base branch not on origin', { members: { alice: { answers: { 'git -c': ok('') } }, bob: { answers: { 'git -c': ok(`${SHA}\trefs/heads/x/main\n`) } } } }, ['error base_branch_missing']],
    ['... with one member', { members: { alice: { answers: { 'git -c': ok('') } } } }, ['error base_branch_missing'], { members: ['alice'] }],
    ['base is a tag', { members: { alice: { answers: { 'git -c': ok(`${SHA}\trefs/tags/main`) } } } }, ['warning base_not_a_branch'], { members: ['alice'] }],
    ['origin cannot be asked', { members: { bob: { answers: { 'git -c': fail('fatal: could not read Username') } } } }, ['warning base_branch_unverified']],
    ['files not on the base branch', { members: { alice: { answers: { 'git ls-tree': ok('') } } } }, ['warning deploy_file_missing', 'warning playbook_missing'], { members: ['alice'] }],
    ['deploy.md without a Teardown: a warning, never a refusal', { members: { alice: { answers: { 'git show': ok('## Deploy\n```\nnpm start\n```\n## Smoke test\n') } } } }, ['warning teardown_missing'], { members: ['alice'] }],
    ['deploy.md with a prose-only Teardown', { members: { alice: { answers: { 'git show': ok('## Teardown\nStop the server.\n') } } } }, ['warning teardown_not_runnable'], { members: ['alice'] }],
    ['deploy.md whose Teardown has no block for the shell of the deployer', { members: { alice: { row: { os: 'windows' }, detail: { os: 'windows', shell: 'powershell' }, answers: { 'git show': ok('## Teardown\n```sh\nsh stop.sh\n```\nCheck: `sh status.sh`\n') } } } }, ['warning teardown_not_runnable alice'], { members: ['alice'] }],
    ['deploy.md not readable: the Teardown is reported as not checked', { members: { alice: { answers: { 'git show': fail('fatal: bad object') } } } }, ['warning teardown_unchecked'], { members: ['alice'] }],
    ['deploy.md with a bold Check label: runnable, no finding', { members: { alice: { answers: { 'git show': ok('## Teardown\n```sh title=stop\nsh stop.sh\n```\n**Check:** `sh status.sh` prints `stopped`\n') } } } }, [], { members: ['alice'] }],
    ['deploy.md with an unclosed fence in its Teardown: not runnable', { members: { alice: { answers: { 'git show': ok('## Teardown\n```sh\nsh stop.sh\nCheck: `sh status.sh`\n') } } } }, ['warning teardown_not_runnable'], { members: ['alice'] }],
    ['newest base commit in no clone', { members: { alice: { answers: { 'git ls-tree': fail('fatal: not a tree object') } } } }, ['warning base_files_unverified'], { members: ['alice'] }],
    ['bd missing', { members: { bob: { answers: { 'bd --version': fail('bash: bd: command not found') } } } }, ['error tool_missing bob']],
    ['wrong bd', { members: { bob: { answers: { 'bd --version': ok('bd version 0.1.0') } } } }, ['error tool_version bob']],
    ['wrong dolt', { members: { bob: { answers: { 'dolt version': ok('dolt version 0.1.0') } } } }, ['error tool_version bob']],
    ['wrong dolt of the fleet itself', { members: { bob: { fleetDolt: ok('dolt version 0.1.0') } } }, ['error tool_version bob']],
    ['wrong dolt on PATH, and the fleet dolt did not answer', { members: { bob: { fleetDolt: fail('channel closed', { unreachable: true }), answers: { 'dolt version': ok('dolt version 0.1.0') } } } }, ['warning check_failed bob']],
    ['wrong dolt on PATH, and the fleet dolt failed in an unclear way', { members: { bob: { fleetDolt: fail('Exit code: 1'), answers: { 'dolt version': ok('dolt version 0.1.0') } } } }, ['warning check_failed bob']],
    ['wrong dolt on PATH, right dolt of the fleet', { members: { bob: { fleetDolt: HEALTHY['dolt version'], answers: { 'dolt version': ok('dolt version 0.1.0') } } } }, []],
    ['missing deployer, allowed: does not move', {}, ['error role_without_member'], { roleMap: { deployer: ['ghost'] }, allowMissingMembers: true }],
    ['missing integ-test-runner, allowed: does not move', {}, ['error role_without_member'], { roleMap: { 'integ-test-runner': ['ghost'] }, allowMissingMembers: true }],
    ['missing regression-test-runner, allowed: does not move', {}, ['error role_without_member'], { roleMap: { 'regression-test-runner': ['ghost'] }, allowMissingMembers: true }],
    ['bd version not readable', { members: { bob: { answers: { 'bd --version': fail('timed out', { unreachable: true }) } } } }, ['warning check_failed bob']],
    ['beads of another project', { members: { bob: { answers: { 'bd where': ok(JSON.stringify({ path: '/w/.beads', prefix: 'other', database_path: '/w/.beads/dolt' })) } } } }, ['error beads_other_project bob']],
    ['no beads database yet', { members: { bob: { answers: { 'bd where': fail('no beads database found') } } } }, ['warning beads_setup_needed bob']],
    ['git provider of the PR member', { members: { alice: { detail: { vcsProvider: 'bitbucket' } } } }, ['error git_provider_mismatch alice']],
    ['unpushed beads', { deps: { checkBeadsPushed: async () => ({ pending: true }) } }, ['error beads_not_pushed']],
    ['unpushed beads unknown', { deps: { checkBeadsPushed: async () => { throw new Error('x'); } } }, ['warning beads_push_unverified']],
    ['large beads database', { deps: { beadsSize: { getWarning: () => 'the beads database is large' } } }, ['warning beads_size']],
    ['backlog member not ready', { deps: { backlogMember: { get: () => ({ status: 'degraded', reason: 'x' }) } } }, ['error backlog_member_not_ready']],
    ['backlog role on another member', { members: { ledgerbox: { row: { unreservable: true } } }, deps: { backlogMember: { get: () => ({ status: 'ready', member: { name: 'ledgerbox' } }) } } }, ['error backlog_member_mismatch'], { roleMap: { backlog: ['bob'] } }],
    ['bad role map', {}, ['error role_map_invalid'], { roleMap: '@map.json' }],
    ['branch equals base', {}, ['error branch_same_as_base'], { branch: 'main' }],
    ['member in a running sprint', { live: [{ sprintId: 's9', members: ['bob'], issueRoots: ['toy-9'] }], beads: [{ id: 'toy-1', status: 'open' }, { id: 'toy-9', status: 'open' }] }, ['error member_in_use']],
    ['item in a running sprint', { live: [{ sprintId: 's9', members: ['zed'], issueRoots: ['toy-1'] }] }, ['error item_in_use']],
    ['item unknown in the older copy', { beads: [{ id: 'toy-2', status: 'open' }] }, ['warning item_not_found']],
    ['tracker not read yet', { deps: { beadsSnapshot: () => ({ rows: null, asOf: null }) } }, ['warning items_unverified']],
    ['all items closed in the older copy', { beads: [{ id: 'toy-1', status: 'closed' }] }, ['warning items_all_closed']],
    ['one item closed', { beads: [{ id: 'toy-1', status: 'closed' }, { id: 'toy-2', status: 'open' }] }, ['warning item_closed'], { issue: 'toy-1,toy-2' }],
];

describe('set-up check: each finding', () => {
    for (const [name, opts, expected, body] of CASES) {
        test(name, async () => {
            const r = await setup(opts).check(body);
            assert.deepEqual(brief(r.findings), [...expected].sort(), JSON.stringify(r.findings, null, 1));
            assert.equal(r.ok, !expected.some((e) => e.startsWith('error')));
            assert.doesNotMatch(JSON.stringify(r), /hunter2/, 'no credential of a URL');
        });
    }

    test('a finding about several members lists them; its level, member and sentence are as before', async () => {
        const cannotAsk = await setup({ members: { bob: { answers: { 'git -c': fail('fatal: could not read Username') } } } }).check();
        assert.deepEqual(cannotAsk.findings, [{
            code: 'base_branch_unverified', members: ['bob'], level: 'warning',
            sentence: "Not every member could ask origin for the base branch 'main': bob: fatal: could not read Username. Check the network and the git access of these members.",
        }]);
        assert.equal(cannotAsk.ok, true);
        const absent = await setup({ members: { alice: { answers: { 'git -c': ok('') } }, bob: { answers: { 'git -c': ok('') } } } }).check();
        assert.deepEqual(absent.findings.map((f) => [f.code, f.members]), [['base_branch_missing', ['alice', 'bob']]]);
        const differs = await setup({ members: { bob: { answers: { 'git remote': ok('https://github.com/acme/other.git') } } } }).check();
        assert.deepEqual(differs.findings.find((f) => f.code === 'origin_differs').members, ['alice', 'bob']);
        // A clone of another repository must not get the address of this one: its next push would bring foreign commits here.
        assert.match(differs.findings.find((f) => f.code === 'origin_differs').sentence, /clone of another repository, do not change its address: use another member, or make a new clone/);
    });

    for (const allowMissingMembers of [false, true]) {
        for (const ref of ['Bob', 'BOB', 'id-bob']) {
            for (const role of ['reviewer', 'backlog', 'deployer']) {
                test(`role map ${role}: ${ref} is the member bob (allowMissingMembers ${allowMissingMembers})`, async () => {
                    const body = { members: ['alice'], roleMap: { [role]: [ref] }, allowMissingMembers };
                    const c = setup();
                    assert.deepEqual((await c.check(body)).findings, []);
                    assert.deepEqual([...c.details].sort(), ['alice', 'bob'], 'each member is read once, by its registered name');
                    const l = setup();
                    assert.deepEqual((await l.launch(body)).findings, []);
                    assert.deepEqual(l.spawned[0].roleMap[role], [ref], 'the sprint gets the entry as written');
                });
            }
        }
    }

    test('a finding about a member named by id uses its name, and holds for that role', async () => {
        const w = setup({ members: { bob: { answers: { 'bd --version': fail('bash: bd: command not found') } } } });
        assert.deepEqual(brief((await w.check({ members: ['alice'], roleMap: { backlog: ['id-bob'] } })).findings), ['error tool_missing bob']);
    });

    test('a member a running sprint holds under another spelling: its beads database is not opened', async () => {
        const w = setup({ live: [{ sprintId: 's9', members: ['BOB'], issueRoots: ['toy-9'] }] });
        await w.check();
        assert.deepEqual(w.commands.filter((c) => c.member === 'bob' && /^bd (where|config)/.test(c.cmd)), []);
    });

    test('the member list needs exact names, as the sprint process does; the sentence gives the right one', async () => {
        const [f] = (await setup().check({ members: ['alice', 'BOB'] })).findings;
        assert.deepEqual([f.code, f.level], ['member_not_registered', 'error']);
        assert.match(f.sentence, /exact name: 'bob'/);
    });

    test('relaunch gate, and its override', async () => {
        const history = { latestForIssueRoot: () => ({ sprintId: 's1', event: HISTORY_EVENTS.LAUNCH_FAILED, reason: 'x' }), latestFor: () => undefined, forSprint: () => [] };
        assert.deepEqual(brief((await setup({ history }).check()).findings), ['error relaunch_gate']);
        assert.deepEqual((await setup({ history }).check({ overrideRelaunchGate: true })).findings, []);
    });

    test('a reservation of an ended sprint: the check names it, the launch releases it', async () => {
        const opts = {
            members: { bob: { row: { reservedBy: 'old-sprint' } } },
            history: { latestFor: () => ({ event: HISTORY_EVENTS.FINISHED }), forSprint: () => [{ event: HISTORY_EVENTS.FINISHED }], latestForIssueRoot: () => undefined },
        };
        assert.deepEqual(brief((await setup(opts).check()).findings), ['warning stale_reservation bob']);
        const w = setup(opts);
        const r = await w.launch();
        assert.deepEqual(brief(r.findings), ['warning stale_reservation bob']);
        assert.ok(w.changes.includes('release'));
    });

    test('a fleet server stopped by the user, with a pinned backlog member', async () => {
        const rows = await listFleetMembers({
            resolveConnection: async () => { throw Object.assign(new Error("stopped by the user"), { code: 'SERVER_STOPPED_BY_USER' }); },
            logger: { error() {} },
        });
        const r = await setup({ rows, deps: { backlogMember: { get: () => ({ status: 'ready', member: { name: 'ledgerbox' } }) } } }).check();
        assert.deepEqual(brief(r.findings), ['error backlog_member_unverified', 'error fleet_server_stopped', 'warning member_list_unavailable']);
    });

    test('a tier nobody serves, when no other tier is allowed', async () => {
        const one = { row: { modelTiers: { cheap: 'x' } } };
        const r = await setup({ members: { alice: one, bob: one } }).check({ tierOverrides: { tierFallback: 'fail' } });
        assert.deepEqual(brief(r.findings), ['error tier_not_served']);
    });

    test('the fleet dolt is looked for in the shell of the member', async () => {
        const w = setup({ members: { bob: { row: { os: 'windows' }, detail: { os: 'windows', shell: 'powershell' } } } });
        await w.check();
        assert.ok(w.commands.some((c) => c.member === 'bob' && c.cmd === FLEET_DOLT[2]));
        assert.ok(w.commands.some((c) => c.member === 'alice' && c.cmd === FLEET_DOLT[0]));
    });

    test('an offline member gets no command, so a stopped machine is not started', async () => {
        const w = setup({ members: { bob: { row: { type: 'remote', llm_auth: 'offline' }, detail: { type: 'remote', cloud: {}, connectivity: { status: 'offline' } } } } });
        await w.check();
        assert.deepEqual(w.commands.filter((c) => c.member === 'bob'), []);
    });

    test("a running sprint's member: its beads database is not opened", async () => {
        const w = setup({ live: [{ sprintId: 's9', members: ['bob'], issueRoots: ['toy-9'] }] });
        await w.check();
        assert.deepEqual(w.commands.filter((c) => c.member === 'bob' && /^bd (where|config)/.test(c.cmd)), []);
    });

    test('beads databases are opened only after the unpushed-beads read', async () => {
        let pushedRead = false;
        const early = [];
        const slow = (value) => () => { if (!pushedRead) early.push(1); return value; };
        const w = setup({
            members: { alice: { answers: { 'bd where': slow(HEALTHY['bd where']) } } },
            deps: { checkBeadsPushed: async () => { await new Promise((r) => setTimeout(r, 60)); pushedRead = true; return { pending: false }; } },
        });
        await w.check();
        assert.deepEqual(early, []);
        assert.ok(w.commands.some((c) => c.cmd === 'bd where --json'));
    });
});

describe('set-up check: time', () => {
    const never = () => new Promise(() => {});

    test('the budgets', () => {
        assert.equal(LAUNCH_CHECK_BUDGET_MS, 8000);
        assert.equal(CHECK_ONLY_BUDGET_MS, 30000);
    });

    test('a member that never answers costs the budget once, and is a warning; the others are still reported', async () => {
        const hang = Object.fromEntries(Object.keys(HEALTHY).map((k) => [k, never]));
        const w = setup({
            budgetMs: 300,
            members: { alice: { detail: { session: { status: 'busy' } } }, bob: { detail: never, answers: hang }, carol: { detail: never, answers: hang } },
        });
        const t0 = Date.now();
        const r = await w.check({ members: ['alice', 'bob', 'carol'] });
        const ms = Date.now() - t0;
        assert.ok(ms >= 280 && ms < 1500, `${ms} ms`);
        assert.deepEqual(brief(r.findings), ['warning check_not_finished bob', 'warning check_not_finished carol', 'warning member_busy alice']);
        assert.equal(r.ok, true);
        assert.equal(w.closed, 1, 'closing cancels what still runs');
    });

    test('a slow member_detail holds back nothing that does not need it', async () => {
        const detail = () => new Promise((r) => { setTimeout(() => r(detailOf()), 5000).unref(); });
        const slow = Object.fromEntries(Object.entries(HEALTHY).map(([k, v]) => [k, async () => { await new Promise((r) => setTimeout(r, 40)); return v; }]));
        const w = setup({ budgetMs: 700, members: { alice: { detail, answers: slow }, bob: { row: { type: 'remote', llm_auth: 'oauth' }, detail, answers: { ...slow, 'bd where': ok(JSON.stringify({ path: '/w/.beads', prefix: 'other', database_path: '/w/.beads/dolt' })) } } } });
        const r = await w.check();
        assert.deepEqual(brief(r.findings), ['error beads_other_project bob', 'warning check_not_finished alice', 'warning check_not_finished bob']);
        assert.match(r.findings.find((f) => f.code === 'check_not_finished').sentence, /not known: connection and credential\./);
    });

    test('on Windows only the dolt version waits for member_detail', async () => {
        const w = setup({ budgetMs: 400, members: { bob: { row: { os: 'windows' }, detail: never } } });
        const r = await w.check();
        assert.deepEqual(brief(r.findings), ['warning check_not_finished bob']);
        assert.match(r.findings[0].sentence, /not known: connection and credential, tool versions\./);
        assert.ok(w.commands.some((c) => c.member === 'bob' && c.cmd === 'bd where --json'));
    });

    test('a bd of another version opens no database', async () => {
        const w = setup({ members: { bob: { answers: { 'bd --version': ok('bd version 0.1.0') } } } });
        await w.check();
        assert.deepEqual(w.commands.filter((c) => c.member === 'bob' && /^bd (where|config)/.test(c.cmd)), []);
    });

    test('a connection that never opens is bounded too', async () => {
        const w = setup({ budgetMs: 200, openSession: never });
        const r = await w.check();
        assert.deepEqual(brief(r.findings), ['warning check_not_finished alice', 'warning check_not_finished bob']);
    });

    test('members are read side by side', async () => {
        const busy = new Map();
        let most = 0;
        const slowFor = (m) => Object.fromEntries(Object.entries(HEALTHY).map(([k, v]) => [k, async () => {
            busy.set(m, (busy.get(m) ?? 0) + 1);
            most = Math.max(most, [...busy.values()].filter((n) => n > 0).length);
            await new Promise((r) => setTimeout(r, 50));
            busy.set(m, busy.get(m) - 1);
            return v;
        }]));
        const many = Object.fromEntries(['alice', 'bob', 'm3', 'm4', 'm5', 'm6', 'm7', 'm8'].map((m) => [m, { answers: slowFor(m) }]));
        const r = await setup({ members: many }).check({ members: Object.keys(many) });
        assert.deepEqual(r.findings, []);
        // Counted, not timed: a busy machine can take any time.
        assert.equal(most, 8, 'all 8 members are read at the same time');
    });
});

describe('launch: the same check', () => {
    test('a healthy launch spawns, with empty findings and no new warnings', async () => {
        const w = setup();
        const r = await w.launch();
        assert.deepEqual(r.findings, []);
        assert.deepEqual(r.warnings, []);
        assert.equal(w.spawned.length, 1);
    });

    test('warnings do not stop a launch; they are in the answer', async () => {
        const w = setup({
            members: {
                alice: { detail: { llm_cli: { auth: 'none' }, session: { status: 'busy' } }, answers: { 'git -c': fail('no network'), 'bd where': fail('no beads database found') } },
                bob: { detail: () => { throw new Error('boom'); } },
            },
        });
        const r = await w.launch({ members: ['alice', 'bob', 'ghost'], allowMissingMembers: true });
        assert.equal(w.spawned.length, 1);
        assert.ok(r.findings.length >= 5);
        assert.ok(r.findings.every((f) => f.level === 'warning'));
        assert.equal(r.warnings.length, r.findings.length);
    });

    test('a repository without deploy.md and playbook: listed, but no warning at each launch', async () => {
        const none = { answers: { 'git ls-tree': ok('') } };
        const r = await setup({ members: { alice: none, bob: none } }).launch();
        assert.deepEqual(brief(r.findings), ['warning deploy_file_missing', 'warning playbook_missing']);
        assert.deepEqual(r.warnings, []);
    });

    test('the probes failing altogether does not stop a launch', async () => {
        const w = setup({ openSession: async () => { throw new Error('refused'); } });
        await w.launch();
        assert.equal(w.spawned.length, 1);
    });

    test('a problem that would stop the sprint later refuses before anything is started', async () => {
        const w = setup({ members: { bob: { answers: { 'bd --version': fail('bash: bd: command not found') } } } });
        const err = await refused(w.launch({ members: ['alice', 'bob', 'ghost'] }));
        assert.equal(err.status, 409);
        assert.match(err.message, /set-up check found 2 problem/);
        assert.deepEqual(brief(err.findings), ['error member_not_registered ghost', 'error tool_missing bob']);
        assert.equal(w.spawned.length, 0);
        assert.ok(!w.changes.includes('claim'));
    });

    test('all items closed, on freshly read data, refuses', async () => {
        const w = setup({ beads: [{ id: 'toy-1', status: 'closed' }] });
        const err = await refused(w.launch());
        assert.equal(err.status, 409);
        assert.deepEqual(brief(err.findings), ['error items_all_closed']);
    });

    test('an older refusal keeps its status, text and field, and wins over new ones; the rest is listed', async () => {
        const pushed = { checkBeadsPushed: async () => ({ pending: true }) };
        const first = setup({ deps: pushed });
        const alone = await refused(first.launch());
        assert.deepEqual(first.changes.filter((c) => c !== 'name prompt'), [], 'nothing changes after a refusal');
        const w = setup({ deps: pushed, live: [{ sprintId: 's9', members: ['bob'], issueRoots: ['toy-1'] }], members: { alice: { answers: { 'git -c': ok('') } }, bob: { answers: { 'git -c': ok('') } } } });
        const err = await refused(w.launch());
        assert.deepEqual([err.status, err.message, err.field], [alone.status, alone.message, 'beads']);
        assert.deepEqual(brief(err.findings), ['error base_branch_missing', 'error beads_not_pushed', 'error item_in_use', 'error member_in_use']);
        assert.deepEqual(w.changes.filter((c) => c !== 'name prompt'), [], 'nothing changes after a refusal');
    });

    test('member overlap stays the first of the two overlap refusals', async () => {
        const err = await refused(setup({ live: [{ sprintId: 's9', members: ['bob'], issueRoots: ['toy-1'] }] }).launch());
        assert.equal(err.status, 409);
        assert.equal(err.field, 'members');
        assert.deepEqual(brief(err.findings), ['error item_in_use', 'error member_in_use']);
    });

    test('a failure while the rest is collected does not replace the refusal', async () => {
        const boom = () => { throw new Error('boom'); };
        const w = setup({ deps: { checkBeadsPushed: async () => ({ pending: true }), beadsSnapshot: boom } });
        const err = await refused(w.launch());
        assert.deepEqual([err.status, err.field], [409, 'beads']);
        assert.deepEqual(brief(err.findings), ['error beads_not_pushed', 'warning check_failed']);
        assert.deepEqual(brief((await setup({ deps: { beadsSnapshot: boom } }).check()).findings), ['warning check_failed']);
    });

    test('a slow sprint name does not use up the time of the member probes', async () => {
        const w = setup({
            budgetMs: 300,
            deps: {
                checkBeadsPushed: async () => ({ pending: false }),
                generateSprintName: async () => { await new Promise((r) => setTimeout(r, 600)); return { name: 'slow name' }; },
            },
        });
        const r = await w.launch();
        assert.deepEqual(r.findings, []);
        assert.equal(r.name, 'slow name');
        assert.ok(w.commands.some((c) => c.cmd === 'bd where --json'));
    });

    test('a wait before the checks (a running backlog export) is outside the budget: the beads identity checks still run', async () => {
        let exportDone = false;
        let readAfterExport = null;
        const w = setup({
            budgetMs: 300,
            deps: {
                beforeMemberChecks: async () => { await new Promise((r) => setTimeout(r, 500)); exportDone = true; },
                checkBeadsPushed: async () => { readAfterExport = exportDone; return { pending: false }; },
            },
        });
        const r = await w.launch();
        assert.equal(readAfterExport, true);
        assert.deepEqual(brief(r.findings), []);
        assert.ok(w.commands.some((c) => c.cmd === 'bd where --json'));
    });

    test('a slow unpushed-beads read is one warning that blames no member', async () => {
        const w = setup({ budgetMs: 200, deps: { checkBeadsPushed: async () => { await new Promise((r) => setTimeout(r, 500)); return { pending: false }; } } });
        const r = await w.launch();
        assert.deepEqual(brief(r.findings), ['warning check_not_finished']);
    });

    test('a wrong request is refused at once with the first text, all problems listed, no member read', async () => {
        const w = setup();
        const err = await refused(w.launch({ branch: undefined, maxCycles: 'x' }));
        assert.equal(err.status, 400);
        assert.equal(err.field, 'branch');
        assert.equal(err.findings.length, 2);
        assert.equal(w.details.length, 0);
    });

    test('a slow member delays a launch by the budget at most, and not between guard and claim', async () => {
        const never = () => new Promise(() => {});
        const w = setup({ budgetMs: 250, members: { bob: { detail: never } } });
        const t0 = Date.now();
        await w.launch();
        const ms = Date.now() - t0;
        assert.ok(ms < 1500, `${ms} ms`);
        assert.equal(w.closed, 1);
        assert.deepEqual(w.changes, ['name prompt', 'fresh beads read', 'spawn', 'claim']);
    });

    test('over HTTP: the route answers 200 with findings, a refusal carries them next to error and field', async () => {
        const w = setup({ live: [{ sprintId: 's9', members: ['bob'], issueRoots: ['toy-9'] }] });
        const routes = new Map();
        registerSprintRoutes({ route: (m, p, h) => routes.set(`${m} ${p}`, h) }, w.controller);
        const call = async (path) => {
            const req = Object.assign(Readable.from([Buffer.from(JSON.stringify(REQUEST))]), { headers: { 'content-type': 'application/json' }, method: 'POST', url: path });
            const out = {};
            const res = { setHeader() {}, writeHead(s) { out.status = s; return this; }, end(b) { out.body = JSON.parse(b); } };
            await routes.get(`POST ${path}`)(req, res);
            return out;
        };
        const check = await call('/api/sprints/check');
        assert.equal(check.status, 200);
        assert.deepEqual(Object.keys(check.body).sort(), ['findings', 'notes', 'ok']);
        const launch = await call('/api/sprints');
        assert.equal(launch.status, 409);
        assert.equal(launch.body.field, 'members');
        assert.equal(typeof launch.body.error, 'string');
        assert.deepEqual(brief(launch.body.findings), ['error member_in_use']);
        w.checkOnly = false;
    });
});
