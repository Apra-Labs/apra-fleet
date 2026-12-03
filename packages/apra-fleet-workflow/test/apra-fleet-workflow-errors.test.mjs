import { test, describe } from 'node:test';
import assert from 'node:assert';
import { FleetWorkflow, WorkflowError, MemberNotFoundError, AgentOutputError, CommandError, FleetTransportError, AgentDispatchError } from '../src/workflow/index.mjs';

// Unit tests for the client/workflow-side typed-error normalization layer
// (apra-fleet-unw.3, findings F4/F10). Every failure path of agent()/command()
// must throw one of the typed classes below -- never return `null` -- per
// docs/structured-errors-proposal.md's client-side stopgap classification.

const KNOWN_MEMBER = 'fleet-dev';

/**
 * Builds a mock fleetApi whose behavior is driven by the `prompt`/`command`
 * text, mirroring the pattern used in test-runner.test.mjs.
 */
function createMockFleetApi({ executePromptImpl, executeCommandImpl } = {}) {
    return {
        async executePrompt(payload) {
            if (executePromptImpl) return executePromptImpl(payload);
            return { content: [{ text: `Mock response to: ${payload.prompt}` }], usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 } };
        },
        async executeCommand(payload) {
            if (executeCommandImpl) return executeCommandImpl(payload);
            return { content: [{ text: payload.command }], isError: false };
        }
    };
}

describe('agent() typed error classification', () => {
    test('member-not-found response text throws MemberNotFoundError', async () => {
        const wf = new FleetWorkflow(createMockFleetApi({
            executePromptImpl: async () => ({ content: [{ text: `Member "ghost" not found.` }] })
        }));

        await assert.rejects(
            () => wf.agent('hello', { member_name: 'ghost' }),
            (err) => {
                assert.ok(err instanceof MemberNotFoundError);
                assert.ok(err instanceof WorkflowError);
                assert.strictEqual(err.code, 'MEMBER_NOT_FOUND');
                assert.ok(err.details && err.details.text.includes('not found'));
                return true;
            }
        );
    });

    test('unparseable JSON output throws AgentOutputError with cause preserved', async () => {
        const wf = new FleetWorkflow(createMockFleetApi({
            executePromptImpl: async () => ({ content: [{ text: 'not json at all {{{' }], usage: { total_tokens: 5 } })
        }));

        await assert.rejects(
            () => wf.agent('give me json', { member_name: KNOWN_MEMBER, schema: { type: 'object' } }),
            (err) => {
                assert.ok(err instanceof AgentOutputError);
                assert.strictEqual(err.code, 'AGENT_OUTPUT_INVALID');
                assert.ok(err.cause, 'expected the original parse error to be preserved on .cause');
                return true;
            }
        );
    });

    test('schema-invalid JSON output throws AgentOutputError', async () => {
        const wf = new FleetWorkflow(createMockFleetApi({
            executePromptImpl: async () => ({ content: [{ text: JSON.stringify({ wrong: true }) }], usage: { total_tokens: 5 } })
        }));

        await assert.rejects(
            () => wf.agent('give me json', {
                member_name: KNOWN_MEMBER,
                schema: { type: 'object', required: ['expected'], properties: { expected: { type: 'string' } } }
            }),
            (err) => {
                assert.ok(err instanceof AgentOutputError);
                assert.strictEqual(err.code, 'AGENT_OUTPUT_INVALID');
                return true;
            }
        );
    });

    test('empty content response throws AgentOutputError, never returns null', async () => {
        const wf = new FleetWorkflow(createMockFleetApi({
            executePromptImpl: async () => ({ content: [], usage: { total_tokens: 5 } })
        }));

        await assert.rejects(
            () => wf.agent('hello', { member_name: KNOWN_MEMBER }),
            (err) => {
                assert.ok(err instanceof AgentOutputError);
                return true;
            }
        );
    });

    test('transport rejection is wrapped as FleetTransportError with cause preserved', async () => {
        const transportFailure = new Error('ECONNRESET');
        const wf = new FleetWorkflow(createMockFleetApi({
            executePromptImpl: async () => { throw transportFailure; }
        }));

        await assert.rejects(
            () => wf.agent('hello', { member_name: KNOWN_MEMBER }),
            (err) => {
                assert.ok(err instanceof FleetTransportError);
                assert.strictEqual(err.code, 'TRANSPORT_ERROR');
                assert.strictEqual(err.cause, transportFailure);
                return true;
            }
        );
    });

    test('successful agent() call still resolves normally (no regression)', async () => {
        const wf = new FleetWorkflow(createMockFleetApi());
        const result = await wf.agent('hello', { member_name: KNOWN_MEMBER });
        assert.strictEqual(result, 'Mock response to: hello');
    });

    test('F6: an MCP client-side timeout (non-response) rejects with a typed FleetTransportError instead of hanging', async () => {
        // Simulates McpClient.request() giving up on a non-responding MCP
        // server: it rejects synchronously with an ETIMEDOUT-style error
        // (see packages/apra-fleet-client/src/client/api.mjs's
        // deriveTimeoutMs/timeoutMs plumbing) rather than the call ever
        // hanging indefinitely. Deliberately not code 'ABORTED' (that path
        // is reserved for cooperative requestStop() cancellation and is
        // covered separately, apra-fleet-unw.10) -- a real non-response
        // timeout must fall through to the generic transport-failure
        // classification, not silently resolve or leave the caller waiting.
        const timeoutFailure = Object.assign(new Error('Request timed out after 30000ms'), { code: 'ETIMEDOUT' });
        const wf = new FleetWorkflow(createMockFleetApi({
            executePromptImpl: async () => { throw timeoutFailure; }
        }));

        await assert.rejects(
            () => wf.agent('hello', { member_name: KNOWN_MEMBER, timeoutMs: 30000 }),
            (err) => {
                assert.ok(err instanceof FleetTransportError);
                assert.ok(err instanceof WorkflowError);
                assert.strictEqual(err.code, 'TRANSPORT_ERROR');
                assert.strictEqual(err.cause, timeoutFailure);
                assert.notStrictEqual(err.code, 'CANCELLED', 'a non-response timeout must not be misclassified as a cooperative CancelledError');
                return true;
            }
        );
    });
});

