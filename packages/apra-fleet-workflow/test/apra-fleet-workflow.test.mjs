import { test, describe } from 'node:test';
import assert from 'node:assert';
import { FleetWorkflow } from '../src/workflow/index.mjs';
import { CancelledError } from '../src/workflow/errors.mjs';
import { createSchemaValidatedFakeApi } from './schema-validated-fake-api.mjs';

// apra-fleet-j918.8.11: every `new FleetWorkflow({})` in THIS file passes a
// literally empty `fleetApi` -- deliberately kept that way for
// sequential()/pipeline()/parallel()/transform()/createContext(), which are
// verified below to be pure workflow-primitive tests: none of them ever call
// `wf.agent()`, `wf.command()`, or trigger `_getMemberPricing()` (the only
// three places FleetWorkflow touches `this.fleetApi`, per
// src/workflow/index.mjs), so an empty object is exactly as good as any
// schema-validated fake for them -- there is nothing on `fleetApi` for these
// tests to ever call. The describe block at the bottom of this file
// ("FleetWorkflow.agent()/command() against a schema-validated fleetApi") is
// the one place in this file that actually dispatches through `fleetApi`,
// and it is wired to `createSchemaValidatedFakeApi()` (schema-validated-fake-api.mjs)
// instead of `{}` for exactly that reason.

// NOTE: sequential()/parallel() used to accept a variadic list of per-stage
// processors (sequential) or an array of thunks (parallel). That contract was
// replaced by the current single-processor signature
// `sequential(items, processor, opts)` / `parallel(items, processor, opts)`
// (see src/workflow/index.mjs). sequential() now rejects extra positional
// arguments loudly (TypeError) instead of silently dropping them, and the
// documented multi-stage form lives on as `pipeline(items, ...stages)`
// (apra-fleet-unw.6, findings F7/F8).

describe('FleetWorkflow.sequential()', () => {
    test('executes the processor for each item in order and returns results', async () => {
        const wf = new FleetWorkflow({});
        const items = [10, 20];
        const seenIndexes = [];

        const processor = async (item, idx, allItems) => {
            seenIndexes.push(idx);
            assert.strictEqual(allItems, items);
            return item + 1;
        };

        const result = await wf.sequential(items, processor);

        assert.deepStrictEqual(result, [11, 21]);
        assert.deepStrictEqual(seenIndexes, [0, 1]);
    });

    test('with continueOnError:true, substitutes null for a failed item and continues', async () => {
        const wf = new FleetWorkflow({});
        const items = [1, 2, 3];

        const result = await wf.sequential(items, async (item) => {
            if (item === 2) {
                throw new Error('Deliberate failure for item 2');
            }
            return item * 2;
        }, { continueOnError: true });

        assert.deepStrictEqual(result, [2, null, 6]);
    });

    test('without continueOnError, rethrows on the first failure', async () => {
        const wf = new FleetWorkflow({});

        await assert.rejects(
            () => wf.sequential([1, 2, 3], async (item) => {
                if (item === 2) {
                    throw new Error('boom');
                }
                return item;
            }),
            /boom/
        );
    });

    test('without continueOnError, the rethrown error carries partialResults for items completed before the failure', async () => {
        const wf = new FleetWorkflow({});

        await assert.rejects(
            () => wf.sequential([1, 2, 3], async (item) => {
                if (item === 2) {
                    throw new Error('boom');
                }
                return item * 10;
            }),
            (err) => {
                assert.match(err.message, /boom/);
                assert.deepStrictEqual(err.partialResults, [10]);
                return true;
            }
        );
    });

    test('(F7) sequential(items, fn1, fn2) -- the old multi-stage form -- throws a TypeError instead of silently dropping fn2', async () => {
        const wf = new FleetWorkflow({});
        const stage1Calls = [];
        const stage2Calls = [];

        const stage1 = async (item) => { stage1Calls.push(item); return item; };
        const stage2 = async (item) => { stage2Calls.push(item); return item; };

        await assert.rejects(
            () => wf.sequential([1, 2, 3], stage1, stage2),
            TypeError
        );
        // The stray 4th positional argument must be rejected before any
        // processing happens -- neither stage should have been invoked.
        assert.deepStrictEqual(stage1Calls, []);
        assert.deepStrictEqual(stage2Calls, []);
    });

    test('sequential(items, notAFunction) throws a TypeError', async () => {
        const wf = new FleetWorkflow({});
        await assert.rejects(() => wf.sequential([1, 2], 'not-a-function'), TypeError);
    });

    test('sequential(items, fn, notAPlainObject) throws a TypeError', async () => {
        const wf = new FleetWorkflow({});
        await assert.rejects(() => wf.sequential([1, 2], async (i) => i, ['not', 'an', 'object']), TypeError);
        await assert.rejects(() => wf.sequential([1, 2], async (i) => i, 'nope'), TypeError);
    });

    test('sequential() with more than 3 arguments throws a TypeError even when trailing args are innocuous', async () => {
        const wf = new FleetWorkflow({});
        await assert.rejects(() => wf.sequential([1, 2], async (i) => i, {}, {}), TypeError);
    });
});

