import { test } from 'node:test';
import assert from 'node:assert/strict';
import { runDevelopLoopScenario, withScenarioMarkers, defaultMockCallTool } from './helpers/mock-sprint-harness.mjs';
import { invalidateSyncRemoteCache, clearLastSyncedTip, clearTipProbeFailures } from '../fleet-sprint/dolt-sync.mjs';

// =============================================================================
// Tier-eligible members (tier-eligibility.mjs, wired in runner.js and
// phases/develop.mjs). A member serves the tiers in its declared model_tiers
// (list_members modelTiers); fleet-sprint routes each doer streak only to
// doers serving its effective tier and applies tierFallback (up | down | fail)
// to every role. These scenarios drive the REAL runner through the mock fleet;
// the declared tiers arrive through the real list_members read.
// =============================================================================

const resetSyncMemo = () => {
    invalidateSyncRemoteCache();
    clearLastSyncedTip();
    clearTipProbeFailures();
};
const report = (obj) => ({ content: [{ text: JSON.stringify(obj) }] });
const approve = async () => report({ verdict: 'APPROVED', notes: 'Approved.', reopenIds: [], newTasks: [] });
const assignedIds = (prompt) => {
    const match = prompt.match(/Assigned bead ids \(comma-separated\):\s*(.+)/);
    return match ? match[1].split(',').map((s) => s.trim()).filter(Boolean) : [];
};
const closeAll = async ({ opts, runCmd: rc, tempDir: td }) => {
    const ids = assignedIds(opts.prompt);
    for (const id of ids) await rc(`bd close ${id}`, td);
    return report({ status: 'VERIFY', closedIds: ids, notes: 'Done.' });
};
const NO_CAP = { premiumCapPct: 100 };

/** A callTool whose list_members answers with the declared model_tiers per member. */
const tiersCallTool = (declared) => (executeCommand) => {
    const base = defaultMockCallTool({ executeCommand });
    return async (name, args) => {
        if (name === 'list_members') {
            return report({ members: Object.entries(declared).map(([n, modelTiers]) => ({ name: n, modelTiers })) });
        }
        return base(name, args);
    };
};

/**
 * One scenario: `beads` [{ title, model }] each in its own lane. Returns the
 * doer dispatches as { title, member, model }, the logs and all dispatches.
 */
async function tierScenario(tag, beads, { members, roleMap, declared, tierOverrides = NO_CAP, callToolFactory, reviewerFor }) {
    const ids = {};
    const scenario = await runDevelopLoopScenario(tag, {
        members,
        ...(roleMap ? { roleMap } : {}),
        taskSpecs: beads.map((b) => ({ title: b.title })),
        tierOverrides,
        ...(declared ? { callToolFactory: tiersCallTool(declared) } : {}),
        ...(callToolFactory ? { callToolFactory } : {}),
        // One in-flight dispatch per member, as on a real fleet server.
        memberBusyLock: true,
        beforeSprint: async ({ runCmd: rc, tempDir: td, tasks }) => {
            for (const [i, b] of beads.entries()) {
                const id = tasks.find((t) => t.title === b.title).id;
                ids[b.title] = id;
                await rc(`bd update ${id} --set-metadata streak=${b.lane || `lane-${i}`} --set-metadata streakOrder=${b.order || 1} --set-metadata model=${b.model}`, td);
            }
        },
        doerHandler: closeAll,
        reviewerHandler: reviewerFor ? reviewerFor(ids) : approve,
    });
    // No member ever ran two dispatches at once, and no doer held two
    // worklists in one Develop round.
    assert.deepEqual(scenario.memberOverlaps, [], 'overlapping dispatches on one member');
    for (const line of scenario.logs.filter((l) => l.startsWith('[tier-routing] doer worklists by served tier:'))) {
        const doersInRound = [...line.matchAll(/doer '([^']+)' \(serves/g)].map((m) => m[1]);
        assert.equal(new Set(doersInRound).size, doersInRound.length, `a doer holds two worklists in one round: ${line}`);
    }
    const titleOf = new Map(Object.entries(ids).map(([t, id]) => [id, t]));
    const doers = scenario.dispatched
        .filter((d) => d.agent === 'doer')
        .flatMap((d) => assignedIds(d.prompt).map((id) => ({ title: titleOf.get(id), member: d.member, model: d.model })))
        .sort((a, b) => a.title.localeCompare(b.title));
    return { scenario, doers, ids };
}

