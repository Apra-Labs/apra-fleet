// The supervisor command registry (src/supervisor/commands/), its
// generateSprintName command, the POST /api/commands/:cmd route, and the
// launch API's switch to the command for the default sprint name. Every LLM
// here is a stub: no test reaches a real fleet server or model.
import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { createCommandRegistry, CommandError, badArgs } from '../src/supervisor/commands/index.mjs';
import {
    createGenerateSprintNameCommand, defaultSprintNaming, buildSprintNamePrompt, parseSprintNameReply,
    validateGenerateSprintNameArgs, DESCRIPTION_MAX_LENGTH,
} from '../src/supervisor/commands/generate-sprint-name.mjs';
import { createFleetPromptRunner, pickNamingMember, cheapestTierOf, resolveNamingMemberConfig } from '../src/supervisor/commands/fleet-prompt.mjs';
import { registerCommandRoutes } from '../src/supervisor/command-routes.mjs';
import { createSupervisor } from '../src/supervisor/server.mjs';
import { createSprintController } from '../src/supervisor/api.mjs';
import { createLedger, LEDGER_FILENAME } from '../src/supervisor/ledger.mjs';
import { createHistory, HISTORY_FILENAME } from '../src/supervisor/history.mjs';
import { createBeadTitleLookup, serveMain } from '../bin/serve.mjs';
import { fleetPromptOptions } from '../src/supervisor/fleet-members.mjs';
import { validateSprintName } from '../fleet-sprint/sprint-args.mjs';

const BEADS = [{ id: 'p-1', title: 'Fix login timeout' }, { id: 'p-2', title: 'Add audit log' }];
const GOOD_REPLY = JSON.stringify({ name: 'Login and audit hardening', description: 'Fixes the login timeout and adds an audit log.' });

function recordingLogger() {
    const lines = [];
    const push = (...a) => lines.push(a.join(' '));
    return { lines, log: push, warn: push, error: push };
}

function nameCommand(runPrompt, extra = {}) {
    const logger = recordingLogger();
    const cmd = createGenerateSprintNameCommand({ runPrompt, logger, ...extra });
    return { cmd, logger, registry: createCommandRegistry([cmd]) };
}

describe('command registry', () => {
    const echo = { name: 'echo', versions: [1], validateArgs: (a) => { if (typeof a.x !== 'number') throw badArgs('x', 'x must be a number'); return a; }, run: async (a, ctx) => ({ x: a.x, v: ctx.v }) };

    test('dispatches a registered command and answers its result', async () => {
        const r = createCommandRegistry([echo]);
        assert.deepEqual(await r.dispatch('echo', { v: 1, args: { x: 3 } }), { status: 200, body: { x: 3, v: 1 } });
        assert.deepEqual(await r.dispatch('echo', { args: { x: 4 } }), { status: 200, body: { x: 4, v: 1 } });
        assert.deepEqual(r.list(), { echo: [1] });
    });
    test('an unknown command is 404 unknown_command, prototype names included', async () => {
        const r = createCommandRegistry([echo]);
        for (const name of ['nope', 'constructor', '__proto__', 'toString']) {
            const out = await r.dispatch(name, { args: {} });
            assert.equal(out.status, 404, name);
            assert.equal(out.body.error, 'unknown_command');
        }
    });
    test('an invalid body is 400 bad_args naming the field', async () => {
        const r = createCommandRegistry([echo]);
        for (const [body, field] of [[null, 'body'], [[], 'body'], ['x', 'body'], [{}, 'args'], [{ args: [] }, 'args'], [{ args: { x: 'a' } }, 'x'], [{ v: 'one', args: { x: 1 } }, 'v']]) {
            const out = await r.dispatch('echo', body);
            assert.equal(out.status, 400, JSON.stringify(body));
            assert.equal(out.body.error, 'bad_args');
            assert.equal(out.body.field, field);
        }
    });
    test('an unsupported version is 409 unsupported_version', async () => {
        const out = await createCommandRegistry([echo]).dispatch('echo', { v: 2, args: { x: 1 } });
        assert.equal(out.status, 409);
        assert.equal(out.body.error, 'unsupported_version');
    });
    test('a CommandError thrown by run() keeps its code and status; any other error propagates', async () => {
        const r = createCommandRegistry([
            { ...echo, name: 'live', run: () => { throw new CommandError('not_live', 'sprint is not live', { status: 409 }); } },
            { ...echo, name: 'boom', run: () => { throw new Error('bug'); } },
        ]);
        assert.deepEqual(await r.dispatch('live', { args: { x: 1 } }), { status: 409, body: { error: 'not_live', message: 'sprint is not live' } });
        await assert.rejects(r.dispatch('boom', { args: { x: 1 } }), /bug/);
    });
    test('refuses a malformed or duplicate command definition', () => {
        assert.throws(() => createCommandRegistry([{ name: 'a' }]), TypeError);
        assert.throws(() => createCommandRegistry([echo, echo]), /duplicate/);
    });
});