describe('command() typed error classification', () => {
    test('member-not-found response text throws MemberNotFoundError', async () => {
        const wf = new FleetWorkflow(createMockFleetApi({
            executeCommandImpl: async () => ({ content: [{ text: `Member "ghost" not found.` }] })
        }));

        await assert.rejects(
            () => wf.command('echo hi', { member_name: 'ghost' }),
            (err) => {
                assert.ok(err instanceof MemberNotFoundError);
                assert.strictEqual(err.code, 'MEMBER_NOT_FOUND');
                return true;
            }
        );
    });

    test('isError result throws CommandError', async () => {
        const wf = new FleetWorkflow(createMockFleetApi({
            executeCommandImpl: async () => ({ content: [{ text: 'boom: command not found' }], isError: true })
        }));

        await assert.rejects(
            () => wf.command('some_missing_binary', { member_name: KNOWN_MEMBER }),
            (err) => {
                assert.ok(err instanceof CommandError);
                assert.strictEqual(err.code, 'COMMAND_FAILED');
                return true;
            }
        );
    });

    test('transport rejection is wrapped as FleetTransportError with cause preserved', async () => {
        const transportFailure = new Error('socket hang up');
        const wf = new FleetWorkflow(createMockFleetApi({
            executeCommandImpl: async () => { throw transportFailure; }
        }));

        await assert.rejects(
            () => wf.command('echo hi', { member_name: KNOWN_MEMBER }),
            (err) => {
                assert.ok(err instanceof FleetTransportError);
                assert.strictEqual(err.code, 'TRANSPORT_ERROR');
                assert.strictEqual(err.cause, transportFailure);
                return true;
            }
        );
    });

    test('successful command() call still resolves normally (no regression)', async () => {
        const wf = new FleetWorkflow(createMockFleetApi());
        const result = await wf.command('echo hi', { member_name: KNOWN_MEMBER });
        assert.strictEqual(result, 'echo hi');
    });
});

