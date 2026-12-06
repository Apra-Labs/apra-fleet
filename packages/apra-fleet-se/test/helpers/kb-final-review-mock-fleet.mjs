import fs from 'node:fs';
import { defaultMockCallTool } from './mock-sprint-harness.mjs';
import { ALL_KB_ROUTES, CURRENT_FLEET_BUILD } from './kb-maintainer-fakes.mjs';

// Shared fakes for mock-sprint KB final-review scenarios, copied from
// mock-sprint-kb-final-review-withdrawal.test.mjs: a fake fleet with per-member
// KBs, a bible and one ordered event list, the mocked callTool that answers
// `apra-fleet call` from it, and the onCommand observer for maintainer G-pulls.

export const REPO_URL = 'https://github.com/mock-org/mock-repo.git';
export const REPO = 'github.com/mock-org/mock-repo';
export const CITED = 'src/widget-cache.ts';
const OLD_ENTRY_ID = 'kb-from-an-earlier-sprint';

export function memberUuid(name) {
    const hex = Buffer.from(name).toString('hex').padEnd(12, '0').slice(0, 12);
    return `0b9d3a1e-5f2c-4c6e-9a7b-${hex}`;
}

export const isWriteTool = (tool) => tool === 'kb_capture' || tool === 'kb_promote' || tool === 'kb_invalidate';

/**
 * A fake fleet: per-member KBs (keyed by member uuid), per-member checkouts,
 * the files published to the remote branch, and one ordered event list.
 */
