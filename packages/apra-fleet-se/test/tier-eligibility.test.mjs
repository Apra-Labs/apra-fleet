import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
    servedTiers, fallbackTier, parseMemberModelTiers, buildTierRouting, formatUnservedRefusal, formatDoerTierRefusal,
} from '../fleet-sprint/tier-eligibility.mjs';
import { resolveTierPolicy } from '../fleet-sprint/tier-policy.mjs';
import { assignDoerWorklists } from '../fleet-sprint/worklists.mjs';
import { plannedDoerTiers } from '../fleet-sprint/phases/develop.mjs';
import { normalizeTierToken } from '../fleet-sprint/newtask-text.mjs';
import { createDispatchAccounting, formatTierSummary } from '../fleet-sprint/dispatch-accounting.mjs';

// Pure units for tier-eligible members (tier-eligibility.mjs), the
// eligibility-aware doer packing (worklists.mjs assignDoerWorklists) and the
// fallback accounting (dispatch-accounting.mjs). End-to-end runs live in
// mock-sprint-tier-eligibility.test.mjs.

const A_CS = { cheap: 'model-a-cheap', standard: 'model-a-std' };
const B_P = { premium: 'model-b-prem' };

test('servedTiers: the declared keys; no map (or an empty one) serves every tier', () => {
    assert.deepEqual(servedTiers(null), ['cheap', 'standard', 'premium']);
    assert.deepEqual(servedTiers({}), ['cheap', 'standard', 'premium']);
    assert.deepEqual(servedTiers(A_CS), ['cheap', 'standard']);
    assert.deepEqual(servedTiers({ premium: 'x', standard: '' }), ['premium']);
});

test('fallbackTier: up prefers the nearest higher tier, down the nearest lower; each uses the other direction when its own is empty', () => {
    assert.equal(fallbackTier('standard', ['cheap', 'premium'], 'up'), 'premium');
    assert.equal(fallbackTier('standard', ['cheap', 'premium'], 'down'), 'cheap');
    assert.equal(fallbackTier('premium', ['cheap', 'standard'], 'up'), 'standard', 'no higher tier: up uses the nearest lower');
    assert.equal(fallbackTier('cheap', ['premium'], 'down'), 'premium', 'no lower tier: down uses the nearest higher');
    assert.equal(fallbackTier('cheap', ['standard', 'premium'], 'up'), 'standard', 'nearest, not highest');
    assert.equal(fallbackTier('premium', ['cheap', 'standard'], 'down'), 'standard', 'nearest, not lowest');
    assert.equal(fallbackTier('premium', ['cheap'], 'fail'), null);
    assert.equal(fallbackTier('cheap', ['cheap'], 'fail'), 'cheap');
    assert.equal(fallbackTier('model-x', ['premium'], 'up'), 'model-x', 'a literal model id passes through');
    assert.equal(fallbackTier(undefined, ['premium'], 'up'), undefined);
});

test('parseMemberModelTiers: list_members json -> name -> declared map; unparseable is an error, not an empty map', () => {
    const ok = parseMemberModelTiers({ content: [{ text: JSON.stringify({ members: [{ name: 'A', modelTiers: A_CS }, { name: 'B', modelTiers: null }] }) }] });
    assert.equal(ok.ok, true);
    assert.deepEqual(ok.tiers.get('A'), A_CS);
    assert.equal(ok.tiers.get('B'), null);
    assert.equal(parseMemberModelTiers({ content: [{ text: '[OK] mock list_members' }] }).ok, false);
});

const routing = (declared, roleMembers, overrides = {}, preset = 'balanced') => buildTierRouting({
    policy: resolveTierPolicy(preset, overrides),
    membersForRole: (role) => roleMembers[role] || roleMembers.default,
    memberTiers: new Map(Object.entries(declared)),
});

test('buildTierRouting: no member declares tiers -> inactive, no warnings, every request passes through', () => {
    const r = routing({ A: null, B: null }, { doer: ['A', 'B'], default: ['A'] });
    assert.equal(r.active, false);
    assert.deepEqual(r.warnings, []);
    assert.deepEqual(r.unserved, []);
    for (const t of ['cheap', 'standard', 'premium']) assert.equal(r.effectiveTier('A', t), t);
});