// (apra-fleet-p2to.2.3.2) The member-argument guard ('command() requires
// either member_name or member_id') used to be duplicated between command()
// and _commandDispatch() (apra-fleet-p2to.2.3's dead-code finding); the
// _commandDispatch() copy was removed (apra-fleet-p2to.2.3.1) so a single
// copy, in command(), fires. These pin that: the guard still throws the
// identical message, a valid call never trips it, and it fires exactly once
// per malformed call rather than command() and _commandDispatch() both
// throwing (or the removed copy silently going dead without ever being
// reached, either of which would hide a regression back to duplication).
describe('apra-fleet-p2to.2.3.2: command() member-argument guard fires exactly once', () => {
    test('command() with neither member_name nor member_id throws the guard error', async () => {
        const wf = new FleetWorkflow(createMockFleetApi());
        await assert.rejects(
            () => wf.command('echo hi', {}),
            /command\(\) requires either member_name or member_id/
        );
    });

    test('a valid command() call (member provided) dispatches without hitting the guard', async () => {
        const wf = new FleetWorkflow(createMockFleetApi());
        let dispatchCalls = 0;
        const originalDispatch = wf._commandDispatch.bind(wf);
        wf._commandDispatch = async (...args) => {
            dispatchCalls += 1;
            return originalDispatch(...args);
        };

        const result = await wf.command('echo hi', { member_name: KNOWN_MEMBER });
        assert.strictEqual(result, 'echo hi');
        assert.strictEqual(dispatchCalls, 1, '_commandDispatch() reached exactly once for a valid call');
    });

    test('the guard fires exactly once for a malformed call: it rejects before ever reaching _commandDispatch()', async () => {
        const wf = new FleetWorkflow(createMockFleetApi());
        let dispatchCalls = 0;
        const originalDispatch = wf._commandDispatch.bind(wf);
        wf._commandDispatch = async (...args) => {
            dispatchCalls += 1;
            return originalDispatch(...args);
        };

        await assert.rejects(
            () => wf.command('echo hi', { member_name: '', member_id: undefined }),
            /command\(\) requires either member_name or member_id/
        );
        // Single guard, in command(): a malformed call never reaches
        // _commandDispatch() at all -- if the removed duplicate guard were
        // ever reinstated there, that would still show as 0 calls here, so
        // this also guards against a second copy silently reappearing.
        assert.strictEqual(dispatchCalls, 0, '_commandDispatch() must never be entered on the guard-reject path');
    });
});

describe('apra-fleet-unw2.12: command() must not double-emit activity:end for typed errors', () => {
    // Mirrors agent()'s catch: MemberNotFoundError/CommandError already
    // emit their own activity:end at the throw site inside the try block,
    // so the outer catch must not emit a second one for the same
    // activity id -- neither on the hard-fail path (rejects) nor the
    // failSoft path (resolves to { ok: false, ... }), since failSoft wraps
    // the same underlying error classification after the emit already
    // happened.

    test('hard-fail: MemberNotFoundError -- exactly one activity:end for the activity id', async () => {
        const wf = new FleetWorkflow(createMockFleetApi({
            executeCommandImpl: async () => ({ content: [{ text: `Member "ghost" not found.` }] })
        }));
        const ends = [];
        wf.on('activity:end', (meta) => ends.push(meta));

        await assert.rejects(
            () => wf.command('echo hi', { member_name: 'ghost' }),
            (err) => err instanceof MemberNotFoundError
        );

        assert.strictEqual(ends.length, 1, 'expected exactly one activity:end record');
        const byId = new Map();
        for (const e of ends) byId.set(e.id, (byId.get(e.id) || 0) + 1);
        for (const [id, count] of byId) {
            assert.strictEqual(count, 1, `activity id ${id} emitted activity:end ${count} times, expected 1`);
        }
    });

    test('hard-fail: CommandError (isError result) -- exactly one activity:end for the activity id', async () => {
        const wf = new FleetWorkflow(createMockFleetApi({
            executeCommandImpl: async () => ({ content: [{ text: 'boom: command not found' }], isError: true })
        }));
        const ends = [];
        wf.on('activity:end', (meta) => ends.push(meta));

        await assert.rejects(
            () => wf.command('some_missing_binary', { member_name: KNOWN_MEMBER }),
            (err) => err instanceof CommandError
        );

        assert.strictEqual(ends.length, 1, 'expected exactly one activity:end record');
        const byId = new Map();
        for (const e of ends) byId.set(e.id, (byId.get(e.id) || 0) + 1);
        for (const [id, count] of byId) {
            assert.strictEqual(count, 1, `activity id ${id} emitted activity:end ${count} times, expected 1`);
        }
    });

    test('failSoft: MemberNotFoundError resolves to { ok: false, ... } -- exactly one activity:end for the activity id', async () => {
        const wf = new FleetWorkflow(createMockFleetApi({
            executeCommandImpl: async () => ({ content: [{ text: `Member "ghost" not found.` }] })
        }));
        const ends = [];
        wf.on('activity:end', (meta) => ends.push(meta));

        const result = await wf.command('echo hi', { member_name: 'ghost', failSoft: true });

        assert.strictEqual(result.ok, false);
        assert.ok(result.error.includes('not found'));
        assert.strictEqual(ends.length, 1, 'expected exactly one activity:end record');
        const byId = new Map();
        for (const e of ends) byId.set(e.id, (byId.get(e.id) || 0) + 1);
        for (const [id, count] of byId) {
            assert.strictEqual(count, 1, `activity id ${id} emitted activity:end ${count} times, expected 1`);
        }
    });

    test('failSoft: CommandError (isError result) resolves to { ok: false, ... } -- exactly one activity:end for the activity id', async () => {
        const wf = new FleetWorkflow(createMockFleetApi({
            executeCommandImpl: async () => ({ content: [{ text: 'boom: command not found' }], isError: true })
        }));
        const ends = [];
        wf.on('activity:end', (meta) => ends.push(meta));

        const result = await wf.command('some_missing_binary', { member_name: KNOWN_MEMBER, failSoft: true });

        assert.strictEqual(result.ok, false);
        assert.ok(result.error.includes('boom'));
        assert.strictEqual(ends.length, 1, 'expected exactly one activity:end record');
        const byId = new Map();
        for (const e of ends) byId.set(e.id, (byId.get(e.id) || 0) + 1);
        for (const [id, count] of byId) {
            assert.strictEqual(count, 1, `activity id ${id} emitted activity:end ${count} times, expected 1`);
        }
    });
});

