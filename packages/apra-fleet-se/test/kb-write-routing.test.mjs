import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { createKbWorkClient } from '../fleet-sprint/kb.mjs';
import { MemberCallError } from '../fleet-sprint/member-call.mjs';
import { fakeMaintainerSelector } from './helpers/kb-maintainer-fakes.mjs';

// =============================================================================
// KB write routing (createKbWorkClient): every KB write for a repository is
// queued per repository and applied in that repository's kb_maintainer's
// MEMBER session, after a G-pull on the maintainer, never while the
// maintainer is mid-dispatch, and never lost when the maintainer is
// unreachable. Unit level, with an injected memberCall and a fake G-pull; the
// mock-sprint test through runner.js lives in mock-sprint-kb-write-routing.
// =============================================================================

const REPO_A = 'github.com/org/repo-a';
const REPO_B = 'github.com/org/repo-b';
const MAINT_A = Object.freeze({ id: 'id-maint-a', name: 'maint-a', type: 'remote' });
const MAINT_B = Object.freeze({ id: 'id-maint-b', name: 'maint-b', type: 'remote' });

const CAPTURE = Object.freeze({
    type: 'knowledge',
    title: 'The widget cache is keyed per tenant',
    summary: 'WidgetCache.get keys every entry by tenant id, so tenants never share a hit.',
    content: 'src/widget-cache.ts builds its key as `${tenant}:${id}`; a cross-tenant read always misses.',
    source_files: ['src/widget-cache.ts'],
});
const capture = (title) => ({ ...CAPTURE, title });
const REASON = 'Verified against src/widget-cache.ts:42 and the tenant isolation test.';

function selector() {
    return fakeMaintainerSelector({
        repoOf: { 'doer-a': REPO_A, 'maint-a': REPO_A, 'doer-b': REPO_B, 'maint-b': REPO_B },
        maintainerOf: { [REPO_A]: MAINT_A, [REPO_B]: MAINT_B },
        nonRepo: ['scratch'],
    });
}

/** A recording harness: one ordered event list across G-pulls and member calls. */
function harness({ memberCall, gPull, maintainers = selector() } = {}) {
    const events = [];
    const logs = [];
    let offered = [];
    const client = createKbWorkClient({
        maintainers,
        memberCall: async (member, tool, args) => {
            if (tool === 'kb_query') return { l1_results: offered.map((id) => ({ id })) };
            events.push({ type: 'call', member: member.name, tool, args });
            return memberCall ? memberCall(member, tool, args) : {};
        },
        gPull: async (name) => {
            events.push({ type: 'gpull', member: name });
            if (gPull) await gPull(name);
        },
        log: (m) => logs.push(m),
    });
    const calls = () => events.filter((e) => e.type === 'call');
    // Offer candidate ids as a review dispatch does, then drop the bookkeeping
    // kb_query so the test asserts only what apply() writes.
    const offer = async (member, ids) => {
        offered = ids;
        await client.promotionCandidates(member);
        offered = [];
        events.length = 0;
        logs.length = 0;
    };
    const shape = () => events.map((e) => (e.type === 'gpull' ? `gpull:${e.member}` : `${e.tool}@${e.member}`));
    return { client, events, logs, calls, shape, offer };
}

