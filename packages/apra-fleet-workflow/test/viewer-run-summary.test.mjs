import { test, describe, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert';
import http from 'http';
import path from 'path';
import fs from 'fs';
import os from 'os';
import { EventEmitter } from 'events';
import { fileURLToPath } from 'url';
import { createDashboardViewer, HTML_TEMPLATE } from '../src/viewer/index.mjs';
import { resolveStringRefs } from '../src/viewer/lean-state.mjs';
import { backfillExtensionSummaries } from '../src/viewer/run-summary.mjs';

// Unit coverage for the generic once-per-publish summary hook and the
// GET /state?summary=1 route (src/viewer/run-summary.mjs + the 'state'
// handler and /state routing in src/viewer/index.mjs). Uses only a generic
// fake extension -- core must never name a concrete extension.

const __dirname = path.dirname(fileURLToPath(import.meta.url));

const DEBOUNCE_MS = 200;
const PINNED_KEYS = ['summaryVersion', 'runId', 'status', 'startedAt', 'elapsedMs', 'durationMs', 'phase', 'pause', 'terminalReason', 'updatedAt', 'endedAt', 'stats', 'extensions'].sort();

let tmpDir;
let origCwd;
beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'apra-fleet-viewer-run-summary-'));
    origCwd = process.cwd();
    process.chdir(tmpDir);
});
afterEach(() => {
    process.chdir(origCwd);
    fs.rmSync(tmpDir, { recursive: true, force: true });
});

function httpGetJson(port, urlPath) {
    return new Promise((resolve, reject) => {
        http.get(`http://127.0.0.1:${port}${urlPath}`, (res) => {
            let data = '';
            res.on('data', (c) => { data += c; });
            res.on('end', () => {
                try {
                    resolve({ status: res.statusCode, headers: res.headers, body: JSON.parse(data) });
                } catch (e) { reject(e); }
            });
        }).on('error', reject);
    });
}

// One-shot events reach only the SSE clients the viewer has registered. It
// registers a client in the same call that receives the GET /events request, so
// wait for that request (setImmediate: until its handlers have all run).
function sseClientRegistered(server) {
    return new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error('the viewer received no GET /events request within 20000ms')), 20_000);
        const onRequest = (req) => {
            if (req.url !== '/events') return;
            clearTimeout(timer);
            server.off('request', onRequest);
            setImmediate(resolve);
        };
        server.on('request', onRequest);
    });
}

/** `promise`, or an error naming `what` when it does not settle in time. */
function within(promise, what, limitMs = 20_000) {
    let timer;
    const late = new Promise((_, reject) => { timer = setTimeout(() => reject(new Error(`not within ${limitMs}ms: ${what}`)), limitMs); });
    return Promise.race([promise, late]).finally(() => clearTimeout(timer));
}

async function withViewer(extensions, fn) {
    const wf = new EventEmitter();
    const server = createDashboardViewer(wf, {
        port: 0,
        runId: 'run-summary-test',
        dashboardExtensions: extensions,
        debouncedStatePath: path.join(tmpDir, 'state.json'),
        debounceMs: DEBOUNCE_MS,
        stateSnapshotDir: path.join(tmpDir, 'snapshots')
    });
    await new Promise((r) => server.listening ? r() : server.once('listening', r));
    try {
        return await fn(wf, server.address().port, server);
    } finally {
        // A failed test leaves its SSE request open, and close() waits for it.
        server.closeAllConnections();
        await new Promise((r) => server.close(() => r()));
        // Let any pending debounced state write land before afterEach
        // removes the temp dir, so nothing is recreated after cleanup.
        await new Promise((r) => setTimeout(r, DEBOUNCE_MS + 150));
    }
}

function fakeExtension(impl) {
    const calls = [];
    return {
        calls,
        ext: {
            id: 'x',
            title: 'X',
            html: '',
            js: '',
            summarize(data) {
                calls.push(data);
                return impl ? impl(data) : { count: data.items.length };
            }
        }
    };
}