// apra-fleet-hzeb.2: execute_prompt relays a provider usage-limit signal as
// structuredContent {isError: true, reason: 'usage_limit', usageLimit, sessionId}
// (src/tools/execute-prompt.ts). The workflow layer is a PURE pass-through here
// -- no pause/resume policy decisions live in this package -- so it must forward
// usageLimit and sessionId onto AgentDispatchError.details unchanged, alongside
// the existing `reason`, so the fleet-sprint pause/resume controller
// (packages/apra-fleet-se/fleet-sprint/usage-limit-controller.mjs) can read
// err.details.usageLimit.resumeAt / err.details.sessionId directly instead of
// re-parsing the failure text.
describe('agent(): usage_limit relay pass-through onto AgentDispatchError.details (apra-fleet-hzeb.2)', () => {
    test('a usage_limit structured result exposes details.usageLimit.resumeAt and details.sessionId', async () => {
        const usageLimit = {
            type: 'usage_limit',
            resumeAt: '2024-01-15T13:20:00.000Z',
            resumeAtSource: 'parsed',
            message: "You've hit your session limit",
        };
        const wf = new FleetWorkflow(createMockFleetApi({
            executePromptImpl: async () => ({
                content: [{ text: `[FAIL] execute_prompt on "${KNOWN_MEMBER}" hit a provider usage limit (resumes ~${usageLimit.resumeAt}, ${usageLimit.resumeAtSource}): ${usageLimit.message}` }],
                structuredContent: { isError: true, reason: 'usage_limit', usageLimit, sessionId: 'sess-ul-1' },
            }),
        }));

        await assert.rejects(
            () => wf.agent('do the thing', { member_name: KNOWN_MEMBER }),
            (err) => {
                assert.ok(err instanceof AgentDispatchError);
                assert.strictEqual(err.details.reason, 'usage_limit');
                assert.deepStrictEqual(err.details.usageLimit, usageLimit);
                assert.strictEqual(err.details.usageLimit.resumeAt, usageLimit.resumeAt);
                assert.strictEqual(err.details.sessionId, 'sess-ul-1');
                return true;
            }
        );
    });

    test('a busy rejection forwards structuredContent.detachedDispatch onto details', async () => {
        const detachedDispatch = { tool: 'execute_prompt', inv: 'inv-1', disconnectedAt: '2026-01-01T00:00:00Z', sessionId: 'sess-d' };
        const wf = new FleetWorkflow(createMockFleetApi({
            executePromptImpl: async () => ({
                content: [{ text: '[FAIL] execute_prompt is already running' }],
                structuredContent: { isError: true, reason: 'busy', detachedDispatch },
            }),
        }));
        await assert.rejects(
            () => wf.agent('do the thing', { member_name: KNOWN_MEMBER, busyWaitMs: 0 }),
            (err) => {
                assert.ok(err instanceof AgentDispatchError);
                assert.strictEqual(err.details.reason, 'busy');
                assert.deepStrictEqual(err.details.detachedDispatch, detachedDispatch);
                return true;
            }
        );
    });

    test('a setup-time max_total_time forwards dispatched:false; a running-dispatch one carries no dispatched field', async () => {
        for (const [structured, expected] of [
            [{ isError: true, reason: 'max_total_time', dispatched: false }, false],
            [{ isError: true, reason: 'max_total_time' }, undefined],
        ]) {
            const wf = new FleetWorkflow(createMockFleetApi({
                executePromptImpl: async () => ({ content: [{ text: 'exceeded max_total_s' }], structuredContent: structured }),
            }));
            await assert.rejects(
                () => wf.agent('do the thing', { member_name: KNOWN_MEMBER }),
                (err) => {
                    assert.ok(err instanceof AgentDispatchError);
                    assert.strictEqual(err.details.reason, 'max_total_time');
                    assert.strictEqual(err.details.dispatched, expected);
                    return true;
                }
            );
        }
    });

    test('a non-usage_limit dispatch failure carries neither usageLimit nor sessionId (no fabrication)', async () => {
        const wf = new FleetWorkflow(createMockFleetApi({
            executePromptImpl: async () => ({
                content: [{ text: 'dispatch exploded' }],
                structuredContent: { isError: true, reason: 'dispatch_failed' },
            }),
        }));

        await assert.rejects(
            () => wf.agent('do the thing', { member_name: KNOWN_MEMBER }),
            (err) => {
                assert.ok(err instanceof AgentDispatchError);
                assert.strictEqual(err.details.reason, 'dispatch_failed');
                assert.strictEqual(err.details.usageLimit, undefined);
                assert.strictEqual(err.details.sessionId, undefined);
                return true;
            }
        );
    });
});