describe('KB write routing: the queue and the maintainer session', () => {
    test("a doer's capture is applied in the maintainer's session, not the producing member's", async () => {
        const h = harness();
        const out = await h.client.apply('doer', { id: 'id-doer-a', name: 'doer-a', type: 'remote' }, { kb_captures: [CAPTURE] });
        assert.equal(out.captured, 1);
        assert.deepEqual(h.shape(), ['gpull:maint-a', 'kb_capture@maint-a']);
        assert.equal(h.calls()[0].args.title, CAPTURE.title);
        assert.equal(h.client.pendingCount(), 0);
    });

    test('only a real promotion to CONFIRMED is counted and queued for the bible; no-ops are logged', async () => {
        const results = {
            p1: { id: 'p1', previous_confidence: 'INFERRED', new_confidence: 'CONFIRMED' },
            p2: { id: 'p2', previous_confidence: 'INFERRED', new_confidence: 'INFERRED' },
            p3: { id: 'p3', previous_confidence: 'CONFIRMED', new_confidence: 'CONFIRMED' },
            p4: { id: 'p4', previous_confidence: 'UNVERIFIED', new_confidence: 'INFERRED' },
            p5: 'not json',
        };
        const h = harness({ memberCall: (m, tool, args) => (tool === 'kb_promote' ? results[args.id] : {}) });
        await h.offer('doer-a', ['p1', 'p2', 'p3', 'p4', 'p5']);
        const out = await h.client.apply('reviewer', 'doer-a', {
            kb_captures: [capture('claim alongside promotions')],
            kb_promotions: ['p1', 'p2', 'p3', 'p4', 'p5'].map((id) => ({ id, reason: REASON })),
        });
        assert.equal(out.promoted, 1);
        assert.equal(out.captured, 1, 'other ops in the batch still apply');
        assert.equal(h.calls().filter((c) => c.tool === 'kb_promote').length, 5);
        for (const [id, from, to] of [['p2', 'INFERRED', 'INFERRED'], ['p3', 'CONFIRMED', 'CONFIRMED'], ['p4', 'UNVERIFIED', 'INFERRED']]) {
            const why = id === 'p2' ? ' -- the KB kept the tier and gave no reason' : '';
            assert.ok(h.logs.includes(`[kb-work] kb_promote: ${id} not promoted (${from} -> ${to})${why}`), JSON.stringify(h.logs));
        }
        assert.ok(h.logs.some((l) => l.startsWith('[kb-work] kb_promote: p5 not promoted')), JSON.stringify(h.logs));
        assert.equal(h.logs.filter((l) => l.includes('not promoted')).length, 4);
    });

    test('a deferred promote reply is counted as deferred: not promoted, not a confirmation, not retried', async () => {
        const results = {
            d1: { id: 'd1', previous_confidence: 'INFERRED', new_confidence: 'INFERRED', deferred: true, deferred_reason: 'awaiting a governance decision' },
            d2: { id: 'd2', previous_confidence: 'INFERRED', new_confidence: 'INFERRED', deferred: true },
            c1: { id: 'c1', previous_confidence: 'INFERRED', new_confidence: 'CONFIRMED' },
            n1: { id: 'n1', previous_confidence: 'INFERRED', new_confidence: 'INFERRED' },
        };
        const h = harness({ memberCall: (m, tool, args) => (tool === 'kb_promote' ? results[args.id] : {}) });
        await h.offer('doer-a', ['d1', 'd2', 'c1', 'n1']);
        const out = await h.client.apply('reviewer', 'doer-a', {
            kb_promotions: ['d1', 'd2', 'c1', 'n1'].map((id) => ({ id, reason: REASON })),
        });
        assert.equal(out.deferred, 2);
        assert.equal((await h.client.flushAll()).deferred, undefined, 'the key exists only when a reply was deferred');
        assert.equal(out.promoted, 1, 'only the ordinary CONFIRMED reply is a promotion');
        assert.deepEqual(h.client.pendingConfirmations(REPO_A), ['c1'], 'a deferred promote is never queued for the bible');
        assert.equal(h.calls().filter((c) => c.tool === 'kb_promote').length, 4, 'no retry');
        assert.ok(h.logs.includes('[kb-work] kb_promote: d1 deferred by the KB server (awaiting a governance decision) (INFERRED -> INFERRED); not counted as promoted'), JSON.stringify(h.logs));
        assert.ok(h.logs.some((l) => l.startsWith('[kb-work] kb_promote: d2 deferred by the KB server (INFERRED')), JSON.stringify(h.logs));
        assert.ok(!h.logs.some((l) => l.includes('d1 not promoted') || l.includes('d2 not promoted')));
        assert.ok(h.logs.includes('[kb-work] kb_promote: n1 not promoted (INFERRED -> INFERRED) -- the KB kept the tier and gave no reason'), JSON.stringify(h.logs));
        assert.ok(h.logs.some((l) => l.includes('promoted 1') && l.includes('deferred 2')), JSON.stringify(h.logs));
    });

    test('a discard the KB server did not confirm is logged and not counted', async () => {
        const h = harness({
            memberCall: (m, tool, args) => (tool === 'kb_invalidate'
                ? { discarded: [], not_found: [], already_discarded: [], unconfirmed: args.ids, server_invalidated: 0 }
                : {}),
        });
        await h.offer('doer-a', ['x1']);
        const out = await h.client.apply('reviewer', 'doer-a', { kb_discards: [{ id: 'x1', reason: REASON }] });
        assert.equal(out.discarded, 0);
        assert.ok(h.logs.some((l) => l.includes('did not confirm discarding x1')), JSON.stringify(h.logs));
    });

    test('a bare member name routes the same way as a member record', async () => {
        const h = harness();
        await h.client.apply('doer', 'doer-a', { kb_captures: [CAPTURE] });
        assert.deepEqual(h.shape(), ['gpull:maint-a', 'kb_capture@maint-a']);
    });

    test('writes are queued per repository: each repository goes to its own maintainer after its own G-pull', async () => {
        const h = harness();
        await h.client.apply('doer', 'doer-a', { kb_captures: [capture('first claim about repo a')] });
        await h.client.apply('doer', 'doer-b', { kb_captures: [capture('first claim about repo b')] });
        assert.deepEqual(h.shape(), ['gpull:maint-a', 'kb_capture@maint-a', 'gpull:maint-b', 'kb_capture@maint-b']);
    });

    test('a G-pull precedes EVERY batch, and a batch carries captures and promotions together', async () => {
        const h = harness();
        await h.offer('doer-a', ['entry-1']);
        await h.client.apply('reviewer', 'doer-a', {
            kb_captures: [capture('claim one'), capture('claim two')],
            kb_promotions: [{ id: 'entry-1', reason: REASON }],
        });
        await h.client.apply('doer', 'doer-a', { kb_captures: [capture('claim three')] });
        assert.deepEqual(h.shape(), [
            'gpull:maint-a', 'kb_capture@maint-a', 'kb_capture@maint-a', 'kb_promote@maint-a',
            'gpull:maint-a', 'kb_capture@maint-a',
        ]);
        assert.deepEqual(h.calls()[2].args, { id: 'entry-1', reason: REASON });
    });

    test('no write is made without a maintainer selection -- dropped with a WARN, never sent to the producer', async () => {
        const h = harness({ maintainers: null });
        const out = await h.client.apply('doer', 'doer-a', { kb_captures: [CAPTURE] });
        assert.equal(out.captured, 0);
        assert.deepEqual(h.events, []);
        assert.ok(h.logs.some((l) => /^\[kb-work\] WARN: no kb_maintainer for member 'doer-a' \(doer\)/.test(l)), JSON.stringify(h.logs));
    });

    test('a capture from a member whose work folder is not a repository is dropped with a WARN', async () => {
        const h = harness();
        const out = await h.client.apply('doer', 'scratch', { kb_captures: [CAPTURE] });
        assert.equal(out.captured, 0);
        assert.deepEqual(h.events, [], 'no G-pull and no kb_* call for a non-repository member');
        assert.ok(h.logs.includes("[kb-work] WARN: member 'scratch' (doer): work folder is not a repository -- 1 capture(s) dropped"), JSON.stringify(h.logs));
        assert.equal(h.client.pendingCount(), 0, 'dropped, not queued');
    });

    test('a tool-level rejection is logged and consumed, not re-queued', async () => {
        const h = harness({
            memberCall: async (m, tool, args) => (args.title === 'rejected claim'
                ? { isError: true, content: [{ type: 'text', text: 'an entry must cite at least one source file' }] }
                : {}),
        });
        const out = await h.client.apply('doer', 'doer-a', { kb_captures: [capture('rejected claim'), capture('accepted claim')] });
        assert.equal(out.captured, 1);
        assert.equal(h.client.pendingCount(), 0);
        assert.ok(h.logs.some((l) => l === '[kb-work] kb_capture rejected for "rejected claim" (non-fatal): an entry must cite at least one source file'), JSON.stringify(h.logs));
    });
});