export function createFakeFleet({ failOwnScopeQuery = false } = {}) {
    const kbs = new Map();          // member uuid -> entries[]
    const checkouts = new Map();    // member name -> Set<file>
    const published = new Set();    // files on the remote branch
    const events = [];              // ordered: dispatch / gpull / kb events
    const orchestratorKbCalls = []; // kb_* through the orchestrator's FULL session
    const bible = { entries: new Set(), tombstones: new Set() }; // the bible as kb_bible_commit leaves it
    let seq = 0;

    const kbOf = (id) => { if (!kbs.has(id)) kbs.set(id, []); return kbs.get(id); };
    const checkoutOf = (name) => { if (!checkouts.has(name)) checkouts.set(name, new Set()); return checkouts.get(name); };
    const ownTag = (id) => `member:${id}`;

    /** The tool body for a MEMBER-session call; throws {code, message} for a tool failure. */
    function memberTool(name, id, tool, args) {
        const kb = kbOf(id);
        const own = (e) => e.tags.includes(ownTag(id));
        const fail = (message) => { const e = new Error(message); e.toolCode = 'E-TOOL'; throw e; };
        switch (tool) {
            case 'kb_stats': return { entries: kb.length };
            // A current server's local SQLite KB serves every contract route.
            case 'kb_capabilities': return { contract: 'v1', routes: [...ALL_KB_ROUTES], branch_aware: false, fleet_build: { ...CURRENT_FLEET_BUILD } };
            case 'kb_import': return { imported: 0 };
            case 'kb_session_prime': return { top_entries: [] };
            case 'kb_export': return { exported: kb.filter((e) => e.confidence === 'CONFIRMED').length };
            case 'kb_query': {
                // The demotion-candidate read is the own-scoped one; failing
                // only that read leaves the promotion read working, so a
                // scenario can isolate the demotion degradation.
                if (failOwnScopeQuery && args.own_scope === true) fail('kb unreachable: the demotion-candidate read failed');
                if (typeof args.tag !== 'string') return { l1_results: [], related_claims: [] };
                const tiers = Array.isArray(args.confidence) ? args.confidence : ['CONFIRMED'];
                const hits = kb.filter((e) => e.tags.includes(args.tag) && tiers.includes(e.confidence) && !e.superseded_at);
                return { l1_results: hits.slice(0, args.limit ?? 20).map((e) => ({ ...e })) };
            }
            case 'kb_capture': {
                const missing = (args.source_files || []).filter((f) => !checkoutOf(name).has(f));
                if (missing.length > 0) fail(`basis check failed: ${missing.join(', ')} not in the checkout`);
                const entry = {
                    id: `kb-${name}-${++seq}`,
                    type: args.type, title: args.title, summary: args.summary, content: args.content,
                    source_files: args.source_files, tags: [ownTag(id)], confidence: 'INFERRED',
                    created_at: new Date().toISOString(), superseded_at: null,
                };
                kb.push(entry);
                return { id: entry.id, audn_decision: 'ADD' };
            }
            case 'kb_promote': {
                const e = kb.find((x) => x.id === args.id && own(x));
                if (!e) fail(`Entry not found: ${args.id}`);
                e.confidence = 'CONFIRMED';
                return { id: e.id, confidence_before: 'INFERRED', confidence_after: 'CONFIRMED' };
            }
            case 'kb_invalidate': {
                const out = { discarded: [], not_found: [], already_discarded: [] };
                for (const i of args.ids || []) {
                    const e = kb.find((x) => x.id === i && own(x));
                    if (!e) out.not_found.push(i);
                    else if (e.superseded_at) out.already_discarded.push(i);
                    else { e.superseded_at = new Date().toISOString(); out.discarded.push(i); }
                }
                return out;
            }
            case 'kb_demote': {
                // kb_demote's own refusals: only an owned CONFIRMED entry, with evidence.
                const e = kb.find((x) => x.id === args.id && own(x));
                if (!e) fail(`Entry not found: ${args.id}`);
                if (e.confidence !== 'CONFIRMED') fail(`E-DEMOTE-NOT-CONFIRMED: ${args.id} is ${e.confidence}`);
                if (!Array.isArray(args.evidence_files) || args.evidence_files.length === 0) fail('evidence_files is required');
                e.confidence = 'INFERRED';
                e.demoted_at = new Date().toISOString();
                return { id: e.id, confidence_before: 'CONFIRMED', confidence_after: 'INFERRED' };
            }
            case 'kb_bible_commit': {
                // Admission mirrors the real tool: an id merges only while
                // CONFIRMED; a demoted id is tombstoned only once the row
                // really is demoted (demoted_at set, no longer CONFIRMED). A
                // withdrawal is admitted for an entry the bible holds or a
                // CONFIRMED row, tombstones it and leaves the LOCAL row
                // unchanged; a restore lifts a withdrawn tombstone.
                const merged = (args.ids || []).filter((i) => kb.some((x) => x.id === i && x.confidence === 'CONFIRMED'));
                const demoted = (args.demoted_ids || []).filter((i) => kb.some((x) => x.id === i && x.demoted_at && x.confidence !== 'CONFIRMED'));
                const withdrawn = (args.withdrawals || []).map((w) => w.id)
                    .filter((i) => bible.entries.has(i) || kb.some((x) => x.id === i && x.confidence === 'CONFIRMED'));
                const restored = (args.restore_ids || []).filter((i) => bible.tombstones.has(i));
                const skipped = [
                    ...(args.ids || []).filter((i) => !merged.includes(i)).map((i) => ({ id: i, reason: 'not_confirmed_or_unknown' })),
                    ...(args.demoted_ids || []).filter((i) => !demoted.includes(i)).map((i) => ({ id: i, reason: 'not_demoted_or_unknown' })),
                    ...(args.withdrawals || []).filter((w) => !withdrawn.includes(w.id)).map((w) => ({ id: w.id, reason: 'not_withdrawable' })),
                ];
                for (const i of merged) bible.entries.add(i);
                for (const i of demoted) { bible.entries.delete(i); bible.tombstones.add(i); }
                for (const i of withdrawn) { bible.entries.delete(i); bible.tombstones.add(i); }
                for (const i of restored) { bible.tombstones.delete(i); bible.entries.add(i); }
                const committed = merged.length + demoted.length + withdrawn.length + restored.length > 0;
                return { path: '.fleet/kb-canonical.json', merged, demoted, withdrawn, restored, skipped, entry_count: bible.entries.size, committed };
            }
            default: return {};
        }
    }

    return {
        kbs, checkouts, published, events, orchestratorKbCalls, kbOf, checkoutOf, memberTool, bible,
        seedEntry(memberName, entry) {
            kbOf(memberUuid(memberName)).push({ tags: [ownTag(memberUuid(memberName))], confidence: 'INFERRED', superseded_at: null, ...entry });
        },
        /** A G-pull on `name`: its checkout now holds every published file. */
        gPull(name) {
            for (const f of published) checkoutOf(name).add(f);
        },
    };
}