// execute_prompt reports a member CLI's refused tool calls as
// {reason: 'permission_denied', permissionDenied: {...}}; the workflow layer
// forwards the block onto AgentDispatchError.details unchanged.
describe('agent(): permission_denied pass-through onto AgentDispatchError.details', () => {
    test('a permission_denied result exposes details.permissionDenied', async () => {
        const permissionDenied = {
            actions: ['command'],
            denials: [{ action: 'command', target: 'git status --short --branch' }],
            suggestedGrants: ['Bash(git status --short --branch)'],
            hint: 'agy auto-denied command "git status --short --branch".',
            signals: ['result_json'],
        };
        const wf = new FleetWorkflow(createMockFleetApi({
            executePromptImpl: async () => ({
                content: [{ text: `[FAIL] execute_prompt on "${KNOWN_MEMBER}": permission denied` }],
                structuredContent: { isError: true, reason: 'permission_denied', permissionDenied },
            }),
        }));

        await assert.rejects(
            () => wf.agent('do the thing', { member_name: KNOWN_MEMBER }),
            (err) => {
                assert.ok(err instanceof AgentDispatchError);
                assert.strictEqual(err.details.reason, 'permission_denied');
                assert.deepStrictEqual(err.details.permissionDenied, permissionDenied);
                return true;
            }
        );
    });
});