describe('KB write routing: busy maintainer', () => {
    test('writes for a maintainer that is mid-dispatch stay queued and are applied when its dispatch ends', async () => {
        const h = harness();
        await h.client.dispatchStarted('maint-a');
        const out = await h.client.apply('doer', 'doer-a', { kb_captures: [CAPTURE] });
        assert.equal(out.captured, 0);
        assert.deepEqual(h.events, [], 'no G-pull and no write while the maintainer is mid-dispatch');
        assert.equal(h.client.pendingCount(REPO_A), 1);
        assert.ok(h.logs.some((l) => l.startsWith("[kb-work] maintainer 'maint-a' is mid-dispatch -- 1 KB write(s)")), JSON.stringify(h.logs));

        await h.client.dispatchEnded('maint-a');
        assert.deepEqual(h.shape(), ['gpull:maint-a', 'kb_capture@maint-a']);
        assert.equal(h.client.pendingCount(), 0);
    });

    test('nested dispatch brackets: the queue waits for the LAST one to end', async () => {
        const h = harness();
        await h.client.dispatchStarted('maint-a'); // the sync bracket
        await h.client.dispatchStarted('maint-a'); // the agent() call inside it
        await h.client.apply('doer', 'doer-a', { kb_captures: [CAPTURE] });
        await h.client.dispatchEnded('maint-a');
        assert.deepEqual(h.events, [], 'still inside the outer bracket');
        await h.client.dispatchEnded('maint-a');
        assert.deepEqual(h.shape(), ['gpull:maint-a', 'kb_capture@maint-a']);
    });

    test("another member's dispatch does not hold a repository's writes", async () => {
        const h = harness();
        await h.client.dispatchStarted('doer-a');
        await h.client.apply('doer', 'doer-b', { kb_captures: [CAPTURE] });
        assert.deepEqual(h.shape(), ['gpull:maint-b', 'kb_capture@maint-b']);
    });

    test('a dispatch that starts mid-batch stops the batch: no write begins during it', async () => {
        let h;
        h = harness({
            memberCall: async (m, tool, args) => {
                // The maintainer's next dispatch opens while the first write is in flight.
                if (args.title === 'first claim') await h.client.dispatchStarted('maint-a');
                return {};
            },
        });
        const out = await h.client.apply('doer', 'doer-a', { kb_captures: [capture('first claim'), capture('second claim')] });
        assert.equal(out.captured, 1);
        assert.deepEqual(h.shape(), ['gpull:maint-a', 'kb_capture@maint-a']);
        assert.equal(h.client.pendingCount(REPO_A), 1);
        await h.client.dispatchEnded('maint-a');
        assert.deepEqual(h.shape(), ['gpull:maint-a', 'kb_capture@maint-a', 'gpull:maint-a', 'kb_capture@maint-a']);
        assert.equal(h.calls()[1].args.title, 'second claim');
    });

    test('dispatchStarted waits out a write already in flight to the maintainer', async () => {
        let release;
        const gate = new Promise((r) => { release = r; });
        const order = [];
        const h = harness({ memberCall: async () => { await gate; order.push('write-done'); return {}; } });
        const applying = h.client.apply('doer', 'doer-a', { kb_captures: [CAPTURE] });
        await new Promise((r) => setImmediate(r));
        const starting = h.client.dispatchStarted('maint-a').then(() => order.push('dispatch-start'));
        await new Promise((r) => setImmediate(r));
        assert.deepEqual(order, [], 'the dispatch must not start while the write is in flight');
        release();
        await Promise.all([applying, starting]);
        assert.deepEqual(order, ['write-done', 'dispatch-start']);
    });

    test('dispatchStarted waits out a queue G-pull already in flight to the maintainer', async () => {
        let release;
        const gate = new Promise((r) => { release = r; });
        const order = [];
        const h = harness({ gPull: async () => { await gate; order.push('gpull-done'); } });
        const applying = h.client.apply('doer', 'doer-a', { kb_captures: [CAPTURE] });
        await new Promise((r) => setImmediate(r));
        const starting = h.client.dispatchStarted('maint-a').then(() => order.push('dispatch-start'));
        await new Promise((r) => setImmediate(r));
        assert.deepEqual(order, [], 'the dispatch must not start while the queue G-pull is in flight');
        release();
        await Promise.all([applying, starting]);
        assert.deepEqual(order, ['gpull-done', 'dispatch-start']);
        assert.equal(h.calls().length, 0, 'no write lands once the dispatch has started');
        assert.equal(h.client.pendingCount(REPO_A), 1);
    });
});