describe('FleetWorkflow.pipeline()', () => {
    test('runs every stage in order for each item, piping each stage output into the next stage input', async () => {
        const wf = new FleetWorkflow({});
        const callOrder = [];

        const stage1 = async (item) => { callOrder.push(`stage1:${item}`); return item + 1; };
        const stage2 = async (item) => { callOrder.push(`stage2:${item}`); return item * 2; };
        const stage3 = async (item) => { callOrder.push(`stage3:${item}`); return `final:${item}`; };

        const result = await wf.pipeline([1, 2], stage1, stage2, stage3);

        assert.deepStrictEqual(result, ['final:4', 'final:6']);
        assert.deepStrictEqual(callOrder, [
            'stage1:1', 'stage2:2', 'stage3:4',
            'stage1:2', 'stage2:3', 'stage3:6'
        ]);
    });

    test('validates that every stage argument is a function', async () => {
        const wf = new FleetWorkflow({});
        await assert.rejects(
            () => wf.pipeline([1, 2], async (i) => i, 'not-a-function'),
            TypeError
        );
    });

    test('requires at least one stage function', async () => {
        const wf = new FleetWorkflow({});
        await assert.rejects(() => wf.pipeline([1, 2]), TypeError);
    });

    test('without continueOnError, rethrows on the first failure with partialResults attached', async () => {
        const wf = new FleetWorkflow({});
        await assert.rejects(
            () => wf.pipeline([1, 2, 3],
                async (item) => item,
                async (item) => { if (item === 2) throw new Error('stage2 boom'); return item * 10; }
            ),
            (err) => {
                assert.match(err.message, /stage2 boom/);
                assert.deepStrictEqual(err.partialResults, [10]);
                return true;
            }
        );
    });

    test('with continueOnError:true, substitutes null for a failed item and continues', async () => {
        const wf = new FleetWorkflow({});
        const result = await wf.pipeline([1, 2, 3],
            async (item) => item,
            async (item) => { if (item === 2) throw new Error('boom'); return item * 10; },
            { continueOnError: true }
        );
        assert.deepStrictEqual(result, [10, null, 30]);
    });
});

describe('FleetWorkflow.parallel()', () => {
    test('runs the processor for each item concurrently and returns results in item order', async () => {
        const wf = new FleetWorkflow({});
        const items = ['a', 'b', 'c'];

        const result = await wf.parallel(items, async (item) => `done:${item}`);

        assert.deepStrictEqual(result, ['done:a', 'done:b', 'done:c']);
    });

    test('with continueOnError:true, substitutes null for failed items', async () => {
        const wf = new FleetWorkflow({});
        const items = ['success 1', 'fail', 'success 3'];

        const result = await wf.parallel(items, async (item) => {
            if (item === 'fail') {
                throw new Error('fail');
            }
            return item;
        }, { continueOnError: true });

        assert.deepStrictEqual(result, ['success 1', null, 'success 3']);
    });

    test('without continueOnError, rejects on the first failure', async () => {
        const wf = new FleetWorkflow({});

        await assert.rejects(
            () => wf.parallel(['ok', 'bad'], async (item) => {
                if (item === 'bad') {
                    throw new Error('bad');
                }
                return item;
            }),
            /bad/
        );
    });
});

describe('FleetWorkflow.transform()', () => {
    test('runs the provided function against the context and returns its result', async () => {
        const wf = new FleetWorkflow({});
        const result = await wf.transform('uppercase', (str) => str.toUpperCase(), 'apra');
        assert.strictEqual(result, 'APRA');
    });

    test('defaults to an identity function when none is provided', async () => {
        const wf = new FleetWorkflow({});
        const result = await wf.transform('identity', undefined, { a: 1 });
        assert.deepStrictEqual(result, { a: 1 });
    });
});