test('buildTierRouting: full 3-key maps (one model in every key, the shape upgraded members store) -> inactive, nothing rewritten, no doer check', () => {
    const SAME = { cheap: 'model-x', standard: 'model-x', premium: 'model-x' };
    const MIXED = { cheap: 'model-c', standard: 'model-s', premium: 'model-p' };
    for (const fallback of ['up', 'down', 'fail']) {
        const r = routing({ A: SAME, B: MIXED, O: SAME }, { doer: ['A', 'B'], default: ['O'] }, { tierFallback: fallback });
        assert.equal(r.active, false, `fallback=${fallback}`);
        assert.deepEqual(r.warnings, []);
        assert.deepEqual(r.unserved, []);
        for (const m of ['A', 'B', 'O']) assert.deepEqual(r.served(m), ['cheap', 'standard', 'premium']);
        for (const t of ['cheap', 'standard', 'premium']) {
            assert.equal(r.effectiveTier('A', t), t);
            assert.equal(r.roleEffectiveTier('doer', t), t);
            assert.equal(r.unservedDispatchWarning('A', t, 'doer'), null);
        }
        assert.deepEqual(r.checkDoerTiers([{ id: 'b1', tier: 'cheap' }, { id: 'b2', tier: 'premium' }]), { warnings: [], unserved: [] });
    }
});

test('unservedDispatchWarning: under fail only, a dispatch the routing checks did not cover that its member does not serve gets a WARN', () => {
    const fail = routing({ A: A_CS, O: null }, { doer: ['A'], default: ['O'] }, { tierFallback: 'fail' });
    assert.equal(fail.unservedDispatchWarning('A', 'standard', 'doer'), null, 'served tier');
    assert.equal(fail.unservedDispatchWarning('O', 'premium', 'reviewer'), null, 'a member with no map serves every tier');
    assert.equal(fail.unservedDispatchWarning('A', 'opus', 'doer'), null, 'a literal model id is not a tier');
    assert.equal(
        fail.unservedDispatchWarning('A', 'premium', 'doer'),
        "[tier-routing] WARN: doer on member 'A' asks for tier 'premium', which it does not serve (serves cheap, standard); tierFallback=fail does not cover this dispatch, so the member runs its nearest served tier.",
    );
    const up = routing({ A: A_CS, O: null }, { doer: ['A'], default: ['O'] }, { tierFallback: 'up' });
    assert.equal(up.unservedDispatchWarning('A', 'premium', 'doer'), null, 'up/down rewrite the tier instead (effectiveTier)');
});

test('buildTierRouting: doers A {cheap,standard} + B {premium} together serve every tier -- no fallback; per member the served tier runs', () => {
    const r = routing({ A: A_CS, B: B_P, O: null }, { doer: ['A', 'B'], default: ['O'] });
    assert.equal(r.active, true);
    assert.deepEqual(r.warnings, []);
    for (const t of ['cheap', 'standard', 'premium']) assert.equal(r.roleEffectiveTier('doer', t), t);
    assert.equal(r.effectiveTier('B', 'premium'), 'premium');
    assert.equal(r.effectiveTier('A', 'cheap'), 'cheap');
});

test('checkDoerTiers: only A {cheap,standard} -- no launch WARN; a premium bead in the plan runs at standard under up with one WARN', () => {
    const r = routing({ A: A_CS, O: null }, { doer: ['A'], default: ['O'] }, { tierFallback: 'up' });
    assert.equal(r.active, true, 'a doer serving fewer tiers activates routing');
    assert.deepEqual(r.warnings, [], 'doer tiers are not checked at launch');
    assert.deepEqual(r.checkDoerTiers([{ id: 'b1', tier: 'cheap' }, { id: 'b2', tier: 'standard' }]), { warnings: [], unserved: [] }, 'no tier nobody requests');
    const c = r.checkDoerTiers([{ id: 'b1', tier: 'cheap' }, { id: 'b2', tier: 'premium' }]);
    assert.deepEqual(c.warnings, ["[tier-routing] WARN: tier 'premium' is not served by any doer (A); premium streaks will run at 'standard' (tierFallback=up)."]);
    assert.equal(r.roleEffectiveTier('doer', 'premium'), 'standard');
    assert.equal(r.effectiveTier('A', 'premium'), 'standard');
});

test('checkDoerTiers: only B {premium} -- WARNs only for planned tiers under up; fail names each tier, its beads and the doer tiers', () => {
    const up = routing({ B: B_P, O: null }, { doer: ['B'], default: ['O'] });
    assert.equal(up.fallback, 'up', 'up is the default');
    assert.deepEqual(up.checkDoerTiers([{ id: 'b1', tier: 'cheap' }]).warnings, [
        "[tier-routing] WARN: tier 'cheap' is not served by any doer (B); cheap streaks will run at 'premium' (tierFallback=up).",
    ]);
    const fail = routing({ B: B_P, O: null }, { doer: ['B'], default: ['O'] }, { tierFallback: 'fail' });
    assert.deepEqual(fail.unserved, [], 'the launch check covers fixed roles only');
    const c = fail.checkDoerTiers([{ id: 'b1', tier: 'cheap' }, { id: 'b2', tier: 'premium' }, { id: 'b3', tier: 'cheap' }]);
    assert.deepEqual(c.unserved, [{ role: 'doer', tier: 'cheap', beads: ['b1', 'b3'] }]);
    const msg = formatDoerTierRefusal(c.unserved, fail.doerServedSummary());
    assert.match(msg, /tierFallback=fail/);
    assert.match(msg, /cheap \(b1, b3\)/);
    assert.match(msg, /Doers serve: B: premium/);
});