describe('generateSprintName -- the default (no-LLM) strategy', () => {
    test('defaultSprintNaming is the title-based name plus a description of the titles', () => {
        assert.deepEqual(defaultSprintNaming([BEADS[0]]), { name: 'Fix login timeout', description: 'Sprint covering 1 work item: Fix login timeout.' });
        assert.deepEqual(defaultSprintNaming(BEADS), { name: 'Fix login timeout + 1 more', description: 'Sprint covering 2 work items: Fix login timeout; Add audit log.' });
        // No title -> the id; non-ASCII folded; long lists bounded.
        assert.equal(defaultSprintNaming([{ id: 'p-9' }]).name, 'p-9');
        assert.equal(defaultSprintNaming([{ id: 'x', title: 'Caf\u00e9 menu' }]).name, 'Cafe menu');
        const many = Array.from({ length: 100 }, (_, i) => ({ id: `b-${i}`, title: 'A fairly long work item title number ' + i }));
        const d = defaultSprintNaming(many);
        assert.ok(d.description.length <= DESCRIPTION_MAX_LENGTH);
        assert.equal(validateSprintName(d.name), d.name);
    });
    test('with no LLM configured the command answers the default with source "default", and logs nothing', async () => {
        const { registry, logger } = nameCommand(null);
        const out = await registry.dispatch('generateSprintName', { v: 1, args: { beads: BEADS } });
        assert.equal(out.status, 200);
        assert.deepEqual(out.body, { ...defaultSprintNaming(BEADS), source: 'default' });
        assert.deepEqual(logger.lines, []);
    });
});