describe('viewer run summary (GET /state?summary=1)', () => {
    test('summarize runs once per publish of its own namespace, never per request', async () => {
        const { ext, calls } = fakeExtension();
        await withViewer([ext], async (wf, port) => {
            wf.emit('state', { namespace: 'x', data: { items: [1, 2, 3] } });
            for (let i = 0; i < 5; i++) {
                const r = await httpGetJson(port, '/state?summary=1');
                assert.strictEqual(r.status, 200);
                assert.match(r.headers['content-type'], /application\/json/);
                assert.match(r.headers['cache-control'], /no-store/);
                assert.strictEqual(r.body.extensions.x.count, 3);
            }
            assert.strictEqual(calls.length, 1);
            wf.emit('state', { namespace: 'x', data: { items: [1] } });
            const r = await httpGetJson(port, '/state?summary=1&_t=123');
            assert.strictEqual(r.body.extensions.x.count, 1);
            assert.ok(!Number.isNaN(Date.parse(r.body.extensions.x.publishedAt)));
            assert.strictEqual(calls.length, 2);
        });
    });

    test('a namespace with no matching extension adds no entry and calls no summarize', async () => {
        const { ext, calls } = fakeExtension();
        const noHook = { id: 'y', title: 'Y', html: '', js: '' };
        await withViewer([ext, noHook], async (wf, port) => {
            wf.emit('state', { namespace: 'xIdentity', data: { items: [1] } });
            wf.emit('state', { namespace: 'y', data: { items: [1] } });
            const r = await httpGetJson(port, '/state?summary=1');
            assert.deepStrictEqual(r.body.extensions, {});
            assert.strictEqual(calls.length, 0);
        });
    });

    test('body has exactly the pinned keys; plain /state keeps the lean payload', async () => {
        const { ext } = fakeExtension();
        await withViewer([ext], async (wf, port) => {
            wf.emit('state', { namespace: 'x', data: { items: [1, 2] } });
            const s = await httpGetJson(port, '/state?summary=1');
            assert.deepStrictEqual(Object.keys(s.body).sort(), PINNED_KEYS);
            assert.strictEqual(s.body.summaryVersion, 1);
            assert.strictEqual(s.body.runId, 'run-summary-test');
            assert.strictEqual(s.body.status, 'running');
            assert.strictEqual(s.body.phase, 'Initialization');
            assert.deepStrictEqual(s.body.pause, { status: 'none', reason: null, since: null, phase: null, group: null, resumeAt: null });
            assert.strictEqual(s.body.endedAt, null);
            assert.deepStrictEqual(s.body.stats, { totalCost: 0, totalTokens: 0 });
            assert.ok(!('tree' in s.body) && !('_strings' in s.body));
            assert.deepStrictEqual(Object.keys(s.body.extensions), ['x']);
            assert.deepStrictEqual(Object.keys(s.body.extensions.x).sort(), ['count', 'publishedAt']);

            for (const url of ['/state?_t=1', '/state']) {
                const lean = await httpGetJson(port, url);
                assert.ok(Array.isArray(lean.body._strings), `${url} has _strings`);
                assert.ok(Array.isArray(lean.body.tree), `${url} has tree`);
                // The top-level summary rides the lean payload unmangled,
                // and does not turn the plain top-level fields into $refs.
                assert.strictEqual(lean.body.runId, 'run-summary-test');
                assert.deepStrictEqual(lean.body.summary, s.body);
                const resolved = resolveStringRefs(lean.body, lean.body._strings);
                assert.deepStrictEqual(resolved.summary, s.body);
            }
        });
    });

    test('core fields follow phase, pause and end with no new publish and no summarize call', async () => {
        const { ext, calls } = fakeExtension();
        await withViewer([ext], async (wf, port) => {
            wf.emit('state', { namespace: 'x', data: { items: [1] } });
            assert.strictEqual(calls.length, 1);

            wf.emit('phase', 'Build');
            let r = await httpGetJson(port, '/state?summary=1');
            assert.strictEqual(r.body.phase, 'Build');

            wf.emit('pause:requested', { reason: 'operator', phase: 'Build', group: null });
            r = await httpGetJson(port, '/state?summary=1');
            assert.strictEqual(r.body.pause.status, 'pausing');
            assert.strictEqual(r.body.pause.reason, 'operator');

            wf.emit('paused', {});
            r = await httpGetJson(port, '/state?summary=1');
            assert.strictEqual(r.body.pause.status, 'paused');
            assert.ok(r.body.pause.since);

            wf.emit('resumed');
            r = await httpGetJson(port, '/state?summary=1');
            assert.strictEqual(r.body.pause.status, 'none');

            wf.emit('activity:end', { id: 'a1', type: 'agent', usage: { total_tokens: 42 }, cost: 0.5 });
            r = await httpGetJson(port, '/state?summary=1');
            assert.deepStrictEqual(r.body.stats, { totalCost: 0.5, totalTokens: 42 });

            // Prompt-cache tokens are billed tokens: the dashboard total
            // includes them (total_tokens alone excludes them by design).
            wf.emit('activity:end', { id: 'a2', type: 'agent', usage: { input_tokens: 60, output_tokens: 40, total_tokens: 100, cache_read_input_tokens: 1000, cache_creation_input_tokens: 50 }, cost: 0.25 });
            r = await httpGetJson(port, '/state?summary=1');
            assert.deepStrictEqual(r.body.stats, { totalCost: 0.75, totalTokens: 42 + 100 + 1000 + 50 });

            wf.emit('end', { status: 'success' });
            r = await httpGetJson(port, '/state?summary=1');
            assert.strictEqual(r.body.status, 'success');
            assert.strictEqual(r.body.terminalReason, 'success');
            assert.ok(r.body.endedAt && !Number.isNaN(Date.parse(r.body.endedAt)));
            assert.ok(Date.parse(r.body.updatedAt) >= Date.parse(r.body.extensions.x.publishedAt));

            assert.strictEqual(calls.length, 1, 'core refreshes never call summarize()');
        });
    });

    test('a throwing summarize() does not break the publish; previous summary is kept', async () => {
        let shouldThrow = false;
        const { ext, calls } = fakeExtension((data) => {
            if (shouldThrow) throw new Error('boom');
            return { count: data.items.length };
        });
        const origWarn = console.warn;
        const warnings = [];
        console.warn = (...a) => { warnings.push(a.join(' ')); };
        try {
            await withViewer([ext], async (wf, port, server) => {
                wf.emit('state', { namespace: 'x', data: { items: [1, 2] } });
                const registered = sseClientRegistered(server);
                // The SSE response headers are only flushed on the first
                // broadcast, so subscribe without awaiting the response.
                let req;
                const got = new Promise((resolve, reject) => {
                    req = http.get(`http://127.0.0.1:${port}/events`, (res) => {
                        let buf = '';
                        res.on('data', (c) => {
                            buf += c;
                            if (buf.includes('"type":"state"')) resolve(buf);
                        });
                    });
                    req.on('error', reject);
                });
                await registered;
                shouldThrow = true;
                assert.doesNotThrow(() => wf.emit('state', { namespace: 'x', data: { items: [1, 2, 3, 4] } }));
                const buf = await within(got, 'the state event on the SSE stream');
                assert.match(buf, /"namespace":"x"/);
                req.destroy();

                const r = await httpGetJson(port, '/state?summary=1');
                assert.strictEqual(r.body.extensions.x.count, 2, 'previous summary kept');
                assert.strictEqual(calls.length, 2);
                // The raw published data still landed in state.extensions.
                const lean = await httpGetJson(port, '/state?_t=1');
                const resolved = resolveStringRefs(lean.body, lean.body._strings);
                assert.strictEqual(resolved.extensions.x.items.length, 4);
            });
        } finally {
            console.warn = origWarn;
        }
        assert.ok(warnings.some((w) => /summarize\(\) for namespace 'x' threw: boom/.test(w)));
    });

    test('client renderState dispatches workflow:summary:NS (null when absent) before workflow:state:NS', () => {
        const html = HTML_TEMPLATE([]);
        const start = html.indexOf('// Generic per-namespace summary hand-off');
        assert.ok(start !== -1, 'template must contain the summary hand-off block');
        const end = html.indexOf('if (isAutoScrolling)', start);
        assert.ok(end !== -1);
        const block = html.slice(start, end);
        const events = [];
        const doc = { dispatchEvent(e) { events.push([e.type, e.detail]); } };
        class FakeCustomEvent { constructor(type, init) { this.type = type; this.detail = init.detail; } }
        const run = new Function('state', 'document', 'CustomEvent', block);
        run({
            extensions: { a: { raw: 1 }, b: { raw: 2 } },
            summary: { extensions: { a: { publishedAt: 't', n: 5 } } }
        }, doc, FakeCustomEvent);
        assert.deepStrictEqual(events, [
            ['workflow:summary:a', { publishedAt: 't', n: 5 }],
            ['workflow:summary:b', null],
            ['workflow:state:a', { raw: 1 }],
            ['workflow:state:b', { raw: 2 }]
        ]);
        // A frozen state with no summary at all (e.g. an older persisted
        // run) dispatches null summaries and does not throw.
        events.length = 0;
        run({ extensions: { a: {} } }, doc, FakeCustomEvent);
        assert.deepStrictEqual(events, [['workflow:summary:a', null], ['workflow:state:a', {}]]);
    });

    describe('history backfill of missing extension summaries', () => {
        const summarizeExt = (calls) => ({
            id: 'x', title: 'X', html: '', js: '',
            summarize(data) { calls.push(data); return { count: data.items.length }; }
        });
        const embedded = (html) => {
            const m = html.match(/\n    renderState\((.*)\);/);
            assert.ok(m, 'history html must embed the frozen state');
            return JSON.parse(m[1]);
        };
        const silent = { warn() {} };

        test('backfills a pre-summary frozen state with endedAt as publishedAt', () => {
            const calls = [];
            const state = { runId: 'r1', status: 'success', endedAt: 'E', updatedAt: 'U', extensions: { x: { items: [1, 2, 3] } } };
            const out = embedded(HTML_TEMPLATE([summarizeExt(calls)], { history: true, state }));
            assert.deepStrictEqual(out.summary.extensions.x, { publishedAt: 'E', count: 3 });
            assert.strictEqual(out.summary.runId, 'r1');
        });

        test('publishedAt falls back to updatedAt, then null', () => {
            const e = summarizeExt([]);
            const a = backfillExtensionSummaries({ updatedAt: 'U', extensions: { x: { items: [] } } }, [e], silent);
            assert.strictEqual(a.summary.extensions.x.publishedAt, 'U');
            const b = backfillExtensionSummaries({ extensions: { x: { items: [] } } }, [e], silent);
            assert.strictEqual(b.summary.extensions.x.publishedAt, null);
        });

        test('never overwrites an existing entry and does not call summarize for it', () => {
            const calls = [];
            const state = { endedAt: 'E', extensions: { x: { items: [1] } }, summary: { extensions: { x: { publishedAt: 'old', count: 99 } } } };
            const before = JSON.stringify(state);
            const out = embedded(HTML_TEMPLATE([summarizeExt(calls)], { history: true, state }));
            assert.deepStrictEqual(out, state);
            assert.strictEqual(calls.length, 0);
            assert.strictEqual(JSON.stringify(state), before);
        });

        test('adds an extensions map to a summary that has none, keeping other fields', () => {
            const state = { endedAt: 'E', extensions: { x: { items: [1] } }, summary: { status: 'success' } };
            const out = backfillExtensionSummaries(state, [summarizeExt([])], silent);
            assert.strictEqual(out.summary.status, 'success');
            assert.strictEqual(out.summary.extensions.x.count, 1);
        });

        test('does not mutate its input', () => {
            const state = { endedAt: 'E', extensions: { x: { items: [1, 2] } } };
            const snapshot = JSON.parse(JSON.stringify(state));
            const out = backfillExtensionSummaries(state, [summarizeExt([])], silent);
            assert.deepStrictEqual(state, snapshot);
            assert.notStrictEqual(out, state);
        });

        test('a throwing summarize() still renders, leaves no entry, and warns', () => {
            const warnings = [];
            const ext = { id: 'x', summarize() { throw new Error('boom'); } };
            const state = { endedAt: 'E', extensions: { x: { items: [1] } } };
            const out = backfillExtensionSummaries(state, [ext], { warn: (m) => warnings.push(m) });
            assert.strictEqual(out.summary, undefined);
            assert.ok(warnings.some((w) => /threw: boom/.test(w)));
            const origWarn = console.warn;
            const seen = [];
            console.warn = (...a) => { seen.push(a.join(' ')); };
            try {
                const html = HTML_TEMPLATE([ext], { history: true, state });
                assert.ok(html.includes('<html'));
                assert.strictEqual(embedded(html).summary, undefined);
            } finally { console.warn = origWarn; }
            assert.ok(seen.some((w) => /threw: boom/.test(w)), 'warning logged');
        });

        test('unregistered namespace or extension without summarize() gets no entry', () => {
            const state = { extensions: { y: { items: [1] }, z: { items: [1] } } };
            const out = backfillExtensionSummaries(state, [summarizeExt([]), { id: 'z' }], silent);
            assert.strictEqual(out, state);
        });

        test('live-mode output embeds no frozen state', () => {
            const html = HTML_TEMPLATE([summarizeExt([])]);
            assert.ok(!html.includes('data-view="history"'));
            assert.ok(html.includes('new EventSource'));
        });
    });

    describe('live SSE state push carries the summary before the state event', () => {
        function runOnmessage(messages) {
            const html = HTML_TEMPLATE([]);
            const start = html.indexOf('source.onmessage = (e) => {');
            assert.ok(start !== -1, 'live template must contain the onmessage handler');
            const end = html.indexOf('};', html.indexOf('schedulePoll();', start)) + 2;
            const handler = html.slice(start, end);
            const events = [];
            const counter = { count: 0 };
            const document = { dispatchEvent(e) { events.push([e.type, e.detail]); } };
            class FakeCustomEvent { constructor(type, init) { this.type = type; this.detail = init.detail; } }
            const body = `const source = {}; function schedulePoll() { counter.count++; } ${handler} return source;`;
            const source = new Function('document', 'CustomEvent', 'counter', body)(document, FakeCustomEvent, counter);
            for (const m of messages) source.onmessage({ data: JSON.stringify(m) });
            return { events, polls: counter.count };
        }

        test('dispatches workflow:summary:NS then workflow:state:NS', () => {
            const { events, polls } = runOnmessage([
                { type: 'state', payload: { namespace: 'a', data: { raw: 1 }, summary: { publishedAt: 't', n: 5 } } }
            ]);
            assert.deepStrictEqual(events, [['workflow:summary:a', { publishedAt: 't', n: 5 }], ['workflow:state:a', { raw: 1 }]]);
            assert.strictEqual(polls, 1);
        });

        test('absent summary dispatches null first; non-state events dispatch nothing but still poll', () => {
            const { events, polls } = runOnmessage([
                { type: 'state', payload: { namespace: 'a', data: { raw: 1 } } },
                { type: 'update' }
            ]);
            assert.deepStrictEqual(events, [['workflow:summary:a', null], ['workflow:state:a', { raw: 1 }]]);
            assert.strictEqual(polls, 2);
        });

        function captureStateFrame(port) {
            let req;
            const got = new Promise((resolve, reject) => {
                req = http.get(`http://127.0.0.1:${port}/events`, (res) => {
                    let buf = '';
                    res.on('data', (c) => {
                        buf += c;
                        const m = buf.match(/data: (\{"type":"state".*\})\n\n/);
                        if (m) resolve(JSON.parse(m[1]));
                    });
                });
                req.on('error', reject);
            });
            return { got, close: () => req.destroy() };
        }

        test('server frame payload.summary equals the /state?summary=1 entry; null without an extension', async () => {
            const { ext } = fakeExtension();
            await withViewer([ext], async (wf, port, server) => {
                const registered = sseClientRegistered(server);
                const cap = captureStateFrame(port);
                await registered;
                const data = { items: [1, 2, 3] };
                wf.emit('state', { namespace: 'x', data });
                const frame = await within(cap.got, 'the state frame of namespace x');
                cap.close();
                const r = await httpGetJson(port, '/state?summary=1');
                assert.deepStrictEqual(frame.payload.summary, r.body.extensions.x);
                assert.strictEqual(frame.payload.namespace, 'x');
                assert.deepStrictEqual(frame.payload.data, data);

                const registered2 = sseClientRegistered(server);
                const cap2 = captureStateFrame(port);
                await registered2;
                wf.emit('state', { namespace: 'nope', data: { k: 1 } });
                const frame2 = await within(cap2.got, 'the state frame of namespace nope');
                cap2.close();
                assert.strictEqual(frame2.payload.summary, null);
                assert.strictEqual(frame2.payload.namespace, 'nope');
                assert.deepStrictEqual(frame2.payload.data, { k: 1 });
            });
        });
    });

    test('core summary code names no extension', () => {
        const src = fs.readFileSync(path.join(__dirname, '../src/viewer/run-summary.mjs'), 'utf8');
        for (const word of ['beads', 'sprint', 'computeSprintProgress', 'closed', 'required', 'goalMax']) {
            assert.ok(!new RegExp(`\\b${word}\\b`, 'i').test(src), `run-summary.mjs must not mention '${word}'`);
        }
    });
});