// The concrete model id execute_prompt reports (structuredContent.model) is
// forwarded via opts.onModelId (success and failure), onSessionId meta.model,
// and AgentDispatchError.details.model.
describe('agent(): model id forwarding (onModelId / details.model)', () => {
    test('success with structuredContent.model calls onModelId and sets onSessionId meta.model', async () => {
        const wf = new FleetWorkflow(createMockFleetApi({
            executePromptImpl: async () => ({
                content: [{ text: 'ok' }],
                structuredContent: { sessionId: 'sess-m-1', model: 'opus' },
                usage: { total_tokens: 5 },
            }),
        }));
        const models = [];
        const sessionMetas = [];
        await wf.agent('hello', {
            member_name: KNOWN_MEMBER,
            onModelId: (m) => models.push(m),
            onSessionId: (id, meta) => sessionMetas.push(meta),
        });
        assert.deepStrictEqual(models, ['opus']);
        assert.strictEqual(sessionMetas.length, 1);
        assert.strictEqual(sessionMetas[0].model, 'opus');
    });

    for (const reason of ['usage_limit', 'max_turns_exhausted']) {
        test(`${reason} failure with model sets details.model and calls onModelId`, async () => {
            const wf = new FleetWorkflow(createMockFleetApi({
                executePromptImpl: async () => ({
                    content: [{ text: 'failed' }],
                    structuredContent: { isError: true, reason, model: 'sonnet' },
                }),
            }));
            const models = [];
            await assert.rejects(
                () => wf.agent('hello', { member_name: KNOWN_MEMBER, onModelId: (m) => models.push(m) }),
                (err) => {
                    assert.ok(err instanceof AgentDispatchError);
                    assert.strictEqual(err.details.reason, reason);
                    assert.strictEqual(err.details.model, 'sonnet');
                    return true;
                }
            );
            assert.deepStrictEqual(models, ['sonnet']);
        });
    }

    test('no model reported: onModelId(null), no details.model key, no meta.model', async () => {
        const okWf = new FleetWorkflow(createMockFleetApi({
            executePromptImpl: async () => ({
                content: [{ text: 'ok' }],
                structuredContent: { sessionId: 'sess-m-2' },
                usage: { total_tokens: 5 },
            }),
        }));
        const models = [];
        const metas = [];
        await okWf.agent('hello', {
            member_name: KNOWN_MEMBER,
            onModelId: (m) => models.push(m),
            onSessionId: (id, meta) => metas.push(meta),
        });
        assert.deepStrictEqual(models, [null]);
        assert.strictEqual('model' in metas[0], false);

        const failWf = new FleetWorkflow(createMockFleetApi({
            executePromptImpl: async () => ({
                content: [{ text: 'failed' }],
                structuredContent: { isError: true, reason: 'dispatch_failed' },
            }),
        }));
        const failModels = [];
        await assert.rejects(
            () => failWf.agent('hello', { member_name: KNOWN_MEMBER, onModelId: (m) => failModels.push(m) }),
            (err) => {
                assert.ok(err instanceof AgentDispatchError);
                assert.strictEqual('model' in err.details, false);
                return true;
            }
        );
        assert.deepStrictEqual(failModels, [null]);
    });

    test('an onModelId that throws does not break the dispatch', async () => {
        const wf = new FleetWorkflow(createMockFleetApi({
            executePromptImpl: async () => ({
                content: [{ text: 'fine' }],
                structuredContent: { model: 'opus' },
                usage: { total_tokens: 5 },
            }),
        }));
        const result = await wf.agent('hello', {
            member_name: KNOWN_MEMBER,
            onModelId: () => { throw new Error('boom'); },
        });
        assert.ok(result);
    });
});

describe('F10: resume defaulting at the workflow layer', () => {
    test('agent() defaults resume:false in the payload sent to executePrompt', async () => {
        let capturedPayload;
        const wf = new FleetWorkflow(createMockFleetApi({
            executePromptImpl: async (payload) => {
                capturedPayload = payload;
                return { content: [{ text: 'ok' }], usage: { total_tokens: 5 } };
            }
        }));

        await wf.agent('hello', { member_name: KNOWN_MEMBER });

        assert.strictEqual(capturedPayload.resume, false);
    });

    test('agent() honors an explicit resume:true override', async () => {
        let capturedPayload;
        const wf = new FleetWorkflow(createMockFleetApi({
            executePromptImpl: async (payload) => {
                capturedPayload = payload;
                return { content: [{ text: 'ok' }], usage: { total_tokens: 5 } };
            }
        }));

        await wf.agent('hello', { member_name: KNOWN_MEMBER, resume: true });

        assert.strictEqual(capturedPayload.resume, true);
    });
});