describe('FleetWorkflow.createContext()', () => {
    test('returns the correct globals for a workflow script', () => {
        const wf = new FleetWorkflow({}, { custom: 'arg' });
        const ctx = wf.createContext();

        assert.strictEqual(typeof ctx.agent, 'function');
        assert.strictEqual(typeof ctx.command, 'function');
        assert.strictEqual(typeof ctx.sequential, 'function');
        assert.strictEqual(typeof ctx.pipeline, 'function');
        assert.strictEqual(typeof ctx.parallel, 'function');
        assert.strictEqual(typeof ctx.transform, 'function');
        assert.strictEqual(typeof ctx.nullTransform, 'function');
        assert.strictEqual(typeof ctx.log, 'function');
        assert.strictEqual(typeof ctx.phase, 'function');
        assert.strictEqual(typeof ctx.publishState, 'function');
        assert.strictEqual(typeof ctx.workflow, 'function');
        assert.strictEqual(typeof ctx.group, 'function');
        assert.strictEqual(typeof ctx.endGroup, 'function');

        assert.deepStrictEqual(ctx.args, { custom: 'arg' });

        assert.strictEqual(typeof ctx.budget.spent, 'function');
        assert.strictEqual(typeof ctx.budget.remaining, 'function');
        assert.strictEqual(ctx.budget.total, null);
        assert.strictEqual(ctx.budget.remaining(), Infinity);
        assert.strictEqual(ctx.budget.spent(), 0);
    });
});

// apra-fleet-j918.8.11: the only call sites in this file that actually
// dispatch through `fleetApi` -- wired to createSchemaValidatedFakeApi()
// (not `{}`) so a rename or a newly-required/dropped field on the real
// execute_prompt/execute_command MCP tools (src/tools/*) makes these tests
// fail loudly instead of silently continuing to pass against a stale shape.
describe('FleetWorkflow dispatch cancellation', () => {
    for (const [primitive, dispatch] of [['agent', 'executePrompt'], ['command', 'executeCommand']]) {
        for (const source of ['operator stop', 'caller abort']) {
            test(`${primitive} with a caller signal honors ${source}`, async () => {
                const caller = new AbortController();
                const started = Promise.withResolvers();
                const wf = new FleetWorkflow({
                    [dispatch]({ signal }) {
                        return new Promise((_resolve, reject) => {
                            signal.addEventListener('abort', () => {
                                reject(Object.assign(new Error('Dispatch aborted'), { code: 'ABORTED' }));
                            }, { once: true });
                            started.resolve(signal);
                        });
                    }
                });
                const run = wf.runWithContext({}, (ctx) => ctx[primitive]('task', {
                    member_name: 'worker', signal: caller.signal
                }));
                const cancelled = assert.rejects(run, CancelledError);

                try {
                    const signal = await started.promise;
                    assert.strictEqual(signal.aborted, false);
                    if (source === 'operator stop') {
                        wf.requestStop('Stopped by operator');
                        assert.strictEqual(caller.signal.aborted, false);
                    } else {
                        caller.abort();
                    }
                    assert.strictEqual(signal.aborted, true, `${source} must abort the pending dispatch`);
                } finally {
                    caller.abort();
                    await cancelled;
                }
            });
        }
    }
});

describe('FleetWorkflow.agent()/command() against a schema-validated fleetApi', () => {
    test('agent() builds a payload that still matches the real execute_prompt tool schema', async () => {
        const fakeApi = createSchemaValidatedFakeApi();
        const wf = new FleetWorkflow(fakeApi);

        const result = await wf.agent('hello there', { member_name: 'fake-member' });

        assert.strictEqual(result, 'fake response');
        assert.strictEqual(fakeApi.calls.executePrompt.length, 1);
        assert.strictEqual(fakeApi.calls.executePrompt[0].member_name, 'fake-member');
        assert.strictEqual(fakeApi.calls.executePrompt[0].prompt, 'hello there');
    });

    test('agent() passes kb_off through to execute_prompt, and sends none when unset', async () => {
        const fakeApi = createSchemaValidatedFakeApi();
        const wf = new FleetWorkflow(fakeApi);

        await wf.agent('kb off', { member_name: 'fake-member', kb_off: true, sprint_id: 'feat/x' });
        await wf.agent('kb on', { member_name: 'fake-member' });

        assert.strictEqual(fakeApi.calls.executePrompt[0].kb_off, true);
        assert.strictEqual(fakeApi.calls.executePrompt[0].sprint_id, 'feat/x');
        assert.ok(!('kb_off' in fakeApi.calls.executePrompt[1]), 'kb_off must not be sent when unset');
    });

    test('command() builds a payload that still matches the real execute_command tool schema', async () => {
        const fakeApi = createSchemaValidatedFakeApi();
        const wf = new FleetWorkflow(fakeApi);

        const result = await wf.command('echo hi', { member_name: 'fake-member' });

        assert.strictEqual(result, 'fake command output');
        assert.strictEqual(fakeApi.calls.executeCommand.length, 1);
        assert.strictEqual(fakeApi.calls.executeCommand[0].member_name, 'fake-member');
        assert.strictEqual(fakeApi.calls.executeCommand[0].command, 'echo hi');
    });
});