test('buildTierRouting: a non-doer role gets the same rule -- planner member {standard} under balanced (planner premium, streak assignment cheap)', () => {
    const r = routing({ P: { standard: 'model-p' }, O: null }, { doer: ['O'], planner: ['P'], default: ['O'] }, { tierFallback: 'down' });
    assert.ok(r.warnings.includes("[tier-routing] WARN: tier 'premium' is not served by any planner member (P); premium dispatches will run at 'standard' (tierFallback=down)."), JSON.stringify(r.warnings));
    assert.ok(r.warnings.includes("[tier-routing] WARN: tier 'cheap' is not served by any streakAssignment member (P); cheap dispatches will run at 'standard' (tierFallback=down)."), JSON.stringify(r.warnings));
    assert.equal(r.effectiveTier('P', 'premium'), 'standard');
    assert.equal(r.effectiveTier('O', 'premium'), 'premium');
    const fail = routing({ P: { standard: 'model-p' }, O: null }, { doer: ['O'], planner: ['P'], default: ['O'] }, { tierFallback: 'fail' });
    assert.deepEqual(fail.unserved.map((u) => `${u.role}:${u.tier}`).sort(), ['planner:premium', 're-planner:premium', 'streakAssignment:cheap']);
});

const bead = (id, model) => ({ id, title: `Task ${id}`, metadata: { model } });
const tierOf = (s) => s[0].metadata.model;

test('assignDoerWorklists eligibility: streaks pack only onto doers serving their tier, even when the other doer is idle', () => {
    const streaks = [[bead('c1', 'cheap')], [bead('c2', 'cheap')], [bead('s1', 'standard')], [bead('p1', 'premium')]];
    const res = assignDoerWorklists(streaks, 2, {
        tierHomogeneous: true,
        eligibility: { doerServed: [['cheap', 'standard'], ['premium']], streakTier: tierOf },
    });
    const byDoer = { 0: [], 1: [] };
    res.worklists.forEach((wl, i) => byDoer[res.doerOf[i]].push(...wl.flat().map((b) => b.id)));
    // Doer 0 takes one tier group this round (one worklist per doer); the
    // other group it serves waits for the next round, never doer 1.
    assert.deepEqual(byDoer[0].sort(), ['c1', 'c2']);
    assert.deepEqual(byDoer[1], ['p1']);
    assert.deepEqual(res.overflow.map((st) => st[0].id), ['s1']);
    // Without eligibility the same 4 streaks round-robin over both doers.
    const plain = assignDoerWorklists(streaks, 2, { tierHomogeneous: true });
    assert.deepEqual(plain.doerOf, plain.worklists.map((_, i) => i % 2));
});

test('assignDoerWorklists eligibility: a doer never holds two worklists in one round, for mixed-tier inputs', () => {
    const cases = [
        { served: [['cheap', 'standard'], ['premium']], tiers: ['cheap', 'standard', 'premium'] },
        { served: [null, ['premium']], tiers: ['cheap', 'standard'] },
        { served: [['cheap', 'standard'], ['cheap', 'standard'], ['premium']], tiers: ['cheap', 'cheap', 'standard', 'standard', 'premium', 'cheap'] },
        { served: [['cheap'], ['standard', 'premium']], tiers: ['premium', 'standard', 'cheap', 'premium', 'standard'] },
        { served: [null, null], tiers: ['cheap', 'standard', 'premium', 'cheap'] },
    ];
    for (const { served, tiers } of cases) {
        const streaks = tiers.map((t, i) => [bead(`b${i}`, t)]);
        for (const tierHomogeneous of [true, false]) {
            const res = assignDoerWorklists(streaks, served.length, { tierHomogeneous, eligibility: { doerServed: served, streakTier: tierOf } });
            assert.equal(new Set(res.doerOf).size, res.doerOf.length, `duplicate doer in doerOf ${JSON.stringify(res.doerOf)} for ${JSON.stringify({ served, tiers })}`);
            const placed = res.worklists.flat(2).map((b) => b.id);
            const waiting = res.overflow.flat().map((b) => b.id);
            assert.deepEqual([...placed, ...waiting].sort(), streaks.map((st) => st[0].id).sort(), 'every streak is placed or waits');
            res.worklists.forEach((wl, i) => {
                const doerServes = served[res.doerOf[i]];
                for (const b of wl.flat()) assert.ok(!doerServes || doerServes.includes(b.metadata.model), `${b.id} on a doer not serving it`);
            });
            assert.ok(res.worklists.length > 0, 'some work runs every round');
        }
    }
});