const C1 = '[impl] elig c1 cheap';
const C2 = '[impl] elig c2 cheap';
const S1 = '[impl] elig s1 standard';
const P1 = '[impl] elig p1 premium';
const MIXED = [{ title: C1, model: 'cheap' }, { title: C2, model: 'cheap' }, { title: S1, model: 'standard' }, { title: P1, model: 'premium' }];
const A_CS = { cheap: 'model-a-cheap', standard: 'model-a-std' };
const B_P = { premium: 'model-b-prem' };

test('mock sprint: no member declares tiers -> no tier routing, doers round-robin as before (regression guard)', async () => {
    resetSyncMemo();
    await withScenarioMarkers('tier eligibility none declared', async () => {
        const { scenario, doers } = await tierScenario('elig-none', MIXED, {
            members: ['orch', 'A', 'B'], roleMap: { doer: ['A', 'B'] }, declared: { orch: null, A: null, B: null },
        });
        assert.equal(scenario.error, null, scenario.error && scenario.error.message);
        assert.equal(scenario.logs.filter((l) => l.includes('[tier-routing]')).length, 0, 'no tier-routing line');
        assert.equal(scenario.logs.filter((l) => l.includes('effective_tier=')).length, 0, 'no effective_tier field');
        // Every streak runs at its own tier; both doers are used (round-robin).
        assert.deepEqual(doers.map((d) => d.model), ['cheap', 'cheap', 'premium', 'standard']);
        assert.deepEqual([...new Set(doers.map((d) => d.member))].sort(), ['A', 'B']);
    });
});

test('mock sprint: every member stores a full 3-key map with one model in every key -> no tier routing, same worklists as no declared tiers', async () => {
    resetSyncMemo();
    const SAME = { cheap: 'model-x', standard: 'model-x', premium: 'model-x' };
    await withScenarioMarkers('tier eligibility full same-model maps', async () => {
        const { scenario, doers } = await tierScenario('elig-full-same', MIXED, {
            members: ['orch', 'A', 'B'], roleMap: { doer: ['A', 'B'] }, declared: { orch: SAME, A: SAME, B: SAME },
            tierOverrides: { ...NO_CAP, tierFallback: 'fail' },
        });
        assert.equal(scenario.error, null, scenario.error && scenario.error.message);
        assert.equal(scenario.logs.filter((l) => l.includes('[tier-routing]')).length, 0, 'no tier-routing line');
        assert.equal(scenario.logs.filter((l) => l.includes('effective_tier=')).length, 0, 'no effective_tier field');
        // The same dispatches as the no-declared-tiers case: every streak at
        // its own tier, round-robin over both doers.
        assert.deepEqual(doers.map((d) => d.model), ['cheap', 'cheap', 'premium', 'standard']);
        assert.deepEqual([...new Set(doers.map((d) => d.member))].sort(), ['A', 'B']);
    });
});

test('mock sprint: doer A {cheap,standard} + doer B {premium} -- cheap/standard streaks only on A, premium only on B, even with B idle', async () => {
    resetSyncMemo();
    await withScenarioMarkers('tier eligibility A/B routing', async () => {
        const { scenario, doers } = await tierScenario('elig-ab', MIXED, {
            members: ['orch', 'A', 'B'], roleMap: { doer: ['A', 'B'] }, declared: { orch: null, A: A_CS, B: B_P },
        });
        assert.equal(scenario.error, null, scenario.error && scenario.error.message);
        assert.deepEqual(doers, [
            { title: C1, member: 'A', model: 'cheap' },
            { title: C2, member: 'A', model: 'cheap' },
            { title: P1, member: 'B', model: 'premium' },
            { title: S1, member: 'A', model: 'standard' },
        ]);
        // Both doers together serve every tier: no fallback anywhere.
        assert.equal(scenario.logs.filter((l) => l.includes('[tier-routing] WARN')).length, 0, JSON.stringify(scenario.logs.filter((l) => l.includes('[tier-routing]'))));
        assert.ok(scenario.logs.some((l) => l.startsWith('[tier-routing] doer worklists by served tier:')));
    });
});

