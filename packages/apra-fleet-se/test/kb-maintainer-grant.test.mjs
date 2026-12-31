import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { createKbWorkClient, createKbPrimingClient, KB_MAINTAINER_CALL } from '../fleet-sprint/kb.mjs';
import { selfMaintainer, currentServerListTools, kbCapabilitiesResult } from './helpers/kb-maintainer-fakes.mjs';
import { createMemberCall } from '../fleet-sprint/member-call.mjs';

// =============================================================================
// The kb_maintainer grant: only a member session opened with it is served
// kb_promote (and kb_resolve_contradiction), so every write the engine applies
// AS a repository's kb_maintainer -- the queued capture / promote / discard and
// the review-round kb_bible_commit -- must pass KB_MAINTAINER_CALL as
// memberCall's fourth argument. Ordinary reads (the promotion-candidate
// kb_query) must not: they run in a plain engine member session.
// =============================================================================

const MAINT = { id: 'id-maint', name: 'maint', type: 'local' };
const REASON = 'verified against the merged code in this round';
const BASE = { baseBranch: 'main', baseCommit: 'a'.repeat(40) };

function harness() {
    const calls = [];
    const memberCall = async (member, tool, args, ...rest) => {
        // The bible-commit build gate's read: a current server, not recorded.
        if (tool === 'kb_capabilities') return kbCapabilitiesResult();
        calls.push({ tool, member: member.name, opts: rest[0], arity: 3 + rest.length });
        if (tool === 'kb_query') return { l1_results: [{ id: 'e1' }, { id: 'e2' }] };
        if (tool === 'kb_bible_commit') {
            return { content: [{ text: JSON.stringify({ path: '.fleet/kb-canonical.json', merged: args.ids, skipped: [], entry_count: args.ids.length, committed: true }) }] };
        }
        if (tool === 'kb_promote') return { content: [{ text: JSON.stringify({ id: args.id, previous_confidence: 'INFERRED', new_confidence: 'CONFIRMED' }) }] };
        if (tool === 'kb_capture') return { content: [{ text: JSON.stringify({ id: 'c1', audn_decision: 'add', confidence_clamped: false }) }] };
        if (tool === 'kb_invalidate') return { content: [{ text: JSON.stringify({ discarded: [args.ids[0]], not_found: [], already_discarded: [] }) }] };
        return { content: [{ text: '{}' }] };
    };
    const client = createKbWorkClient({
        memberCall,
        maintainers: selfMaintainer(MAINT, ['maint', 'reviewer-1']),
        gPull: async () => {},
        gPush: async () => {},
        abortRebase: async () => false,
        bibleBase: async () => BASE,
        bibleUnpushed: async () => ({ unpushed: false }),
        log: () => {},
    });
    return { client, calls };
}