test('assignDoerWorklists eligibility: a narrow doer is used before a broad one, so both doers get work in the round', () => {
    // D0 {cheap,standard}, D1 {standard}; the standard streak is more urgent.
    const s = { ...bead('s1', 'standard'), priority: 0 };
    const c = { ...bead('c1', 'cheap'), priority: 2 };
    const res = assignDoerWorklists([[s], [c]], 2, { eligibility: { doerServed: [['cheap', 'standard'], ['standard']], streakTier: tierOf } });
    const onDoer = Object.fromEntries(res.worklists.map((wl, i) => [res.doerOf[i], wl.flat().map((b) => b.id)]));
    assert.deepEqual(onDoer, { 0: ['c1'], 1: ['s1'] });
    assert.deepEqual(res.overflow, []);
});

test('assignDoerWorklists eligibility: a streak whose blocks-dependency sits in another tier group overflows to the next round', () => {
    const p = { id: 'p1', title: 'p1', metadata: { model: 'premium' } };
    const c = { id: 'c1', title: 'c1', metadata: { model: 'cheap' }, dependencies: [{ depends_on_id: 'p1', dependency_type: 'blocks' }] };
    const res = assignDoerWorklists([[p], [c]], 2, {
        eligibility: { doerServed: [['cheap'], ['premium']], streakTier: tierOf },
    });
    assert.deepEqual(res.overflow.map((s) => s[0].id), ['c1']);
    assert.deepEqual(res.worklists.map((wl) => wl.flat().map((b) => b.id)), [['p1']]);
    assert.deepEqual(res.doerOf, [1]);
});

test('dispatch accounting: a fallback logs effective_tier, is not a mismatch, and the summary counts it', async () => {
    const lines = [];
    const store = [];
    const acc = createDispatchAccounting({ log: (m) => lines.push(m), store });
    const run = (requestedTier, effectiveTier, resolvedTier) => acc.around({
        memberName: 'A', role: 'doer', requestedTier, effectiveTier, resolved: () => ({ resolved_tier: resolvedTier, resolved_model: 'm' }),
    }, async () => 'ok');
    await run('premium', 'standard', 'standard');
    await run('premium', 'standard', 'standard');
    await run('cheap', 'cheap', 'cheap');
    await run(undefined, 'premium', 'premium');
    assert.match(lines[0], /requested_tier=premium effective_tier=standard resolved_tier=standard/);
    assert.ok(!lines.some((l) => l.startsWith('[tier] WARN:')), JSON.stringify(lines));
    assert.equal(store[2].tier.fallback, null);
    const summary = formatTierSummary(store);
    assert.ok(summary.includes('- Tier fallbacks: premium->standard 2, standard->premium 1.'), JSON.stringify(summary));
    // No fallback -> no line (the summary is unchanged for runs without tier routing).
    assert.ok(!formatTierSummary([store[2]]).some((l) => l.includes('Tier fallbacks')));
});

test('plannedDoerTiers: a [test] bead rides its lane\'s tier, so a premium-declared test bead in a standard lane needs no premium doer', () => {
    const laneBead = (id, title, model, order) => ({ id, title, metadata: { model, streak: 'lane-1', streakOrder: order } });
    const beads = [laneBead('i1', '[impl] feature', 'standard', 1), laneBead('t1', '[test] feature', 'premium', 2)];
    const policy = resolveTierPolicy('balanced', { tierFallback: 'fail' });
    const planned = plannedDoerTiers({ beads, tierPolicy: policy, escalations: new Map(), normalizeTierToken });
    assert.deepEqual(planned, [{ id: 'i1', tier: 'standard' }, { id: 't1', tier: 'standard' }]);
    const r = routing({ A: A_CS, O: null }, { doer: ['A'], default: ['O'] }, { tierFallback: 'fail' });
    assert.deepEqual(r.checkDoerTiers(planned), { warnings: [], unserved: [] });
    // A lane split by tier still names the premium segment.
    const split = plannedDoerTiers({ beads: [laneBead('i1', '[impl] a', 'standard', 1), laneBead('i2', '[impl] b', 'premium', 2), laneBead('t2', '[test] b', 'cheap', 3)], tierPolicy: policy, escalations: new Map(), normalizeTierToken });
    assert.deepEqual(split, [{ id: 'i1', tier: 'standard' }, { id: 'i2', tier: 'premium' }, { id: 't2', tier: 'premium' }]);
});