test('mock sprint: only doer A {cheap,standard}, tierFallback=up -- a premium streak runs on A at standard, with launch WARN, per-dispatch line and summary count', async () => {
    resetSyncMemo();
    await withScenarioMarkers('tier eligibility only A up', async () => {
        const { scenario, doers } = await tierScenario('elig-only-a', [{ title: P1, model: 'premium' }], {
            members: ['orch', 'A'], roleMap: { doer: ['A'] }, declared: { orch: null, A: A_CS },
            tierOverrides: { ...NO_CAP, tierFallback: 'up' },
        });
        assert.equal(scenario.error, null, scenario.error && scenario.error.message);
        assert.deepEqual(doers, [{ title: P1, member: 'A', model: 'standard' }]);
        assert.ok(scenario.logs.includes("[tier-routing] WARN: tier 'premium' is not served by any doer (A); premium streaks will run at 'standard' (tierFallback=up)."),
            JSON.stringify(scenario.logs.filter((l) => l.includes('[tier-routing]'))));
        const line = scenario.logs.find((l) => l.startsWith('[tier] dispatch') && l.includes('role=doer'));
        assert.match(line, /requested_tier=premium effective_tier=standard resolved_tier=standard/);
        assert.equal(scenario.logs.filter((l) => l.startsWith('[tier] WARN:')).length, 0, 'a planned fallback is not a mismatch');
        const harvester = scenario.dispatched.find((d) => d.agent === 'harvester');
        assert.ok(harvester && harvester.prompt.includes('- Tier fallbacks: premium->standard 1.'), 'the summary counts the fallback');
    });
});

test('mock sprint: only doer B {premium}, tierFallback=up -- cheap and standard streaks run on B at premium, with the launch WARNs', async () => {
    resetSyncMemo();
    await withScenarioMarkers('tier eligibility only B up', async () => {
        const { scenario, doers } = await tierScenario('elig-only-b', [{ title: C1, model: 'cheap' }, { title: S1, model: 'standard' }], {
            members: ['orch', 'B'], roleMap: { doer: ['B'] }, declared: { orch: null, B: B_P },
        });
        assert.equal(scenario.error, null, scenario.error && scenario.error.message);
        assert.deepEqual(doers, [
            { title: C1, member: 'B', model: 'premium' },
            { title: S1, member: 'B', model: 'premium' },
        ]);
        for (const tier of ['cheap', 'standard']) {
            assert.ok(scenario.logs.includes(`[tier-routing] WARN: tier '${tier}' is not served by any doer (B); ${tier} streaks will run at 'premium' (tierFallback=up).`), tier);
        }
        const lines = scenario.logs.filter((l) => l.startsWith('[tier] dispatch') && l.includes('role=doer'));
        assert.ok(lines.some((l) => /requested_tier=cheap effective_tier=premium/.test(l)), JSON.stringify(lines));
        assert.ok(lines.some((l) => /requested_tier=standard effective_tier=premium/.test(l)), JSON.stringify(lines));
        const harvester = scenario.dispatched.find((d) => d.agent === 'harvester');
        assert.ok(harvester.prompt.includes('- Tier fallbacks: cheap->premium 1, standard->premium 1.'), 'the summary counts both fallbacks');
    });
});

test('mock sprint: only doer B {premium}, tierFallback=fail, a cheap bead -- the sprint stops after planning, before any doer runs', async () => {
    resetSyncMemo();
    await withScenarioMarkers('tier eligibility only B fail', async () => {
        const { scenario, ids } = await tierScenario('elig-only-b-fail', [{ title: C1, model: 'cheap' }], {
            members: ['orch', 'B'], roleMap: { doer: ['B'] }, declared: { orch: null, B: B_P },
            tierOverrides: { ...NO_CAP, tierFallback: 'fail' },
        });
        assert.ok(scenario.error, 'the run is refused');
        assert.equal(scenario.error.code, 'TIER_ELIGIBILITY');
        assert.match(scenario.error.message, /Develop refused \(tierFallback=fail\)/);
        assert.ok(scenario.error.message.includes(`cheap (${ids[C1]})`), scenario.error.message);
        assert.match(scenario.error.message, /Doers serve: B: premium/);
        assert.doesNotMatch(scenario.error.message, /standard/, 'a tier no bead requests is not named');
        assert.deepEqual(scenario.dispatched.filter((d) => d.agent === 'doer'), [], 'no doer was dispatched');
    });
});

