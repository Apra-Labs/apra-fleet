import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import {
    createRunWarnings, createSprintEventSender, classifyRunEnd, reportRunEnd, MAX_RUN_WARNINGS, RUN_END_NAMESPACE,
} from '../fleet-sprint/sprint-events.mjs';
import { createKbPrimingClient, createKbWorkClient } from '../fleet-sprint/kb.mjs';
import { fakeMaintainerSelector } from './helpers/kb-maintainer-fakes.mjs';
import { primeWithRealImport, removeImportRepos } from './helpers/prime-with-real-import.mjs';

// Sprint warnings that are otherwise only a log line are collected on the run
// state and named in the stalled / crashed message and the saved record.

const TOKEN = 'gh' + 'p_' + 'Qz7Lm2Xv'.repeat(5).slice(0, 36);
after(removeImportRepos);

async function endRun(warnings, input = { failed: true, err: new Error('boom') }) {
    const sent = [];
    const state = {};
    await reportRunEnd({
        end: classifyRunEnd(input),
        sender: createSprintEventSender({
            config: { timeoutMs: 1000 },
            getFleetApi: () => ({ sendMessage: async (o) => { sent.push(o.content); return { content: [] }; } }),
        }),
        warnings,
        publishState: (ns, data) => { state[ns] = data; },
    });
    return { sent, record: state[RUN_END_NAMESPACE] };
}

test('the list keeps at most the limit, counts the rest, keeps repeated text once and masks it', async () => {
    const warnings = createRunWarnings();
    warnings.add(`refused\nfor token ${TOKEN}`);
    for (let i = 0; i < MAX_RUN_WARNINGS + 3; i += 1) {
        warnings.add(`warning ${i}`);
        warnings.add(`warning ${i}`);
    }
    warnings.add('');
    assert.equal(warnings.list().length, MAX_RUN_WARNINGS);
    assert.equal(warnings.omitted(), 4);
    const { sent, record } = await endRun(warnings);
    assert.deepEqual(record.sprintWarnings, warnings.list());
    assert.equal(record.sprintWarningsOmitted, 4);
    assert.ok(sent[0].includes('Warnings:\n- refused for '), sent[0]);
    assert.ok(sent[0].endsWith('(4 more warning(s) left out)'), sent[0]);
    assert.ok(!JSON.stringify([sent, record]).includes('Qz7Lm2X'));
});

test('no warnings: no section in the message and no list in the state; warnings alone send nothing', async () => {
    const none = await endRun(createRunWarnings());
    assert.ok(!none.sent[0].includes('Warnings'), none.sent[0]);
    assert.ok(!('sprintWarnings' in none.record) && !('sprintWarningsOmitted' in none.record));

    const warnings = createRunWarnings();
    warnings.add('something');
    const passed = await endRun(warnings, { result: { status: 'success', verdict: 'PASS' } });
    assert.deepEqual(passed.sent, []);
    assert.deepEqual(passed.record.sprintWarnings, ['something']);
});

test('a damaged knowledge file is reported by kb_import as an error and named in the crash message', async () => {
    const { warnings } = await primeWithRealImport('{ not json');
    assert.equal(warnings.list().length, 1, JSON.stringify(warnings.list()));
    assert.match(warnings.list()[0], /kb_import skipped for 'm1'.*not valid JSON/);
    for (const err of [new Error('boom'), Object.assign(new Error('stalled'), { code: 'SPRINT_STALLED' })]) {
        const { sent } = await endRun(warnings, { failed: true, err });
        assert.ok(sent[0].includes('Warnings:\n- [kb-prime] kb_import skipped'), sent[0]);
    }
});

test('a repository without a knowledge file is logged but is not a warning', async () => {
    const { logs, warnings } = await primeWithRealImport(null);
    assert.ok(logs.some((l) => l.includes('kb_import skipped')), logs.join('\n'));
    assert.deepEqual(warnings.list(), []);
});

const priming = async (memberCall, extra = {}) => {
    const warnings = createRunWarnings();
    await createKbPrimingClient({
        callTool: async () => ({ content: [{ type: 'text', text: JSON.stringify({ id: 'm-1', name: 'm1', folder: '/repo' }) }] }),
        memberCall,
        members: ['m1'],
        addWarning: warnings.add,
        ...extra,
    }).primeAll();
    return warnings.list();
};

test('a failed prime, a failed import and a too-old server are warnings; no knowledge bank is not', async () => {
    const failPrime = await priming(async (m, tool) => { if (tool === 'kb_session_prime') throw new Error('database locked'); return {}; });
    assert.match(failPrime.join('\n'), /failed for member 'm1'.*database locked/);

    const failImport = await priming(async (m, tool) => { if (tool === 'kb_import') throw new Error('disk full'); return { top_entries: [] }; });
    assert.match(failImport.join('\n'), /kb_import skipped for 'm1'.*disk full/);

    const tooOld = await priming(async () => ({ top_entries: [] }), {
        baseBranch: 'main',
        maintainers: { maintainerForMember: () => ({ record: { id: 'm-1', name: 'm1' } }) },
        listTools: async () => ({ tools: [{ name: 'kb_import', inputSchema: { properties: {} } }] }),
    });
    assert.match(tooOld.join('\n'), /bible import skipped for 'm1'/);

    const noBank = await priming(async () => { throw new Error('E-SELF-NO-REMOTE: the work folder has no origin remote'); });
    assert.deepEqual(noBank, []);
});

test('knowledge writes still held at the end of the run are a warning', async () => {
    const warnings = createRunWarnings();
    const client = createKbWorkClient({
        maintainers: fakeMaintainerSelector({ repoOf: { m1: 'org/repo' }, maintainerOf: { 'org/repo': { id: 'm-1', name: 'm1', type: 'local' } } }),
        memberCall: async (m, tool, args) => {
            if (tool === 'kb_query') return { l1_results: [{ id: 'kb-promo' }] };
            if (tool === 'kb_promote') return { id: args.id, previous_confidence: 'INFERRED', new_confidence: 'CONFIRMED' };
            return {};
        },
        gPull: async () => {},
        addWarning: warnings.add,
    });
    await client.promotionCandidates('m1');
    await client.apply('reviewer', 'm1', { kb_promotions: [{ id: 'kb-promo', reason: 'Verified against src/widget-cache.ts:42 and its test.' }] });
    client.warnPending();
    assert.match(warnings.list().join('\n'), /confirmation\(s\) for org\/repo are not in a pushed bible commit: kb-promo/);
});