/**
 * The mocked callTool for the runner-level scenarios: member_detail answers a
 * REMOTE member record, kb_* through this (orchestrator) session is recorded
 * as a violation, and `apra-fleet call` is answered by the fake KB.
 */
export function buildCallTool(fleet, executeCommand) {
    const base = defaultMockCallTool({ executeCommand });
    const byId = new Map();
    let lastArgs = null;
    return async (name, args) => {
        if (name === 'member_detail') {
            const id = memberUuid(args.member_name);
            byId.set(id, args.member_name);
            return { content: [{ text: JSON.stringify({ vcsProvider: 'github', id, type: 'remote', os: 'linux', folder: `/srv/${args.member_name}/work` }) }] };
        }
        if (typeof name === 'string' && name.startsWith('kb_')) {
            fleet.orchestratorKbCalls.push({ name, args });
            return { content: [{ type: 'text', text: '{}' }] };
        }
        if (name === 'send_files') {
            // The call-args file of a kb_* call stays here; every other staged
            // file (the PR request body) goes to the harness, which records it.
            const kbArgs = (args.local_paths || []).filter((p) => !/vcs-body-/.test(p));
            for (const p of kbArgs) lastArgs = JSON.parse(fs.readFileSync(p, 'utf8'));
            if (kbArgs.length === (args.local_paths || []).length) return { content: [{ type: 'text', text: 'sent' }] };
        }
        if (name === 'execute_command' && typeof args.command === 'string' && args.command.includes('apra-fleet call') && args.command.includes('--list-tools')) {
            // A current member server: its kb_import advertises `ref` (the
            // engine's version gate before the priming grant import) and it
            // offers kb_capabilities (the gate before the final review's
            // demotion-candidate read).
            fleet.events.push({ type: 'list-tools' });
            return { content: [{ type: 'text', text: JSON.stringify({ tools: [
                { name: 'kb_capabilities', inputSchema: { type: 'object', properties: {} } },
                { name: 'kb_import', inputSchema: { type: 'object', properties: { path: { type: 'string' }, ref: { type: 'string' }, skip_sweep: { type: 'boolean' } } } },
                { name: 'kb_bible_commit', inputSchema: { type: 'object', properties: { ids: { type: 'array' }, withdrawals: { type: 'array' }, restore_ids: { type: 'array' } } } },
            ] }) }] };
        }
        if (name === 'execute_command' && typeof args.command === 'string' && args.command.includes('apra-fleet call')) {
            const m =/apra-fleet call --member (\S+) (?:--kb-maintainer )?(\w+) --args-file/.exec(args.command);
            const id = m && m[1];
            const tool = m && m[2];
            const member = byId.get(id);
            // The kb_maintainer grant (`apra-fleet call --kb-maintainer`): only
            // that session is served kb_promote, exactly like the real server.
            const grant = / --kb-maintainer /.test(args.command);
            fleet.events.push({ type: 'kb', member, tool, args: lastArgs, grant });
            if (tool === 'kb_promote' && !grant) {
                return { content: [{ type: 'text', text: JSON.stringify({ error: { code: 'E-TOOL', message: 'MCP error -32602: Tool kb_promote not found' } }) }] };
            }
            try {
                const body = fleet.memberTool(member, id, tool, lastArgs || {});
                return { content: [{ type: 'text', text: JSON.stringify(body) }] };
            } catch (err) {
                return { content: [{ type: 'text', text: JSON.stringify({ error: { code: err.toolCode || 'E-TOOL', message: err.message } }) }] };
            }
        }
        return base(name, args);
    };
}

/** Observe every member command; a maintainer G-pull ends with `git merge --ff-only`. */
export function buildOnCommand(fleet) {
    return ({ command, member_name: member }) => {
        if (/^git fetch origin /.test(command)) fleet.events.push({ type: 'gfetch', member });
        if (/^git merge --ff-only origin\//.test(command)) {
            fleet.gPull(member);
            fleet.events.push({ type: 'gpull', member });
        }
        return undefined;
    };
}