describe('KB write routing: unreachable maintainer', () => {
    test('a failing G-pull keeps the batch queued with a WARN; the next flush applies it', async () => {
        let down = true;
        const h = harness({ gPull: async () => { if (down) throw new Error('ssh: connect to host maint-a: Connection refused'); } });
        const out = await h.client.apply('doer', 'doer-a', { kb_captures: [CAPTURE] });
        assert.equal(out.captured, 0);
        assert.equal(h.calls().length, 0, 'no write without a successful G-pull');
        assert.equal(h.client.pendingCount(REPO_A), 1);
        assert.ok(h.logs.some((l) => /^\[kb-work\] WARN: G-pull on maintainer 'maint-a' failed \(ssh: connect to host maint-a: Connection refused\) -- maintainer unreachable; 1 KB write\(s\) for github\.com\/org\/repo-a stay queued$/.test(l)), JSON.stringify(h.logs));

        down = false;
        const later = await h.client.flushAll();
        assert.equal(later.captured, 1);
        assert.equal(h.client.pendingCount(), 0);
        assert.deepEqual(h.shape(), ['gpull:maint-a', 'gpull:maint-a', 'kb_capture@maint-a']);
    });

    test('a maintainer lost mid-batch keeps the unapplied writes queued, in order, with a WARN', async () => {
        let down = false;
        let tripped = false;
        const h = harness({
            memberCall: async (m, tool, args) => {
                if (!tripped && args.title === 'second claim') { tripped = true; down = true; }
                if (down) {
                    const err = new Error(`member ${m.name} unreachable`);
                    err.code = 'E-CONNECT';
                    throw err;
                }
                return {};
            },
        });
        const out = await h.client.apply('doer', 'doer-a', { kb_captures: [capture('first claim'), capture('second claim'), capture('third claim')] });
        assert.equal(out.captured, 1);
        assert.equal(h.client.pendingCount(REPO_A), 2, 'nothing is lost');
        assert.ok(h.logs.some((l) => l.startsWith("[kb-work] WARN: maintainer 'maint-a' unreachable during kb_capture for \"second claim\"") && l.endsWith('2 KB write(s) for github.com/org/repo-a stay queued')), JSON.stringify(h.logs));

        h.client.warnPending();
        assert.ok(h.logs.some((l) => l.startsWith('[kb-work] WARN: 2 KB write(s) for github.com/org/repo-a are still queued (maintainer busy or unreachable, or KB server unreachable or its token refused) -- not applied: kb_capture "second claim", kb_capture "third claim"')), JSON.stringify(h.logs));

        down = false;
        const before = h.calls().length;
        const later = await h.client.flushAll();
        assert.equal(later.captured, 2);
        assert.deepEqual(h.calls().slice(before).map((c) => c.args.title), ['second claim', 'third claim']);
    });
});