test('mock sprint: doer A {cheap,standard}, tierFallback=fail, no premium bead -- runs normally, no tier WARN', async () => {
    resetSyncMemo();
    await withScenarioMarkers('tier eligibility fail no premium', async () => {
        const { scenario, doers } = await tierScenario('elig-fail-no-premium', [{ title: C1, model: 'cheap' }, { title: S1, model: 'standard' }], {
            members: ['orch', 'A'], roleMap: { doer: ['A'] }, declared: { orch: null, A: A_CS },
            tierOverrides: { ...NO_CAP, tierFallback: 'fail' },
        });
        assert.equal(scenario.error, null, scenario.error && scenario.error.message);
        assert.deepEqual(doers, [
            { title: C1, member: 'A', model: 'cheap' },
            { title: S1, member: 'A', model: 'standard' },
        ]);
        assert.equal(scenario.logs.filter((l) => l.includes('[tier-routing] WARN')).length, 0, 'no WARN for a tier nobody requests');
    });
});

test('mock sprint: doer A {cheap,standard}, tierFallback=fail, a premium bead -- the sprint stops before Develop naming the bead tier', async () => {
    resetSyncMemo();
    await withScenarioMarkers('tier eligibility fail premium', async () => {
        const { scenario, ids } = await tierScenario('elig-fail-premium', [{ title: C1, model: 'cheap' }, { title: P1, model: 'premium' }], {
            members: ['orch', 'A'], roleMap: { doer: ['A'] }, declared: { orch: null, A: A_CS },
            tierOverrides: { ...NO_CAP, tierFallback: 'fail' },
        });
        assert.ok(scenario.error, 'the run stops');
        assert.equal(scenario.error.code, 'TIER_ELIGIBILITY');
        assert.ok(scenario.error.message.includes(`premium (${ids[P1]})`), scenario.error.message);
        assert.match(scenario.error.message, /Doers serve: A: cheap, standard/);
        assert.ok(scenario.dispatched.some((d) => d.agent === 'planner'), 'planning ran');
        assert.deepEqual(scenario.dispatched.filter((d) => d.agent === 'doer'), [], 'no doer was dispatched');
    });
});

test('mock sprint: a non-doer role pinned to a tier its member does not serve falls back with the same warnings', async () => {
    resetSyncMemo();
    await withScenarioMarkers('tier eligibility non-doer role', async () => {
        // The harvester member serves only cheap; the harvester is pinned to
        // standard. tierFallback=down: no lower... cheap IS lower, so standard
        // runs at cheap.
        const { scenario } = await tierScenario('elig-harvester', [{ title: S1, model: 'standard' }], {
            members: ['orch', 'H'], roleMap: { harvester: ['H'] }, declared: { orch: null, H: { cheap: 'model-h-cheap' } },
            tierOverrides: { ...NO_CAP, harvester: 'standard', tierFallback: 'down' },
        });
        assert.equal(scenario.error, null, scenario.error && scenario.error.message);
        assert.ok(scenario.logs.includes("[tier-routing] WARN: tier 'standard' is not served by any harvester member (H); standard dispatches will run at 'cheap' (tierFallback=down)."),
            JSON.stringify(scenario.logs.filter((l) => l.includes('[tier-routing]'))));
        const harvester = scenario.dispatched.find((d) => d.agent === 'harvester');
        assert.equal(harvester.member, 'H');
        assert.equal(harvester.model, 'cheap');
        const line = scenario.logs.find((l) => l.startsWith('[tier] dispatch') && l.includes('role=harvester'));
        assert.match(line, /requested_tier=standard effective_tier=cheap resolved_tier=cheap/);
    });
});

test('mock sprint: a non-doer role under tierFallback=fail refuses the launch naming that role and tier', async () => {
    resetSyncMemo();
    await withScenarioMarkers('tier eligibility non-doer fail', async () => {
        const { scenario } = await tierScenario('elig-harvester-fail', [{ title: S1, model: 'standard' }], {
            members: ['orch', 'H'], roleMap: { harvester: ['H'] }, declared: { orch: null, H: { cheap: 'model-h-cheap' } },
            tierOverrides: { ...NO_CAP, harvester: 'standard', tierFallback: 'fail' },
        });
        assert.ok(scenario.error);
        assert.equal(scenario.error.code, 'TIER_ELIGIBILITY');
        assert.match(scenario.error.message, /harvester: standard/);
    });
});

/** A callTool whose list_members read fails. */
const failingListMembers = (executeCommand) => {
    const base = defaultMockCallTool({ executeCommand });
    return async (name, args) => {
        if (name === 'list_members') throw new Error('fleet server unreachable');
        return base(name, args);
    };
};