describe('viewer run summary timing (startedAt / elapsedMs / durationMs)', () => {
    test('running: ISO startedAt, elapsedMs > 0 and growing between reads; at end elapsedMs equals durationMs', async () => {
        await withViewer([], async (wf, port) => {
            const a = await httpGetJson(port, '/state?summary=1');
            assert.strictEqual(typeof a.body.startedAt, 'string');
            assert.ok(!Number.isNaN(Date.parse(a.body.startedAt)));
            assert.match(a.body.startedAt, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/);
            await new Promise((r) => setTimeout(r, 30));
            const b = await httpGetJson(port, '/state?summary=1');
            await new Promise((r) => setTimeout(r, 30));
            const c = await httpGetJson(port, '/state?summary=1');
            assert.ok(b.body.elapsedMs > 0, 'elapsedMs > 0 while running');
            assert.ok(c.body.elapsedMs > b.body.elapsedMs, 'elapsedMs grows between reads');
            assert.strictEqual(b.body.durationMs, b.body.elapsedMs);
            wf.emit('end', { status: 'completed', result: {} });
            await new Promise((r) => setTimeout(r, 30));
            const d = await httpGetJson(port, '/state?summary=1');
            const e = await httpGetJson(port, '/state?summary=1');
            assert.strictEqual(d.body.status, 'completed');
            assert.ok(d.body.durationMs > 0);
            assert.strictEqual(d.body.elapsedMs, d.body.durationMs);
            assert.strictEqual(e.body.elapsedMs, d.body.elapsedMs, 'frozen once ended');
            assert.strictEqual(e.body.startedAt, a.body.startedAt);
        });
    });

    test('summary payload is never lean-encoded: no ref marker, no _strings, even though startedAt repeats in state', async () => {
        await withViewer([], async (wf, port) => {
            wf.emit('state', { namespace: 'x', data: { items: [1] } });
            const s = await httpGetJson(port, '/state?summary=1');
            const raw = JSON.stringify(s.body);
            assert.ok(!raw.includes('_strings'));
            assert.ok(!raw.includes('$ref'));
            assert.strictEqual(typeof s.body.startedAt, 'string');
            assert.ok(!Number.isNaN(Date.parse(s.body.startedAt)));
            // startedAt also appears in the raw state (state.startedAt and the
            // first phase's phaseStartedAt) -- the dedupe case that leaks.
            const full = await httpGetJson(port, '/state');
            assert.ok(JSON.stringify(full.body).includes('_strings'));
        });
    });
});