// The http KB provider queues nothing: a write to a KB server that cannot be
// reached fails with E-KB-HTTP-UNREACHABLE (retryable), and the engine owns
// the retry -- it keeps that write, and the rest of the batch, queued and
// applies them on the next flush.
describe('KB write routing: KB server unreachable (E-KB-HTTP-UNREACHABLE)', () => {
    const UNREACHABLE_TEXT = 'E-KB-HTTP-UNREACHABLE: POST /api/kb/capture: the KB server at http://127.0.0.1:7878 is unreachable '
        + '(connect ECONNREFUSED 127.0.0.1:7878); nothing was read or written, and no local store or bible is used instead.';

    for (const [shape, fail] of [
        ['a resolved isError result', () => ({ isError: true, content: [{ type: 'text', text: UNREACHABLE_TEXT }] })],
        ['a thrown E-TOOL error', () => { throw new MemberCallError('E-TOOL', UNREACHABLE_TEXT, { tool: 'kb_capture' }); }],
    ]) {
        test(`${shape} keeps that write and the rest queued, in order; the next flush applies them`, async () => {
            let serverDown = false;
            let tripped = false;
            const h = harness({
                memberCall: async (m, tool, args) => {
                    if (!tripped && args.title === 'second claim') { tripped = true; serverDown = true; }
                    return serverDown ? fail() : {};
                },
            });
            const out = await h.client.apply('doer', 'doer-a', { kb_captures: [capture('first claim'), capture('second claim'), capture('third claim')] });
            assert.equal(out.captured, 1);
            assert.equal(h.client.pendingCount(REPO_A), 2, 'the failed write and the one behind it stay queued');
            assert.ok(h.logs.some((l) => l.startsWith("[kb-work] WARN: KB server unreachable during kb_capture for \"second claim\" on maintainer 'maint-a'")
                && l.endsWith('2 KB write(s) for github.com/org/repo-a stay queued')), JSON.stringify(h.logs));
            assert.ok(!h.logs.some((l) => /non-fatal/.test(l)), 'not consumed as a rejection');

            serverDown = false;
            const before = h.calls().length;
            const later = await h.client.flushAll();
            assert.equal(later.captured, 2);
            assert.equal(h.client.pendingCount(), 0);
            assert.deepEqual(h.calls().slice(before).map((c) => c.args.title), ['second claim', 'third claim']);
        });
    }

    test('E-KB-HTTP-SERVER-ERROR (the write may have landed) is consumed, not re-queued', async () => {
        const h = harness({
            memberCall: async (m, tool, args) => (args.title === 'maybe stored'
                ? { isError: true, content: [{ type: 'text', text: 'E-KB-HTTP-SERVER-ERROR: POST /api/kb/capture: the KB server at http://127.0.0.1:7878 answered HTTP 502: Bad gateway' }] }
                : {}),
        });
        const out = await h.client.apply('doer', 'doer-a', { kb_captures: [capture('maybe stored'), capture('next claim')] });
        assert.equal(out.captured, 1);
        assert.equal(h.client.pendingCount(), 0);
        assert.ok(h.logs.some((l) => l.startsWith('[kb-work] kb_capture rejected for "maybe stored" (non-fatal): E-KB-HTTP-SERVER-ERROR')), JSON.stringify(h.logs));
    });
});