test('mock sprint: the member-tiers read fails under up -- runs without routing, with an explicit WARN and a summary line', async () => {
    resetSyncMemo();
    await withScenarioMarkers('tier eligibility read fails up', async () => {
        const { scenario, doers } = await tierScenario('elig-read-fail-up', [{ title: C1, model: 'cheap' }], {
            members: ['orch', 'A'], roleMap: { doer: ['A'] }, callToolFactory: failingListMembers,
        });
        assert.equal(scenario.error, null, scenario.error && scenario.error.message);
        assert.deepEqual(doers, [{ title: C1, member: 'A', model: 'cheap' }]);
        assert.ok(scenario.logs.some((l) => l.startsWith('[tier-routing] WARN: tier routing disabled: could not read member tiers (fleet server unreachable)')),
            JSON.stringify(scenario.logs.filter((l) => l.includes('[tier-routing]'))));
        const harvester = scenario.dispatched.find((d) => d.agent === 'harvester');
        assert.ok(harvester && harvester.prompt.includes('- Tier routing disabled: could not read member tiers (fleet server unreachable)'), 'the summary says so');
    });
});

test('mock sprint: the member-tiers read fails under fail -- the launch is refused, nothing dispatched', async () => {
    resetSyncMemo();
    await withScenarioMarkers('tier eligibility read fails fail', async () => {
        const { scenario } = await tierScenario('elig-read-fail-fail', [{ title: C1, model: 'cheap' }], {
            members: ['orch', 'A'], roleMap: { doer: ['A'] }, callToolFactory: failingListMembers,
            tierOverrides: { ...NO_CAP, tierFallback: 'fail' },
        });
        assert.ok(scenario.error, 'the run is refused');
        assert.equal(scenario.error.code, 'TIER_ELIGIBILITY');
        assert.match(scenario.error.message, /could not read member tiers \(fleet server unreachable\)/);
        assert.deepEqual(scenario.dispatched.filter((d) => d.agent), [], 'nothing was dispatched');
    });
});

test('mock sprint: a [test] bead declared premium in a standard lane, doer A {cheap,standard}, tierFallback=fail -- runs at the lane tier, no WARN', async () => {
    resetSyncMemo();
    await withScenarioMarkers('tier eligibility test bead rides lane', async () => {
        const IMPL = '[impl] elig lane standard';
        const TEST = '[test] elig lane premium';
        const { scenario, doers } = await tierScenario('elig-test-rides-lane', [
            { title: IMPL, model: 'standard', lane: 'lane-x', order: 1 },
            { title: TEST, model: 'premium', lane: 'lane-x', order: 2 },
        ], {
            members: ['orch', 'A'], roleMap: { doer: ['A'] }, declared: { orch: null, A: A_CS },
            tierOverrides: { ...NO_CAP, tierFallback: 'fail' },
        });
        assert.equal(scenario.error, null, scenario.error && scenario.error.message);
        assert.deepEqual(doers, [
            { title: IMPL, member: 'A', model: 'standard' },
            { title: TEST, member: 'A', model: 'standard' },
        ]);
        assert.equal(scenario.logs.filter((l) => l.includes('[tier-routing] WARN')).length, 0, 'no WARN');
    });
});

test('mock sprint: doer A {cheap,standard}, tierFallback=fail, a reviewer-rejected standard bead -- escalation is capped at standard, the sprint continues', async () => {
    resetSyncMemo();
    await withScenarioMarkers('tier eligibility escalation capped', async () => {
        let reviews = 0;
        const { scenario, doers, ids } = await tierScenario('elig-escalation-capped', [{ title: S1, model: 'standard' }], {
            members: ['orch', 'A'], roleMap: { doer: ['A'] }, declared: { orch: null, A: A_CS },
            tierOverrides: { ...NO_CAP, tierFallback: 'fail' },
            reviewerFor: (beadIds) => async () => {
                reviews += 1;
                const id = beadIds[S1];
                if (reviews === 1) return report({ verdict: 'CHANGES_NEEDED', notes: `Redo ${id}.`, reopenIds: [id], newTasks: [] });
                return approve();
            },
        });
        assert.equal(scenario.error, null, scenario.error && scenario.error.message);
        const id = ids[S1];
        assert.ok(scenario.logs.some((l) => l.includes(`[tier-escalation] bead ${id} not escalated`) && l.includes('no doer serves a tier above standard up to the doer ceiling premium (the doers serve cheap, standard)') && l.includes('tier.escalation_at_ceiling')),
            JSON.stringify(scenario.logs.filter((l) => l.includes('[tier-escalation]'))));
        assert.equal(scenario.logs.filter((l) => l.includes(`bead ${id} escalated`)).length, 0, 'not escalated');
        // The redo runs on A at standard, requesting standard (no fallback).
        assert.deepEqual(doers, [{ title: S1, member: 'A', model: 'standard' }, { title: S1, member: 'A', model: 'standard' }]);
        assert.equal(scenario.logs.filter((l) => /role=doer.*requested_tier=premium/.test(l)).length, 0, 'no premium request');
    });
});