describe('generateSprintName -- LLM strategy and fallback', () => {
    test('an LLM success answers the validated reply with source "llm"', async () => {
        let seen;
        const { registry, logger } = nameCommand(async (req) => { seen = req; return '```json\n' + GOOD_REPLY + '\n```'; });
        const out = await registry.dispatch('generateSprintName', { args: { beads: BEADS } });
        assert.deepEqual(out.body, { name: 'Login and audit hardening', description: 'Fixes the login timeout and adds an audit log.', source: 'llm' });
        assert.deepEqual(logger.lines, []);
        assert.ok(seen.signal instanceof AbortSignal);
        assert.equal(seen.timeoutMs, 30_000);
    });
    test('beads without any title skip the LLM and answer the default', async () => {
        let calls = 0;
        const { registry } = nameCommand(async () => { calls += 1; return GOOD_REPLY; });
        const out = await registry.dispatch('generateSprintName', { args: { beads: [{ id: 'p-1' }, { id: 'p-2', title: '  ' }] } });
        assert.deepEqual(out.body, { ...defaultSprintNaming([{ id: 'p-1' }, { id: 'p-2', title: '  ' }]), source: 'default' });
        assert.equal(calls, 0);
    });
    test('the prompt carries titles, never bead ids', () => {
        const prompt = buildSprintNamePrompt([{ id: 'zq-77x', title: 'Fix login timeout', type: 'bug', priority: 1 }]);
        assert.match(prompt, /\[bug, P1\] Fix login timeout/);
        assert.doesNotMatch(prompt, /zq-77x/);
    });
    test('an LLM failure answers the default with source "default" and logs exactly one line', async () => {
        const { registry, logger } = nameCommand(async () => { throw new Error('member busy'); });
        const out = await registry.dispatch('generateSprintName', { args: { beads: BEADS } });
        assert.equal(out.status, 200);
        assert.deepEqual(out.body, { ...defaultSprintNaming(BEADS), source: 'default' });
        assert.equal(logger.lines.length, 1);
        assert.match(logger.lines[0], /LLM naming failed \(member busy\); using the default title-based name/);
    });
    test('an LLM that never answers times out, is aborted, and falls back', async () => {
        let signal;
        const { registry, logger } = nameCommand((req) => { signal = req.signal; return new Promise(() => {}); }, { timeoutMs: 50 });
        const started = Date.now();
        const out = await registry.dispatch('generateSprintName', { args: { beads: BEADS } });
        assert.ok(Date.now() - started < 5000);
        assert.equal(out.body.source, 'default');
        assert.equal(signal.aborted, true);
        assert.match(logger.lines[0], /timed out after 50 ms/);
    });
    test('an unusable LLM reply falls back to the default', async () => {
        for (const reply of ['', 'Sure! Here is a name: Login work', '{"name": 5, "description": "x"}', '{"name": "ab", "description": "x"}', '{"name": "{{ }}", "description": "x"}', '{"name": "-- -", "description": "x"}', '{"name": "Fine name", "description": ""}', 42]) {
            const { registry } = nameCommand(async () => reply);
            const out = await registry.dispatch('generateSprintName', { args: { beads: BEADS } });
            assert.equal(out.body.source, 'default', JSON.stringify(reply));
            assert.equal(out.body.name, 'Fix login timeout + 1 more');
        }
    });
    test('output is repaired: one ASCII line, bounded name and description', () => {
        const long = parseSprintNameReply(JSON.stringify({
            name: '"Login\n\u00e9tude \u0007 and audit hardening for every service in the whole platform at once, really"',
            description: 'Line one.\n\nLine two \u2014 ' + 'word '.repeat(400),
        }));
        assert.ok(long.name.length <= 80 && long.name.length >= 3);
        assert.match(long.name, /^[ -~]+$/);
        assert.ok(!long.name.startsWith('"'));
        assert.match(long.name, /^Login etude and audit/);
        assert.ok(long.description.length <= DESCRIPTION_MAX_LENGTH);
        assert.match(long.description, /^[ -~]+$/);
        assert.ok(long.description.endsWith('...'));
        // Braces (placeholder syntax) never survive into a name.
        assert.equal(parseSprintNameReply('{"name": "{{secret.X}} work", "description": "d"}').name, 'secret.X work');
    });
    test('invalid args are 400 bad_args naming the field, before any LLM call', async () => {
        let calls = 0;
        const { registry } = nameCommand(async () => { calls += 1; return GOOD_REPLY; });
        const cases = [
            [{}, 'beads'], [{ beads: [] }, 'beads'], [{ beads: Array.from({ length: 101 }, (_, i) => ({ id: `b${i}` })) }, 'beads'],
            [{ beads: ['p-1'] }, 'beads[0]'], [{ beads: [{ id: '' }] }, 'beads[0].id'], [{ beads: [{ id: 'a', title: 'x'.repeat(201) }] }, 'beads[0].title'],
            [{ beads: [{ id: 'a', title: 7 }] }, 'beads[0].title'], [{ beads: [{ id: 'a', priority: 1.5 }] }, 'beads[0].priority'],
        ];
        for (const [args, field] of cases) {
            const out = await registry.dispatch('generateSprintName', { args });
            assert.equal(out.status, 400, JSON.stringify(args).slice(0, 60));
            assert.equal(out.body.field, field);
        }
        assert.equal(calls, 0);
        assert.deepEqual(validateGenerateSprintNameArgs({ beads: [{ id: ' a ', title: 'T', type: 'bug', priority: 2 }] }), { beads: [{ id: 'a', title: 'T', type: 'bug', priority: 2 }] });
    });
});