// A named secret that expires mid-sprint: the server never handled the write,
// and the identical write succeeds once the secret is fixed, so the engine
// keeps it queued exactly as for an unreachable server.
describe('KB write routing: KB server token refused (E-KB-HTTP-AUTH)', () => {
    const AUTH_TEXT = 'E-KB-HTTP-AUTH: the KB server rejected the token from fleet secret "kb-token" (HTTP 401), also on one retry after re-reading the secret. '
        + 'Remediation: apra-fleet secret --set kb-token (the next KB call uses the new value; no restart needed)';
    // A literal token stored in the KB config, answered 401: same code, no secret named.
    const LITERAL_AUTH_TEXT = 'E-KB-HTTP-AUTH: the KB server rejected the literal token stored in the KB config (HTTP 401). '
        + 'Remediation: run kb_setup again with a token the KB server accepts, which replaces the token stored in the KB config (the next KB call uses it)';

    for (const [shape, fail] of [
        ['a resolved isError result', () => ({ isError: true, content: [{ type: 'text', text: AUTH_TEXT }] })],
        ['a thrown E-TOOL error', () => { throw new MemberCallError('E-TOOL', AUTH_TEXT, { tool: 'kb_capture' }); }],
        ['a literal-token isError result', () => ({ isError: true, content: [{ type: 'text', text: LITERAL_AUTH_TEXT }] })],
    ]) {
        test(`${shape} keeps that write and the rest queued, in order; the next flush applies them`, async () => {
            let expired = false;
            let tripped = false;
            const h = harness({
                memberCall: async (m, tool, args) => {
                    if (!tripped && args.title === 'second claim') { tripped = true; expired = true; }
                    return expired ? fail() : {};
                },
            });
            const out = await h.client.apply('doer', 'doer-a', { kb_captures: [capture('first claim'), capture('second claim'), capture('third claim')] });
            assert.equal(out.captured, 1);
            assert.equal(h.client.pendingCount(REPO_A), 2, 'the refused write and the one behind it stay queued');
            assert.ok(h.logs.some((l) => l.startsWith("[kb-work] WARN: KB server token refused during kb_capture for \"second claim\" on maintainer 'maint-a'")
                && l.endsWith('2 KB write(s) for github.com/org/repo-a stay queued')), JSON.stringify(h.logs));
            assert.ok(!h.logs.some((l) => /non-fatal/.test(l)), 'not consumed as a rejection');

            expired = false;
            const before = h.calls().length;
            const later = await h.client.flushAll();
            assert.equal(later.captured, 2);
            assert.equal(h.client.pendingCount(), 0);
            assert.deepEqual(h.calls().slice(before).map((c) => c.args.title), ['second claim', 'third claim']);
        });
    }
});
