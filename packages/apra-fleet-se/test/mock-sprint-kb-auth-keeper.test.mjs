import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { runDevelopLoopScenario, withScenarioMarkers, defaultMockCallTool } from './helpers/mock-sprint-harness.mjs';
import { scaledTimeout } from './helpers/scaled-timeout.mjs';
import { KB_AUTH_RESUME_NOTE } from '../fleet-sprint/kb-auth-keeper.mjs';

// The KB auth keeper through the REAL runner.js agent() wrapper: with an
// orchestrator KB that takes its token from a secret, a remote doer gets
// provision_kb_auth before its dispatch, and a doer whose toolErrors show a
// rejected KB token is healed (reason rejected) and resumed once in the same
// session. kb-auth-keeper.test.mjs covers the keeper's rules in isolation;
// this guards the lines that wire it into every dispatch.
//
// The keeper reads the orchestrator's KB config from its data dir, so each
// scenario runs with APRA_FLEET_DATA_DIR on a temp dir holding one.

const REMOTE = 'https://kb.example.test';

async function withOrchestratorKb(fn) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kb-keeper-orch-'));
    const before = process.env.APRA_FLEET_DATA_DIR;
    fs.mkdirSync(path.join(dir, 'knowledge'));
    fs.writeFileSync(path.join(dir, 'knowledge', 'config.json'), JSON.stringify({ provider: 'http', url: REMOTE, token_ref: '{{secret.kb-live}}' }));
    process.env.APRA_FLEET_DATA_DIR = dir;
    try {
        return await fn();
    } finally {
        if (before === undefined) delete process.env.APRA_FLEET_DATA_DIR;
        else process.env.APRA_FLEET_DATA_DIR = before;
        fs.rmSync(dir, { recursive: true, force: true });
    }
}

/** A callTool factory answering member_detail (a remote member) and provision_kb_auth with `provision`. */
/** events, when given, records the order of pushes and the engine's session_stats reads. */
function keeperCallTools(provision, events = []) {
    return (executeCommand) => {
        const base = defaultMockCallTool({ executeCommand });
        return async (name, args) => {
            if (name === 'fleet_status') throw new Error('the keeper must not call fleet_status');
            if (name === 'member_detail') {
                return { content: [{ text: JSON.stringify({ vcsProvider: 'github', id: '0b9d3a1e-5f2c-4c6e-9a7b-1c2d3e4f5a6b', type: 'remote', os: 'linux', folder: '/srv/mock/widget' }) }] };
            }
            if (name === 'provision_kb_auth') { events.push('push'); return provision(args); }
            if (name === 'execute_command' && typeof args.command === 'string' && args.command.includes('session_stats')) events.push('stats');
            return base(name, args);
        };
    };
}

test('mock sprint: a remote doer gets its KB token before dispatch, and a rejected token is healed with one resume', { timeout: scaledTimeout(180000) }, async () => {
    await withScenarioMarkers('kb auth keeper wiring', () => withOrchestratorKb(async () => {
        const provisions = [];
        const doerCalls = [];
        const events = [];
        const callToolFactory = keeperCallTools((args) => {
            provisions.push(args);
            const exp = Date.now() + 3600_000;
            return { content: [{ type: 'text', text: '[OK]' }], structuredContent: { ok: true, expiresAt: new Date(exp).toISOString(), refreshAt: new Date(exp - 360_000).toISOString(), secretKind: 'live' } };
        }, events);
        const doerHandler = async ({ opts, tempDir, runCmd }) => {
            doerCalls.push({ prompt: opts.prompt, resume: opts.resume });
            const match = opts.prompt.match(/Assigned bead ids \(comma-separated\):\s*(.+)/);
            const ids = match ? match[1].split(',').map((s) => s.trim()).filter(Boolean) : [];
            for (const id of ids) await runCmd(`bd close ${id}`, tempDir);
            const first = doerCalls.length === 1;
            return {
                content: [{ text: JSON.stringify({ status: 'VERIFY', closedIds: first ? ids : [], notes: first ? 'done' : 'redid the KB lookups' }) }],
                ...(first ? { structuredContent: { toolErrors: { available: true, sinceSeconds: 30, total: 1, entries: [{ tool: 'kb_query', code: 'E-KB-HTTP-AUTH', reason: 'rejected', origin: 'session' }] } } } : {}),
            };
        };

        await runDevelopLoopScenario('kbauthkeeper', {
            members: ['local'],
            taskSpecs: [{ title: 'Task: exercise the KB auth keeper through a real dispatch' }],
            maxCycles: 1,
            callToolFactory,
            doerHandler,
        });

        assert.ok(provisions.length >= 2, `expected a pre-dispatch push and a heal, got ${JSON.stringify(provisions)}`);
        assert.deepEqual(provisions[0], { member_name: 'local', secret: 'kb-live', remote: REMOTE, keep_member_kb: true });
        const heals = provisions.filter((p) => p.reason === 'rejected');
        assert.equal(heals.length, 1, 'one heal with reason rejected');
        assert.ok(doerCalls.length >= 2, 'the doer was resumed');
        assert.equal(doerCalls[1].prompt.startsWith(KB_AUTH_RESUME_NOTE), true, 'the resume carries the note');
        assert.equal(typeof doerCalls[1].resume, 'string', 'the resume targets the explicit session id');
        assert.equal(doerCalls.filter((c) => c.prompt.startsWith(KB_AUTH_RESUME_NOTE)).length, 1, 'resumed only once');
        // The dispatch-start push runs in dispatch-role's pre-dispatch hook, before
        // the agent() call: so before the engine's session_stats read that opens
        // every dispatch inside agent(), and outside the watchdog race.
        assert.ok(events.includes('stats'), 'the engine read session_stats around the dispatch');
        assert.ok(events.indexOf('push') < events.indexOf('stats'), `the first push must come before the first dispatch's session_stats read: ${events.join(',')}`);
    }));
});

