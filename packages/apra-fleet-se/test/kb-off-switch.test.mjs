import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import fsp from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { validateArgs } from '../fleet-sprint/sprint-args.mjs';
import { buildRunnerArgs } from '../bin/cli.mjs';
import { buildSprintArgv, createSpawner } from '../src/supervisor/spawner.mjs';
import { createSprintController, ApiError } from '../src/supervisor/api.mjs';
import { createLedger, LEDGER_FILENAME } from '../src/supervisor/ledger.mjs';
import { createHistory, HISTORY_FILENAME } from '../src/supervisor/history.mjs';
import { stripKbFields, withoutKbSchemaFields, createKbOffInjection, withKbOffNotice, KB_OFF_DISPATCH_NOTICE, KB_OFF_LOG_LINE, kbOffDispatchWarning, kbOffAudit } from '../fleet-sprint/kb-off.mjs';
import { buildKbUsageReport, createKbUsageTracker } from '../fleet-sprint/kb-usage.mjs';
import { buildKbUsageSection } from '../fleet-sprint/pr-body.mjs';
import { runDevelopLoopScenario, withScenarioMarkers, mockCmdResult, withStagedBodies } from './helpers/mock-sprint-harness.mjs';
import { scaledTimeout } from './helpers/scaled-timeout.mjs';
import { createFakeFleet, buildCallTool, buildOnCommand, REPO_URL, CITED } from './helpers/kb-final-review-mock-fleet.mjs';

// The KB launch switch (sprint arg `kb`, 'on' default): validation in the
// sprint args, CLI, spawner and supervisor, then a mock sprint with it off
// (zero kb_* calls in the recorded call log, no KNOWLEDGE BANK block or KB step
// text in any dispatched prompt, every dispatch sent with execute_prompt
// kb_off: true and opening with the KB-off notice, the launch log line) paired with the same sprint with it on.

describe('kb switch: sprint arg validation', () => {
    const base = { target_issue: 'x-1', members: ['m1'], branch: 'sprint/a', base_branch: 'main' };
    test('defaults to on when absent; accepts on/off', () => {
        assert.equal(validateArgs(base).kb, 'on');
        assert.equal(validateArgs({ ...base, kb: 'off' }).kb, 'off');
        assert.equal(validateArgs({ ...base, kb: 'on' }).kb, 'on');
    });
    test('rejects any other value with an [Arg Contract] error', () => {
        for (const bad of ['false', 'OFF', '', null, false]) {
            assert.throws(() => validateArgs({ ...base, kb: bad }), /\[Arg Contract\] Invalid kb /);
        }
    });
});

describe('kb switch: cli.mjs and the spawner argv', () => {
    test('cli.mjs forwards --kb as the runner arg only when given', () => {
        const base = { targetIssues: ['PROJ-1'], members: ['m1'], branch: 'feat/x', baseBranch: 'main', goal: 'P1/P2', maxCycles: 1 };
        assert.equal(buildRunnerArgs({ ...base, kb: 'off' }).kb, 'off');
        assert.equal('kb' in buildRunnerArgs({ ...base }), false);
    });
    test('buildSprintArgv emits --kb <value> only when set', () => {
        const base = { issue: 'PROJ-1', members: 'm1', branch: 'feat/x', base: 'main', viewerPort: 9100 };
        const argv = buildSprintArgv({ ...base, kb: 'off' });
        assert.equal(argv[argv.indexOf('--kb') + 1], 'off');
        assert.equal(buildSprintArgv({ ...base }).includes('--kb'), false);
    });
});