test('mock sprint: tierFallback=fail -- a bead re-tiered to premium during a cycle is caught before the next Develop round, not dispatched', async () => {
    resetSyncMemo();
    await withScenarioMarkers('tier eligibility per-round check', async () => {
        const ids = {};
        const scenario = await runDevelopLoopScenario('elig-per-round', {
            members: ['orch', 'A'],
            roleMap: { doer: ['A'] },
            taskSpecs: [{ title: C1 }, { title: C2 }],
            tierOverrides: { ...NO_CAP, tierFallback: 'fail' },
            callToolFactory: tiersCallTool({ orch: null, A: A_CS }),
            memberBusyLock: true,
            beforeSprint: async ({ runCmd: rc, tempDir: td, tasks }) => {
                ids.first = tasks.find((t) => t.title === C1).id;
                ids.second = tasks.find((t) => t.title === C2).id;
                await rc(`bd update ${ids.first} --set-metadata streak=lane-0 --set-metadata streakOrder=1 --set-metadata model=cheap`, td);
                await rc(`bd update ${ids.second} --set-metadata streak=lane-1 --set-metadata streakOrder=1 --set-metadata model=cheap`, td);
                // The second bead waits for the first: it is ready only in round 2.
                await rc(`bd dep add ${ids.second} ${ids.first}`, td);
            },
            doerHandler: closeAll,
            // Round 1's review re-tiers the waiting bead to premium (as a
            // re-plan could), then approves.
            reviewerHandler: async ({ runCmd: rc, tempDir: td }) => {
                await rc(`bd update ${ids.second} --set-metadata model=premium`, td);
                return approve();
            },
        });
        assert.deepEqual(scenario.memberOverlaps, []);
        assert.ok(scenario.error, 'the sprint stops');
        assert.equal(scenario.error.code, 'TIER_ELIGIBILITY');
        assert.ok(scenario.error.message.includes(`premium (${ids.second})`), scenario.error.message);
        const doerBeads = scenario.dispatched.filter((d) => d.agent === 'doer').flatMap((d) => assignedIds(d.prompt));
        assert.deepEqual(doerBeads, [ids.first], 'the premium bead was never dispatched');
    });
});

test('mock sprint: doers {cheap} + {premium}, tierFallback=fail, a reviewer-rejected cheap bead -- the redo jumps the gap to premium, the sprint finishes', async () => {
    resetSyncMemo();
    await withScenarioMarkers('tier eligibility escalation gap', async () => {
        let reviews = 0;
        const { scenario, doers, ids } = await tierScenario('elig-escalation-gap', [{ title: C1, model: 'cheap' }], {
            members: ['orch', 'A', 'B'], roleMap: { doer: ['A', 'B'] }, declared: { orch: null, A: { cheap: 'model-a-cheap' }, B: B_P },
            tierOverrides: { ...NO_CAP, tierFallback: 'fail' },
            reviewerFor: (beadIds) => async () => {
                reviews += 1;
                const id = beadIds[C1];
                if (reviews === 1) return report({ verdict: 'CHANGES_NEEDED', notes: `Redo ${id}.`, reopenIds: [id], newTasks: [] });
                return approve();
            },
        });
        assert.equal(scenario.error, null, scenario.error && scenario.error.message);
        const id = ids[C1];
        assert.equal(scenario.logs.filter((l) => l.includes(`[tier-escalation] bead ${id} escalated cheap -> premium`)).length, 1,
            JSON.stringify(scenario.logs.filter((l) => l.includes('[tier-escalation]'))));
        // First run on A at cheap, the redo on B at premium.
        assert.deepEqual(doers, [{ title: C1, member: 'A', model: 'cheap' }, { title: C1, member: 'B', model: 'premium' }]);
        assert.equal(scenario.finalBeadsById.get(id).metadata.tierEscalatedTo, 'premium');
    });
});