// The watchdog lease reaches the keeper through runner.js's agent() wrapper:
// with every push failing (no token recorded, so each dispatch start pushes),
// dispatch-role's pre-dispatch hook pushes once and marks the lease; the
// keeper's dispatch() sees the mark and does not push again inside the race.
// Without the lease handed over, every dispatch would push twice.
test('mock sprint: the runner hands dispatch-role\'s watchdog lease to the keeper (one push per dispatch, not two)', { timeout: scaledTimeout(180000) }, async () => {
    await withScenarioMarkers('kb auth keeper lease', () => withOrchestratorKb(async () => {
        const provisions = [];
        const callToolFactory = keeperCallTools((args) => {
            provisions.push(args);
            return { isError: true, content: [{ type: 'text', text: 'E-PROVISION-AUTH: mint-failed' }], structuredContent: { ok: false, code: 'E-PROVISION-AUTH', reason: 'mint-failed' } };
        });
        const r = await runDevelopLoopScenario('kbauthlease', {
            members: ['local'],
            taskSpecs: [{ title: 'Task: one dispatch per push' }],
            maxCycles: 1,
            callToolFactory,
        });
        assert.ok(r.dispatched.length > 0, 'the sprint dispatched');
        assert.equal(provisions.length, r.dispatched.length, `pushes ${provisions.length} for ${r.dispatched.length} dispatches`);
    }));
});

// A sprint with KB off starts no keeper: even with an orchestrator KB that
// takes its token from a secret, no member gets provision_kb_auth (nothing is
// minted or pushed) and a dispatch whose toolErrors show a rejected KB token
// is not healed or resumed.
test('mock sprint: with KB off the keeper never mints or pushes a KB token', { timeout: scaledTimeout(180000) }, async () => {
    await withScenarioMarkers('kb auth keeper kb off', () => withOrchestratorKb(async () => {
        const provisions = [];
        const callToolFactory = keeperCallTools((args) => {
            provisions.push(args);
            return { content: [{ type: 'text', text: '[OK]' }], structuredContent: { ok: true, secretKind: 'live' } };
        });
        const doerHandler = async ({ opts, tempDir, runCmd }) => {
            const match = opts.prompt.match(/Assigned bead ids \(comma-separated\):\s*(.+)/);
            const ids = match ? match[1].split(',').map((s) => s.trim()).filter(Boolean) : [];
            for (const id of ids) await runCmd(`bd close ${id}`, tempDir);
            return {
                content: [{ text: JSON.stringify({ status: 'VERIFY', closedIds: ids, notes: 'done' }) }],
                structuredContent: { toolErrors: { available: true, sinceSeconds: 30, total: 1, entries: [{ tool: 'kb_query', code: 'E-KB-HTTP-AUTH', reason: 'rejected', origin: 'session' }] } },
            };
        };
        const r = await runDevelopLoopScenario('kbauthoff', {
            members: ['local'],
            taskSpecs: [{ title: 'Task: no KB token with KB off' }],
            maxCycles: 1,
            kb: 'off',
            callToolFactory,
            doerHandler,
        });
        assert.ok(r.dispatched.length > 0, 'the sprint dispatched');
        assert.deepEqual(provisions, [], 'no provision_kb_auth call with KB off');
    }));
});