describe('kb switch: supervisor POST /api/sprints kb', () => {
    async function makeController(captured) {
        const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'kboff-api-'));
        const ledger = createLedger({ filePath: path.join(dir, LEDGER_FILENAME), now: () => '2026-10-01T00:00:00.000Z' });
        await ledger.start();
        const history = createHistory({ filePath: path.join(dir, HISTORY_FILENAME), now: () => '2026-10-01T00:00:00.000Z' });
        await history.start();
        let nextPid = 7200;
        const spawner = createSpawner({
            basePort: 9500,
            isPortAvailable: async () => true,
            dataDir: 'unused-data-dir',
            fs: { mkdirSync() {}, openSync() { return 3; }, closeSync() {} },
            spawn: (command, args) => {
                const pid = nextPid++;
                captured.push({ command, args, pid });
                return { pid, once() { return this; }, unref() {} };
            },
        });
        const controller = createSprintController({ ledger, history, spawner, listMembers: () => ({ members: [] }), getBacklog: () => ({ tasks: [] }) });
        return { controller, dir };
    }
    const LAUNCH = { issue: 'PROJ-1', members: ['alice'], branch: 'feat/x', base: 'main' };

    test('"off" reaches the child argv as --kb off; omitted leaves the flag out', async () => {
        const captured = [];
        const { controller, dir } = await makeController(captured);
        try {
            await controller.launch({ ...LAUNCH, kb: 'off' });
            assert.equal(captured[0].args[captured[0].args.indexOf('--kb') + 1], 'off');
        } finally { await fsp.rm(dir, { recursive: true, force: true }); }
        const captured2 = [];
        const second = await makeController(captured2);
        try {
            await second.controller.launch({ ...LAUNCH });
            assert.equal(captured2[0].args.includes('--kb'), false);
        } finally { await fsp.rm(second.dir, { recursive: true, force: true }); }
    });

    for (const bad of ['false', false, null, 'OFF', '']) {
        test(`rejects ${JSON.stringify(bad)} with a 400 naming kb, and spawns nothing`, async () => {
            const captured = [];
            const { controller, dir } = await makeController(captured);
            try {
                await assert.rejects(
                    () => controller.launch({ ...LAUNCH, kb: bad }),
                    (err) => err instanceof ApiError && err.status === 400 && err.field === 'kb',
                );
                assert.equal(captured.length, 0);
            } finally { await fsp.rm(dir, { recursive: true, force: true }); }
        });
    }
});

describe('kb-off helpers', () => {
    test('stripKbFields removes top-level kb_* properties and required entries only', () => {
        const s = stripKbFields({ type: 'object', required: ['a', 'kb_x'], properties: { a: {}, kb_x: {}, kb_y: {}, toolUse: {} } });
        assert.deepEqual(Object.keys(s.properties), ['a', 'toolUse']);
        assert.deepEqual(s.required, ['a']);
    });
    test('withoutKbSchemaFields is the identity when the KB is on', () => {
        const m = { doerReport: { properties: { kb_used: {} } } };
        assert.equal(withoutKbSchemaFields(false, m), m);
        assert.deepEqual(Object.keys(withoutKbSchemaFields(true, m).doerReport.properties), []);
    });
    test('the stub injection adds no block', async () => {
        const inj = createKbOffInjection();
        assert.equal(inj.shouldInject('m'), false);
        assert.deepEqual(await inj.blockFor({ role: 'doer', member: 'm' }), []);
        assert.ok(/^[\x20-\x7e]+$/.test(KB_OFF_LOG_LINE));
    });
    test('withKbOffNotice opens a KB-off prompt with the notice and leaves a KB-on prompt alone', () => {
        assert.equal(withKbOffNotice(false, 'P'), 'P');
        assert.equal(withKbOffNotice(true, 'P'), `${KB_OFF_DISPATCH_NOTICE}\n\nP`);
        assert.ok(/^[\x20-\x7e]+$/.test(KB_OFF_DISPATCH_NOTICE));
        assert.doesNotMatch(KB_OFF_DISPATCH_NOTICE, /kb_[a-z]|KNOWLEDGE BANK/);
    });
    test('the KB-off dispatch check: 0 is clean, >0 contaminated, unknown unverified; the PR body states both', () => {
        const recs = [
            { index: 1, member: 'a', role: 'planner', kb: 0 },
            { index: 2, member: 'b', role: 'doer', kb: 3 },
            { index: 3, member: 'c', role: 'reviewer', kb: 'unknown', reason: 'before-snapshot read failed' },
        ];
        assert.equal(kbOffDispatchWarning(recs[0]), null);
        assert.match(kbOffDispatchWarning(recs[1]), /^\[kb\] WARN: KB-off sprint: dispatch 2 \(role doer, member 'b'\) made 3 kb_\* call\(s\); the no-KB baseline is contaminated/);
        assert.match(kbOffDispatchWarning(recs[2]), /dispatch 3 .* could not be counted \(before-snapshot read failed\); the no-KB baseline is unverified/);
        assert.deepEqual(kbOffAudit(recs), { contaminated: [{ member: 'b', role: 'doer', kb: 3 }], unverified: 1 });
        // An empty usage tracker still yields the section when the baseline is not clean.
        const report = buildKbUsageReport(createKbUsageTracker(), [], { kbOff: true, dispatchToolCalls: recs });
        const text = buildKbUsageSection(report).text;
        assert.ok(text.includes('**KB-off baseline contaminated:** 1 dispatch(es) made kb_* calls: b doer x3'), text);
        assert.ok(text.includes('**KB-off baseline unverified:** 1 dispatch(es)'), text);
        assert.equal(buildKbUsageSection(buildKbUsageReport(createKbUsageTracker(), [], { kbOff: true, dispatchToolCalls: [recs[0]] })), null);
        assert.equal(buildKbUsageReport(createKbUsageTracker(), [], { dispatchToolCalls: recs }).kbOff, undefined);
    });
});