describe('kb_maintainer grant on engine KB writes', () => {
    test('KB_MAINTAINER_CALL is the frozen { kbMaintainer: true } option', () => {
        assert.deepEqual(KB_MAINTAINER_CALL, { kbMaintainer: true });
        assert.ok(Object.isFrozen(KB_MAINTAINER_CALL));
    });

    test('promote and the bible commit carry the grant; the candidate kb_query does not', async () => {
        const { client, calls } = harness();
        await client.promotionCandidates('reviewer-1');
        await client.apply('reviewer', 'reviewer-1', { kb_promotions: [{ id: 'e1', reason: REASON }] });
        await client.commitRound('review C1');

        const byTool = (t) => calls.filter((c) => c.tool === t);
        assert.ok(byTool('kb_promote').length === 1, JSON.stringify(calls));
        for (const c of [...byTool('kb_promote'), ...byTool('kb_bible_commit')]) {
            assert.equal(c.member, 'maint');
            assert.deepEqual(c.opts, { kbMaintainer: true }, `${c.tool} must carry the kb_maintainer grant`);
        }
        assert.ok(byTool('kb_bible_commit').length === 1, JSON.stringify(calls));
        for (const c of byTool('kb_query')) {
            assert.equal(c.opts, undefined, 'a read is not made with the maintainer grant');
            assert.equal(c.arity, 3);
        }
    });

    test('queued captures and discards applied on the maintainer carry the grant too', async () => {
        const { client, calls } = harness();
        await client.promotionCandidates('reviewer-1');
        await client.apply('reviewer', 'reviewer-1', {
            kb_captures: [{ type: 'knowledge', title: 'A captured fact here', summary: 'A summary of the captured fact for the test.', content: 'The harness queues this fact on the maintainer and a later flush applies it under the granted write scope, never under the producing member.', source_files: ['src/a.ts'] }],
            kb_discards: [{ id: 'e2', reason: 'superseded by the merged code in this round' }],
        });
        const writes = calls.filter((c) => c.tool === 'kb_capture' || c.tool === 'kb_invalidate');
        assert.deepEqual(writes.map((c) => c.tool).sort(), ['kb_capture', 'kb_invalidate'], JSON.stringify(calls));
        for (const c of writes) assert.deepEqual(c.opts, { kbMaintainer: true }, c.tool);
    });

    // The sprint-start bible import on a repository's kb_maintainer is the
    // trusted seeding path for the kb_import trust anchor: a session without
    // the grant imports only a bible the maintainer side already recorded, so
    // a bible this hub never saw would never land. The prime read itself
    // stays a plain (grant-less) call. Priming runs before anything cleans the
    // maintainer's checkout, so the grant import must name the base branch's
    // remote-tracking ref (never the work tree or HEAD).
    function primingHarness(extra, { maint = MAINT, importResult } = {}) {
        const calls = [];
        const logs = [];
        const memberCall = async (member, tool, args, ...rest) => {
            calls.push({ tool, args, member: member.name, opts: rest[0], arity: 3 + rest.length });
            if (tool === 'kb_session_prime') return { top_entries: [] };
            return importResult ?? { imported: 0, bible_source: args && args.ref };
        };
        const callTool = async (name, args) => (name === 'member_detail'
            ? { id: `id-${args.member_name}`, type: 'local', folder: `/srv/${args.member_name}` }
            : {});
        const priming = createKbPrimingClient({
            callTool, memberCall, members: ['reviewer-1'], listTools: currentServerListTools,
            maintainers: selfMaintainer(maint, ['maint', 'reviewer-1']),
            log: (m) => logs.push(m),
            ...extra,
        });
        return { priming, calls, logs };
    }

    // A REMOTE maintainer runs its own apra-fleet. An older one would drop the
    // unknown `ref` and grant-import its work-tree bible, so the engine imports
    // only when that member's kb_import advertises `ref` (fail closed).
    const REMOTE_MAINT = { id: 'id-rmaint', name: 'maint', type: 'remote' };
    const toolsWith = (props) => ({ tools: [{ name: 'kb_import', inputSchema: { type: 'object', properties: props } }] });

    // A LOCAL maintainer is served by the separately running local apra-fleet
    // server, which can be just as old: it is feature-detected the same way.
    test('remote and local maintainers: imported with ref only when kb_import advertises ref; older or unknown servers are skipped', async () => {
        const cases = [
            { listTools: async () => toolsWith({ path: {}, ref: {} }), expectImport: true },
            // The WARN names WHY: an older server is told apart from a
            // tools/list that could not be read (never "older version" then).
            { listTools: async () => toolsWith({ path: {}, skip_sweep: {} }), expectImport: false, warn: /bible import skipped for 'maint': its kb_import has no 'ref' \(older version; upgrade apra-fleet on that member\)/ },
            { listTools: async () => { throw new Error('unreachable'); }, expectImport: false, warn: /bible import skipped for 'maint': its tools could not be listed \(unreachable\)$/ },
            { listTools: async () => 'not json', expectImport: false, warn: /bible import skipped for 'maint': its tools\/list answer was unreadable$/ },
            { listTools: undefined, expectImport: false, warn: /bible import skipped for 'maint': its tools cannot be listed \(no member session channel\)$/ },
        ];
        for (const c of [REMOTE_MAINT, MAINT].flatMap((maint) => cases.map((x) => ({ ...x, maint })))) {
            const { priming, calls, logs } = primingHarness({ baseBranch: 'main', listTools: c.listTools }, { maint: c.maint });
            await priming.primeAll();
            const imp = calls.filter((x) => x.tool === 'kb_import');
            if (c.expectImport) {
                assert.equal(imp.length, 1, JSON.stringify(calls));
                assert.deepEqual(imp[0].args, { skip_sweep: true, ref: 'refs/remotes/origin/main', base_branch: 'main' });
                assert.deepEqual(imp[0].opts, { kbMaintainer: true });
            } else {
                assert.equal(imp.length, 0, JSON.stringify(calls));
                assert.ok(logs.some((m) => c.warn.test(m)), `${c.warn}\n${logs.join('\n')}`);
                if (!/older version/.test(String(c.warn))) {
                    assert.ok(!logs.some((m) => /older version/.test(m)), `a listing failure is not an older version:\n${logs.join('\n')}`);
                }
            }
            assert.ok(calls.some((x) => x.tool === 'kb_session_prime'), 'priming itself still runs');
        }
    });

    test('a kb_import answer that does not report reading the ref is logged as a WARN', async () => {
        const { priming, logs } = primingHarness({ baseBranch: 'main' }, { importResult: { imported: 1 } });
        await priming.primeAll();
        assert.ok(logs.some((m) => /WARN kb_import on 'maint' did not report reading refs\/remotes\/origin\/main/.test(m)), logs.join('\n'));
    });

    test('an http bible_skipped import logs the no-bible line and no upgrade WARN', async () => {
        const { priming, logs } = primingHarness({ baseBranch: 'main' }, { importResult: { bible_skipped: true, reason: 'the KB is served over http' } });
        await priming.primeAll();
        assert.ok(logs.some((m) => /no bible import for 'reviewer-1': the KB is served over http/.test(m)), logs.join('\n'));
        assert.ok(!logs.some((m) => /upgrade apra-fleet on that member/.test(m)), logs.join('\n'));
    });

    test("the import's merged withdrawals are logged once, with per-outcome counts and the withdrawn ids; an empty report logs nothing", async () => {
        const withdrawals = {
            sent: 3, withdrawn: ['0123456789abcdef', 'fedcba9876543210'], repromoted: ['aaaaaaaa-1'], already: [],
            not_found: [], unsupported: [], deferred: [],
        };
        const { priming, logs } = primingHarness({ baseBranch: 'main' }, { importResult: { imported: 0, bible_source: 'refs/remotes/origin/main', withdrawals } });
        await priming.primeAll();
        const lines = logs.filter((m) => /merged withdrawals/.test(m));
        assert.deepEqual(lines, [
            "[kb-prime] merged withdrawals for 'reviewer-1': sent=3 withdrawn=2 repromoted=1 already=0 not_found=0 unsupported=0 deferred=0; withdrawn: 01234567, fedcba98",
        ], logs.join('\n'));

        const empty = { sent: 0, withdrawn: [], repromoted: [], already: [], not_found: [], unsupported: [], deferred: [] };
        const quiet = primingHarness({ baseBranch: 'main' }, { importResult: { imported: 0, bible_source: 'refs/remotes/origin/main', withdrawals: empty } });
        await quiet.priming.primeAll();
        assert.ok(!quiet.logs.some((m) => /merged withdrawals/.test(m)), quiet.logs.join('\n'));
    });

    test('the priming kb_import on the maintainer carries the grant and reads the base branch ref; kb_session_prime does not', async () => {
        const { priming, calls } = primingHarness({ baseBranch: 'main' });
        await priming.primeAll();

        const imp = calls.filter((c) => c.tool === 'kb_import');
        assert.equal(imp.length, 1, JSON.stringify(calls));
        assert.equal(imp[0].member, 'maint');
        assert.deepEqual(imp[0].opts, { kbMaintainer: true });
        assert.deepEqual(imp[0].args, { skip_sweep: true, ref: 'refs/remotes/origin/main', base_branch: 'main' });
        for (const c of calls.filter((c) => c.tool === 'kb_session_prime')) {
            assert.equal(c.opts, undefined, 'the prime read is not made with the maintainer grant');
        }
    });

    test('without a (valid) base branch the maintainer makes no bible import at all -- never a work-tree or HEAD fallback', async () => {
        for (const extra of [{}, { baseBranch: '-x' }, { baseBranch: 'a..b' }]) {
            const { priming, calls, logs } = primingHarness(extra);
            await priming.primeAll();
            assert.equal(calls.filter((c) => c.tool === 'kb_import').length, 0, JSON.stringify(calls));
            assert.ok(calls.some((c) => c.tool === 'kb_session_prime'), 'priming itself still runs');
            assert.ok(logs.some((m) => /no base branch -- bible import skipped/.test(m)), logs.join('\n'));
        }
    });
});