describe('generateSprintName -- the fleet member runner', () => {
    const members = [
        { name: 'backlog-x', type: 'local', llmProvider: 'none', unreservable: true },
        { name: 'remote-a', type: 'remote', llmProvider: 'claude', llm_auth: 'oauth-token', reservedBy: null, modelTiers: null },
        { name: 'local-b', type: 'local', llmProvider: 'claude', llm_auth: 'N/A', reservedBy: null, modelTiers: { standard: 'x', premium: 'y' } },
        { name: 'busy-c', type: 'local', llmProvider: 'claude', llm_auth: 'N/A', reservedBy: 'sprint-1' },
        { name: 'off-d', type: 'local', llmProvider: 'claude', llm_auth: 'offline' },
    ];
    test('no naming member configured -> no runner (the default strategy)', () => {
        assert.equal(createFleetPromptRunner({ config: null, listMembers: () => {}, executePrompt: () => {} }), null);
        assert.equal(resolveNamingMemberConfig({ env: {} }), null);
        assert.equal(resolveNamingMemberConfig({ env: { FLEET_SE_NAMING_MEMBER: ' m1 ' } }), 'm1');
        assert.equal(resolveNamingMemberConfig({ flag: 'auto', env: { FLEET_SE_NAMING_MEMBER: 'm1' } }), 'auto');
    });
    test('auto picks an idle LLM member, local first, skipping the launch\'s own members', () => {
        assert.equal(pickNamingMember(members, 'auto').name, 'local-b');
        assert.equal(pickNamingMember(members, 'auto', ['local-b']).name, 'remote-a');
        assert.throws(() => pickNamingMember(members, 'auto', ['local-b', 'remote-a']), /no eligible LLM member/);
    });
    test('a member without LLM credentials is not eligible', () => {
        const noCreds = [{ name: 'a-nocreds', type: 'local', llmProvider: 'claude', llm_auth: 'none' }, ...members];
        assert.equal(pickNamingMember(noCreds, 'auto').name, 'local-b');
        assert.throws(() => pickNamingMember(noCreds, 'a-nocreds'), /no LLM credentials/);
    });
    test('the dispatch uses the tightest execute_prompt limits available', () => {
        const ac = new AbortController();
        const o = fleetPromptOptions({ member: 'm', prompt: 'p', model: 'cheap', maxTotalS: 25, timeoutMs: 30_000, signal: ac.signal });
        assert.equal(o.member_name, 'm');
        assert.equal(o.resume, false);
        assert.equal(o.max_turns, 1);
        assert.equal(o.max_total_s, 25);
        assert.equal(o.kb_off, true);
        assert.equal(o.fail_on_permission_denial, true);
        assert.equal(o.model, 'cheap');
        assert.equal(o.signal, ac.signal);
    });
    test('the --naming-member help recommends a dedicated member and names the session replacement', async () => {
        const lines = [];
        const orig = console.log;
        console.log = (...a) => lines.push(a.join(' '));
        try { await serveMain(['--help']); } finally { console.log = orig; }
        const help = lines.join('\n').replace(/\s+/g, ' ');
        assert.match(help, /--naming-member <name\|auto>/);
        assert.match(help, /Recommended: a DEDICATED, idle member with no permission grants/);
        assert.match(help, /each naming call replaces the member's stored resume session/);
    });
    test('a named member must exist and be eligible', () => {
        assert.equal(pickNamingMember(members, 'remote-a').name, 'remote-a');
        assert.throws(() => pickNamingMember(members, 'ghost'), /not registered/);
        assert.throws(() => pickNamingMember(members, 'busy-c'), /reserved by sprint-1/);
        assert.throws(() => pickNamingMember(members, 'off-d'), /offline/);
        assert.throws(() => pickNamingMember(members, 'backlog-x'), /no LLM/);
    });
    test('the cheapest served tier is requested', () => {
        assert.equal(cheapestTierOf(members[1]), 'cheap');
        assert.equal(cheapestTierOf(members[2]), 'standard');
    });
    test('the runner dispatches one bounded prompt and returns its text; a failed dispatch rejects', async () => {
        const calls = [];
        const run = createFleetPromptRunner({
            config: 'auto',
            listMembers: async () => ({ members }),
            executePrompt: async (opts) => { calls.push(opts); return { ok: true, text: GOOD_REPLY }; },
        });
        assert.equal(await run({ prompt: 'p', timeoutMs: 30_000 }), GOOD_REPLY);
        assert.equal(calls[0].member, 'local-b');
        assert.equal(calls[0].model, 'standard');
        assert.ok(calls[0].maxTotalS < 30);
        const failing = createFleetPromptRunner({ config: 'auto', listMembers: async () => ({ members }), executePrompt: async () => ({ ok: false, error: 'busy' }) });
        await assert.rejects(failing({ prompt: 'p', timeoutMs: 30_000 }), /local-b.*busy/);
    });
});

function request(port, method, urlPath, rawBody) {
    return new Promise((resolve, reject) => {
        const data = rawBody === undefined ? null : Buffer.from(rawBody);
        const headers = { 'content-type': 'application/json' };
        if (data) headers['content-length'] = data.length;
        const req = http.request({ host: '127.0.0.1', port, path: urlPath, method, headers }, (res) => {
            const chunks = [];
            res.on('data', (c) => chunks.push(c));
            res.on('end', () => {
                const text = Buffer.concat(chunks).toString('utf8');
                let json = null;
                try { json = JSON.parse(text); } catch { /* not json */ }
                resolve({ status: res.statusCode, json });
            });
        });
        req.on('error', reject);
        req.end(data);
    });
}

describe('POST /api/commands/:cmd', () => {
    let supervisor; let port;
    before(async () => {
        const quiet = { log() {}, warn() {}, error() {} };
        const cmd = createGenerateSprintNameCommand({ runPrompt: async () => GOOD_REPLY, logger: quiet });
        supervisor = createSupervisor({ port: 0, host: '127.0.0.1', logger: quiet });
        registerCommandRoutes(supervisor, createCommandRegistry([cmd]));
        await supervisor.start();
        port = supervisor.port;
    });
    after(async () => { if (supervisor) await supervisor.stop(); });

    test('200 with the command result', async () => {
        const r = await request(port, 'POST', '/api/commands/generateSprintName', JSON.stringify({ v: 1, args: { beads: BEADS } }));
        assert.equal(r.status, 200);
        assert.equal(r.json.source, 'llm');
        assert.equal(r.json.name, 'Login and audit hardening');
    });
    test('404 for an unknown command', async () => {
        const r = await request(port, 'POST', '/api/commands/runAnything', JSON.stringify({ args: {} }));
        assert.equal(r.status, 404);
        assert.equal(r.json.error, 'unknown_command');
    });
    test('400 for an invalid body', async () => {
        const empty = await request(port, 'POST', '/api/commands/generateSprintName');
        assert.equal(empty.status, 400);
        assert.equal(empty.json.error, 'bad_args');
        const bad = await request(port, 'POST', '/api/commands/generateSprintName', JSON.stringify({ args: { beads: 'p-1' } }));
        assert.equal(bad.status, 400);
        assert.equal(bad.json.field, 'beads');
        const notJson = await request(port, 'POST', '/api/commands/generateSprintName', '{oops');
        assert.equal(notJson.status, 400);
    });
});

describe('launch naming switch (POST /api/sprints without a name)', () => {
    let dir;
    before(async () => { dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'gsn-api-')); });
    after(async () => { if (dir) await fsp.rm(dir, { recursive: true, force: true }); });

    async function controller(sub, generateSprintName) {
        const d = path.join(dir, sub);
        await fsp.mkdir(d, { recursive: true });
        const ledger = createLedger({ filePath: path.join(d, LEDGER_FILENAME) });
        await ledger.start();
        const history = createHistory({ filePath: path.join(d, HISTORY_FILENAME) });
        await history.start();
        const spawned = [];
        const c = createSprintController({
            ledger, history,
            spawner: { spawnSprint: async (o) => { spawned.push(o); return { pid: 7100 + spawned.length, port: 9500 + spawned.length }; } },
            listMembers: () => ({ members: [] }),
            getBacklog: () => ({ tasks: [] }),
            beadTitles: createBeadTitleLookup(async () => [{ id: 'p-1', title: 'Fix login timeout' }, { id: 'p-2', title: 'Add audit log' }]),
            generateSprintName,
        });
        return { c, spawned };
    }
    const LAUNCH = { issue: 'p-1,p-2', members: ['m1'], branch: 'feat/x', base: 'main' };

    test('the launch takes its name from generateSprintName (stubbed LLM), excluding its own members', async () => {
        const seen = [];
        const cmd = createGenerateSprintNameCommand({ runPrompt: async (req) => { seen.push(req); return GOOD_REPLY; }, logger: recordingLogger() });
        const { c, spawned } = await controller('llm', (beads, opts) => cmd.run({ beads }, opts));
        const out = await c.launch(LAUNCH);
        assert.equal(out.name, 'Login and audit hardening');
        assert.equal(spawned[0].sprintName, 'Login and audit hardening');
        assert.deepEqual(seen[0].excludeMembers, ['m1']);
        assert.match(seen[0].prompt, /Fix login timeout/);
    });
    test('an LLM failure still launches, with the title-based name', async () => {
        const cmd = createGenerateSprintNameCommand({ runPrompt: async () => { throw new Error('down'); }, logger: recordingLogger() });
        const { c } = await controller('fail', (beads, opts) => cmd.run({ beads }, opts));
        assert.equal((await c.launch(LAUNCH)).name, 'Fix login timeout + 1 more');
    });
    test('a throwing or invalid generator still launches, with the title-based name', async () => {
        const { c: c1 } = await controller('throw', async () => { throw new Error('bug'); });
        assert.equal((await c1.launch(LAUNCH)).name, 'Fix login timeout + 1 more');
        const { c: c2 } = await controller('invalid', async () => ({ name: '{{bad}}', description: '', source: 'llm' }));
        assert.equal((await c2.launch(LAUNCH)).name, 'Fix login timeout + 1 more');
    });
    test('a request with its own name never calls the generator', async () => {
        let calls = 0;
        const { c } = await controller('given', async () => { calls += 1; return { name: 'X y z' }; });
        assert.equal((await c.launch({ ...LAUNCH, name: 'Mine' })).name, 'Mine');
        assert.equal(calls, 0);
    });
});