const BIBLE_FILE = '.fleet/kb-canonical.json';
const ENTRY_ID = 'eeee7777-kb-entry-that-would-be-injected';

async function runSprint(tag, kb, { doerKbCalls = 0 } = {}) {
    const fleet = createFakeFleet();
    // session_stats per member: the doer's own session makes `doerKbCalls`
    // kb_* calls per dispatch (a provider that could not deny them).
    const sessionKb = new Map();
    const memberTool = fleet.memberTool;
    fleet.memberTool = (name, id, tool, args) => (tool === 'session_stats'
        ? { member_id: id, since: 'boot', kb: sessionKb.get(name) || 0, code: 0, total: sessionKb.get(name) || 0, tools: {} }
        : memberTool(name, id, tool, args));
    fleet.seedEntry('maint', {
        id: ENTRY_ID, type: 'knowledge', title: 'Cache keys by tenant', summary: 'Cache keys by tenant',
        source_files: [CITED], confidence: 'CONFIRMED', created_at: '2000-01-01T00:00:00.000Z',
    });
    const prompts = [];
    const doerHandler = async ({ opts, tempDir, runCmd }) => {
        prompts.push(opts.prompt);
        sessionKb.set('dev', (sessionKb.get('dev') || 0) + doerKbCalls);
        const ids = (opts.prompt.match(/Assigned bead ids \(comma-separated\):\s*(.+)/)?.[1] || '').split(',').map((s) => s.trim()).filter(Boolean);
        for (const id of ids) await runCmd(`bd close ${id}`, tempDir);
        fleet.published.add(CITED);
        return { content: [{ text: JSON.stringify({ status: 'VERIFY', closedIds: ids, notes: 'done' }) }] };
    };
    const reviewerHandler = async ({ opts }) => {
        prompts.push(opts.prompt);
        return { content: [{ text: JSON.stringify({ verdict: 'APPROVED', notes: 'Approved.', reopenIds: [], newTasks: [] }) }] };
    };
    const finalReviewHandler = async ({ opts }) => {
        prompts.push(opts.prompt);
        return { content: [{ text: JSON.stringify({ verdict: 'PASS', notes: 'All goal beads closed.' }) }] };
    };
    const observe = buildOnCommand(fleet);
    const onCommand = (ev) => {
        observe(ev);
        if (/^git rev-list --count /.test(ev.command)) return mockCmdResult(0, '1\n', '');
        if (ev.member_name !== 'maint') return undefined;
        if (/^git rev-parse HEAD\s*$/.test(ev.command)) return mockCmdResult(0, 'b'.repeat(40), '');
        if (/^git diff --name-only \S+\.\.\.\S+\s*$/.test(ev.command)) return mockCmdResult(0, `${CITED}\n`, '');
        if (/^git merge-base HEAD origin\//.test(ev.command)) return mockCmdResult(0, 'a'.repeat(40), '');
        if (/^git log -m --name-only --pretty=format: /.test(ev.command)) return mockCmdResult(0, `${BIBLE_FILE}\n`, '');
        return undefined;
    };
    const r = await runDevelopLoopScenario(tag, {
        members: ['maint', 'dev'],
        roleMap: { doer: ['dev'], reviewer: ['dev'] },
        beadsIdentity: { maint: { repoRemote: REPO_URL }, dev: { repoRemote: REPO_URL } },
        taskSpecs: [{ title: `Task: ${tag}` }],
        doerHandler, reviewerHandler, finalReviewHandler,
        maxCycles: 1,
        ...(kb ? { kb } : {}),
        callToolFactory: (executeCommand) => buildCallTool(fleet, executeCommand),
        onCommand,
    });
    return { r, fleet, prompts };
}

describe('mock sprint: kb off', () => {
    test('no engine-side kb_* call, no KNOWLEDGE BANK block, no KB step text in the dispatched prompts, one launch log line', { timeout: scaledTimeout(240000) }, async () => {
        await withScenarioMarkers('kb off sprint', async () => {
            // The doer's session makes 2 kb_* calls per dispatch (a provider that
            // cannot deny them): every such dispatch WARNs and the PR body says so.
            const { r, fleet, prompts } = await runSprint('kboff1', 'off', { doerKbCalls: 2 });
            assert.equal(r.error, null, `sprint error: ${r.error && r.error.message}`);
            assert.ok(prompts.length >= 3, 'sanity: doer, reviewer and final review were dispatched');
            assert.deepEqual(fleet.events.filter((e) => e.type === 'kb' && /^kb_/.test(e.tool)).map((e) => e.tool + ':' + e.member), [], 'engine-side kb_* calls');
            assert.deepEqual(fleet.orchestratorKbCalls, []);
            for (const p of prompts) {
                // The role agent definitions gate their KB steps on this opening.
                assert.ok(p.startsWith(`${KB_OFF_DISPATCH_NOTICE}\n\n`), 'a KB-off prompt does not open with the KB-off notice: ' + p.slice(0, 80));
                assert.doesNotMatch(p, /KNOWLEDGE BANK/);
                assert.doesNotMatch(p, /kb_[a-z]/, 'a prompt carries KB step text: ' + (p.match(/.{60}kb_[a-z]+.{40}/s) || [''])[0]);
            }
            assert.equal(r.logs.filter((l) => l.includes('The knowledge bank is OFF')).length, 1);
            // Every role dispatch reaches execute_prompt with kb_off: true, so the
            // fleet server serves the dispatched member sessions no kb_* tool.
            assert.ok(r.dispatched.length >= 3, 'sanity: dispatches were recorded');
            assert.deepEqual(r.dispatched.filter((d) => d.kbOff !== true).map((d) => d.agent), [], 'dispatches without kb_off');
            // The session_stats delta is read even with the KB off (member records
            // from member-init): the doer's kb_* calls are named, nothing is unknown.
            const warns = r.logs.filter((l) => l.startsWith('[kb] WARN: KB-off sprint:'));
            assert.ok(warns.length >= 1, r.logs.filter((l) => /dispatch-accounting|kb\] WARN/.test(l)).join('\n'));
            assert.ok(warns.every((l) => /role doer, member 'dev'\) made 2 kb_\* call\(s\); the no-KB baseline is contaminated/.test(l)), warns.join('\n'));
            const create = withStagedBodies(r.commandLog).find((c) => c.startsWith('curl -sS -X POST') && c.includes('/pulls'));
            assert.ok(create, 'no create-pull-request command was dispatched');
            const body = JSON.parse(create.split('\n').find((l) => l.startsWith('{') && l.includes('"body"'))).body;
            assert.ok(body.includes(`**KB-off baseline contaminated:** ${warns.length} dispatch(es) made kb_* calls: dev doer x2`), body);
            assert.doesNotMatch(body, /KB-off baseline unverified/);
        });
    });

    test('with the KB on (default) the same sprint makes kb_* calls and injects the block', { timeout: scaledTimeout(240000) }, async () => {
        await withScenarioMarkers('kb on sprint', async () => {
            const { r, fleet, prompts } = await runSprint('kboff2', undefined);
            assert.equal(r.error, null, `sprint error: ${r.error && r.error.message}`);
            assert.ok(fleet.events.some((e) => e.type === 'kb' && /^kb_/.test(e.tool)), 'sanity: the KB-on sprint made kb_* calls');
            assert.ok(prompts.some((p) => /KNOWLEDGE BANK/.test(p)));
            assert.ok(prompts.some((p) => /kb_captures/.test(p)));
            assert.ok(!prompts.some((p) => p.includes(KB_OFF_DISPATCH_NOTICE)), 'a KB-on prompt carries the KB-off notice');
            assert.ok(!r.logs.some((l) => l.includes('The knowledge bank is OFF')));
            assert.ok(r.dispatched.length >= 3 && r.dispatched.every((d) => !('kbOff' in d)), 'a KB-on dispatch carries no kb_off');
            assert.ok(!r.logs.some((l) => l.includes('KB-off sprint:')), 'a KB-on sprint runs no KB-off check');
        });
    });
});