// A REMOTE maintainer whose install predates --kb-maintainer: the real
// member-call gate throws E-MEMBER-FLEET-TOO-OLD, and both maintainer paths
// keep their work queued and log one WARNING naming the member and the fix.
describe('kb_maintainer writes against a member install that predates --kb-maintainer', () => {
    const RMAINT = { id: '11111111-2222-4333-8444-555555555555', name: 'maint', type: 'remote' };
    const OLD_USAGE = 'Usage: apra-fleet call --member <uuid> <tool> [--args-file <path>]';
    const text = (t) => ({ content: [{ type: 'text', text: t }] });

    /** memberCall: the real gate for maintainer calls (old install), plain fakes otherwise. */
    function harness({ promoteOk = false } = {}) {
        const lines = [];
        const sends = [];
        const gated = createMemberCall({
            fleetApi: {
                sendFiles: async (o) => { sends.push(o); return text('sent'); },
                executeCommand: async (o) => (o.command === 'apra-fleet call --help' ? text(OLD_USAGE) : text('{}')),
            },
            resolveTarget: async () => ({ os: 'linux', shell: '' }),
        });
        const memberCall = async (member, tool, args, opts) => {
            if (tool === 'kb_query') return { l1_results: [{ id: 'e1' }, { id: 'e2' }] };
            if (tool === 'kb_promote' && promoteOk) return { content: [{ text: JSON.stringify({ id: args.id, previous_confidence: 'INFERRED', new_confidence: 'CONFIRMED' }) }] };
            if (opts && opts.kbMaintainer === true) return gated.memberCall(member, tool, args, opts);
            return { content: [{ text: '{}' }] };
        };
        const client = createKbWorkClient({
            memberCall,
            maintainers: selfMaintainer(RMAINT, ['maint', 'reviewer-1']),
            gPull: async () => {},
            gPush: async () => {},
            abortRebase: async () => false,
            bibleBase: async () => BASE,
            bibleUnpushed: async () => ({ unpushed: false }),
            log: (l) => lines.push(l),
        });
        const warnings = () => lines.filter((l) => /WARNING/.test(l) && /'maint'/.test(l) && /update_member with fleet_install auto/.test(l));
        return { client, lines, sends, warnings };
    }

    test('promotion flush: the promote stays queued with one WARNING; no args file is delivered', async () => {
        const { client, sends, warnings, lines } = harness();
        await client.promotionCandidates('reviewer-1');
        await client.apply('reviewer', 'reviewer-1', { kb_promotions: [{ id: 'e1', reason: REASON }] });
        assert.equal(client.pendingCount(), 1, `the promote is still queued: ${lines.join('\n')}`);
        assert.equal(warnings().length, 1, lines.join('\n'));
        assert.equal(sends.length, 0);
    });

    test('kb_bible_commit: the confirmed ids stay queued across rounds with one WARNING per round', async () => {
        const { client, sends, warnings, lines } = harness({ promoteOk: true });
        await client.promotionCandidates('reviewer-1');
        await client.apply('reviewer', 'reviewer-1', { kb_promotions: [{ id: 'e1', reason: REASON }] });
        assert.equal(client.pendingCount(), 0);
        assert.deepEqual(await client.commitRound('review C1'), { committed: 0, pending: 1 });
        assert.equal(warnings().length, 1, lines.join('\n'));
        assert.deepEqual(await client.commitRound('review C2'), { committed: 0, pending: 1 }, 'still pending for the next round');
        assert.equal(warnings().length, 2, lines.join('\n'));
        assert.equal(sends.length, 0);
    });
});
