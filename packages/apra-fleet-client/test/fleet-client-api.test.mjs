import { test, describe } from 'node:test';
import assert from 'node:assert';
import { ApraFleet } from '../src/client/api.mjs';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { StdioTransport } from '../src/client/transport.mjs';
import { McpClient } from '../src/client/client.mjs';

describe('ApraFleet', () => {
    test('sendMessage forwards to the send_message tool', async () => {
        let calledName, calledArgs;
        const mockClient = { async callTool(name, args) { calledName = name; calledArgs = args; return { ok: true }; } };
        const fleet = new ApraFleet(mockClient);
        const options = { member_id: 'm-1', content: 'hello', reply_to: 'r-1' };
        const result = await fleet.sendMessage(options);
        assert.strictEqual(calledName, 'send_message');
        assert.deepStrictEqual(calledArgs, options);
        assert.deepStrictEqual(result, { ok: true });
    });

    test('probeMessageTarget calls send_message in probe mode with no content', async () => {
        let calledName, calledArgs;
        const mockClient = { async callTool(name, args) { calledName = name; calledArgs = args; return { ok: true }; } };
        const fleet = new ApraFleet(mockClient);
        await fleet.probeMessageTarget('orchestrator');
        assert.strictEqual(calledName, 'send_message');
        assert.deepStrictEqual(calledArgs, { member_id: 'orchestrator', content: '', probe: true });
    });

    test('executePrompt', async () => {
        let calledName, calledArgs;
        const mockClient = {
            async callTool(name, args) {
                calledName = name;
                calledArgs = args;
                return { status: 'success' };
            }
        };

        const fleet = new ApraFleet(mockClient);
        const options = { prompt: 'Hello world', model: 'premium', timeout_s: 60 };
        const result = await fleet.executePrompt(options);

        assert.strictEqual(calledName, 'execute_prompt');
        assert.deepStrictEqual(calledArgs, options);
        assert.deepStrictEqual(result, { status: 'success' });
    });

    // apra-fleet-eft.81.3: the server's execute_prompt schema (src/tools/
    // execute-prompt.ts) carries expected_context_tokens (number) and
    // context_size ('S'|'M'|'L') for the context-headroom admission check
    // (apra-fleet-eft.81.1) -- this client's wrapper is a generic passthrough
    // (options minus timeoutMs/signal), so both forward automatically when
    // supplied, and neither key is added when the caller omits them.
    test('executePrompt forwards expected_context_tokens and context_size when supplied', async () => {
        let calledArgs;
        const mockClient = {
            async callTool(name, args) {
                calledArgs = args;
                return { status: 'success' };
            }
        };

        const fleet = new ApraFleet(mockClient);
        const options = {
            prompt: 'Hello world',
            model: 'premium',
            expected_context_tokens: 12000,
            context_size: 'L'
        };
        await fleet.executePrompt(options);

        assert.strictEqual(calledArgs.expected_context_tokens, 12000);
        assert.strictEqual(calledArgs.context_size, 'L');
        assert.deepStrictEqual(calledArgs, options);
    });

    // The server's execute_prompt schema carries kb_off (boolean) for a sprint
    // launched with the knowledge bank off; the passthrough forwards it.
    test('executePrompt forwards kb_off when supplied', async () => {
        let calledArgs;
        const fleet = new ApraFleet({ async callTool(name, args) { calledArgs = args; return { status: 'success' }; } });
        const options = { prompt: 'Hello world', kb_off: true, sprint_id: 'feat/x' };
        await fleet.executePrompt(options);
        assert.strictEqual(calledArgs.kb_off, true);
        assert.deepStrictEqual(calledArgs, options);
    });

    test('executePrompt omits expected_context_tokens/context_size entirely when not supplied', async () => {
        let calledArgs;
        const mockClient = {
            async callTool(name, args) {
                calledArgs = args;
                return { status: 'success' };
            }
        };

        const fleet = new ApraFleet(mockClient);
        const options = { prompt: 'Hello world', model: 'premium', timeout_s: 60 };
        await fleet.executePrompt(options);

        assert.ok(!('expected_context_tokens' in calledArgs), 'expected_context_tokens must not be present when omitted');
        assert.ok(!('context_size' in calledArgs), 'context_size must not be present when omitted');
        // Byte-identical to today: no new keys sent when unset.
        assert.deepStrictEqual(calledArgs, options);
    });

    test('executeCommand', async () => {
        let calledName, calledArgs;
        const mockClient = {
            async callTool(name, args) {
                calledName = name;
                calledArgs = args;
                return { status: 'success' };
            }
        };

        const fleet = new ApraFleet(mockClient);
        const options = { command: 'echo hello', long_running: true };
        const result = await fleet.executeCommand(options);

        assert.strictEqual(calledName, 'execute_command');
        assert.deepStrictEqual(calledArgs, options);
        assert.deepStrictEqual(result, { status: 'success' });
    });

    test('executeCommand passes a multi-line heredoc command through byte-for-byte', async () => {
        // The server hands the command to its POSIX wrapper as data, so the
        // client must not trim, join or re-quote it (a trailing heredoc
        // terminator, CRLF or trailing `&` must all arrive intact).
        let calledArgs;
        const mockClient = { async callTool(_name, args) { calledArgs = args; return {}; } };
        const command = "cat <<'EOF'\r\nit's $HOME\r\nEOF\r\nsleep 1 &";
        await new ApraFleet(mockClient).executeCommand({ command, timeoutMs: 5000 });
        assert.strictEqual(calledArgs.command, command);
        assert.strictEqual('timeoutMs' in calledArgs, false);
    });

    test('listMembers', async () => {
        let calledName, calledArgs;
        const mockClient = {
            async callTool(name, args) {
                calledName = name;
                calledArgs = args;
                return { members: [] };
            }
        };

        const fleet = new ApraFleet(mockClient);
        const options = { format: 'json', tags: ['gpu'] };
        const result = await fleet.listMembers(options);

        assert.strictEqual(calledName, 'list_members');
        assert.deepStrictEqual(calledArgs, options);
        assert.deepStrictEqual(result, { members: [] });
    });

    test('listMembers default options', async () => {
        let calledName, calledArgs;
        const mockClient = {
            async callTool(name, args) {
                calledName = name;
                calledArgs = args;
                return { members: [] };
            }
        };

        const fleet = new ApraFleet(mockClient);
        await fleet.listMembers();

        assert.strictEqual(calledName, 'list_members');
        assert.deepStrictEqual(calledArgs, {});
    });

    test('fleetStatus', async () => {
        let calledName, calledArgs;
        const mockClient = {
            async callTool(name, args) {
                calledName = name;
                calledArgs = args;
                return { status: 'ok' };
            }
        };

        const fleet = new ApraFleet(mockClient);
        const options = { format: 'json' };
        const result = await fleet.fleetStatus(options);

        assert.strictEqual(calledName, 'fleet_status');
        assert.deepStrictEqual(calledArgs, options);
        assert.deepStrictEqual(result, { status: 'ok' });
    });

    test('fleetSnapshot', async () => {
        let calledName, calledArgs;
        const mockClient = {
            async callTool(name, args) {
                calledName = name;
                calledArgs = args;
                return { members: [] };
            }
        };

        const fleet = new ApraFleet(mockClient);
        const result = await fleet.fleetSnapshot();

        assert.strictEqual(calledName, 'fleet_snapshot');
        assert.deepStrictEqual(calledArgs, {});
        assert.deepStrictEqual(result, { members: [] });
    });

    test('memberDetail', async () => {
        let calledName, calledArgs;
        const mockClient = {
            async callTool(name, args) {
                calledName = name;
                calledArgs = args;
                return { name: 'alice', folder: '/home/user/work', session: { id: 'sess-1' } };
            }
        };

        const fleet = new ApraFleet(mockClient);
        const options = { member_name: 'alice', format: 'json' };
        const result = await fleet.memberDetail(options);

        assert.strictEqual(calledName, 'member_detail');
        assert.deepStrictEqual(calledArgs, options);
        assert.deepStrictEqual(result, { name: 'alice', folder: '/home/user/work', session: { id: 'sess-1' } });
    });

    test('sendFiles', async () => {
        let calledName, calledArgs;
        const mockClient = {
            async callTool(name, args) {
                calledName = name;
                calledArgs = args;
                return { status: 'ok' };
            }
        };

        const fleet = new ApraFleet(mockClient);
        const options = { local_paths: ['file1.txt', 'file2.txt'], dest_subdir: 'data' };
        const result = await fleet.sendFiles(options);

        assert.strictEqual(calledName, 'send_files');
        assert.deepStrictEqual(calledArgs, options);
        assert.deepStrictEqual(result, { status: 'ok' });
    });

    test('receiveFiles', async () => {
        let calledName, calledArgs;
        const mockClient = {
            async callTool(name, args) {
                calledName = name;
                calledArgs = args;
                return { status: 'ok' };
            }
        };

        const fleet = new ApraFleet(mockClient);
        const options = { remote_paths: ['file1.txt', 'file2.txt'], local_dest_dir: './data' };
        const result = await fleet.receiveFiles(options);

        assert.strictEqual(calledName, 'receive_files');
        assert.deepStrictEqual(calledArgs, options);
        assert.deepStrictEqual(result, { status: 'ok' });
    });

    test('provisionLlmAuth', async () => {
        let calledName, calledArgs;
        const mockClient = {
            async callTool(name, args) {
                calledName = name;
                calledArgs = args;
                return { status: 'ok' };
            }
        };

        const fleet = new ApraFleet(mockClient);
        const options = { member_name: 'alice', force_oauth_copy: true };
        const result = await fleet.provisionLlmAuth(options);

        assert.strictEqual(calledName, 'provision_llm_auth');
        assert.deepStrictEqual(calledArgs, options);
        assert.deepStrictEqual(result, { status: 'ok' });
    });

    test('provisionVcsAuth', async () => {
        let calledName, calledArgs;
        const mockClient = {
            async callTool(name, args) {
                calledName = name;
                calledArgs = args;
                return { status: 'ok' };
            }
        };

        const fleet = new ApraFleet(mockClient);
        const options = { member_name: 'alice', provider: 'github', git_access: 'push', repos: ['owner/repo'] };
        const result = await fleet.provisionVcsAuth(options);

        assert.strictEqual(calledName, 'provision_vcs_auth');
        assert.deepStrictEqual(calledArgs, options);
        assert.deepStrictEqual(result, { status: 'ok' });
    });

    test('provisionKbAuth calls provision_kb_auth with the options as given and returns its result', async () => {
        let calledName, calledArgs;
        const reply = { structuredContent: { ok: false, code: 'E-PROVISION-AUTH', reason: 'install-too-old' }, isError: true };
        const fleet = new ApraFleet({ async callTool(name, args) { calledName = name; calledArgs = args; return reply; } });
        const options = { member_name: 'alice', secret: 'KB_TOKEN', remote: 'https://kb.example.test', reason: 'rejected' };
        const result = await fleet.provisionKbAuth(options);
        assert.strictEqual(calledName, 'provision_kb_auth');
        assert.deepStrictEqual(calledArgs, options);
        assert.strictEqual(result, reply);
    });

    // apra-fleet-e7qd split: provision_vcs_auth's structuredContent now
    // carries a `message` field with the human-readable failure cause (e.g.
    // "No repos specified and none on agent config.") alongside `reason` --
    // this is a plain passthrough wrapper, so the client needs no code
    // change to forward it, but this test pins that the field survives the
    // round trip and is not stripped or renamed anywhere in the wrapper.
    test('provisionVcsAuth surfaces structuredContent.message on a failure result', async () => {
        const mockClient = {
            async callTool() {
                return {
                    text: '[FAIL] No repos specified and none on agent config.',
                    structuredContent: {
                        ok: false,
                        reason: 'deploy_failed',
                        provider: 'github',
                        credentialLabel: 'github',
                        scopeUrl: 'https://github.com',
                        expiresAt: null,
                        verified: false,
                        verificationSkipped: false,
                        metadata: null,
                        expiryWarning: null,
                        memberId: 'member-1',
                        memberName: 'alice',
                        message: 'No repos specified and none on agent config.',
                    },
                };
            }
        };

        const fleet = new ApraFleet(mockClient);
        const result = await fleet.provisionVcsAuth({ member_name: 'alice', provider: 'github' });

        assert.strictEqual(result.structuredContent.reason, 'deploy_failed');
        assert.strictEqual(result.structuredContent.message, 'No repos specified and none on agent config.');
    });

    test('composePermissions', async () => {
        let calledName, calledArgs;
        const mockClient = {
            async callTool(name, args) {
                calledName = name;
                calledArgs = args;
                return { status: 'ok' };
            }
        };

        const fleet = new ApraFleet(mockClient);
        const options = { member_name: 'alice', tags: ['doer'], project_folder: '/work/alice' };
        const result = await fleet.composePermissions(options);

        assert.strictEqual(calledName, 'compose_permissions');
        assert.deepStrictEqual(calledArgs, options);
        assert.deepStrictEqual(result, { status: 'ok' });
    });

    test('setupSshKey', async () => {
        let calledName, calledArgs;
        const mockClient = {
            async callTool(name, args) {
                calledName = name;
                calledArgs = args;
                return { status: 'ok' };
            }
        };

        const fleet = new ApraFleet(mockClient);
        const options = { member_name: 'alice' };
        const result = await fleet.setupSshKey(options);

        assert.strictEqual(calledName, 'setup_ssh_key');
        assert.deepStrictEqual(calledArgs, options);
        assert.deepStrictEqual(result, { status: 'ok' });
    });

    test('doltPushMutex', async () => {
        let calledName, calledArgs;
        const mockClient = {
            async callTool(name, args) {
                calledName = name;
                calledArgs = args;
                return { status: 'ok' };
            }
        };

        const fleet = new ApraFleet(mockClient);
        const options = { action: 'acquire', sprint_id: 'feat/x', pid: 4321, wait_ms: 1000 };
        const result = await fleet.doltPushMutex(options);

        assert.strictEqual(calledName, 'dolt_push_mutex');
        assert.deepStrictEqual(calledArgs, options);
        assert.deepStrictEqual(result, { status: 'ok' });
    });

    test('childIdAllocator', async () => {
        let calledName, calledArgs;
        const mockClient = {
            async callTool(name, args) {
                calledName = name;
                calledArgs = args;
                return { status: 'ok' };
            }
        };

        const fleet = new ApraFleet(mockClient);
        const options = { action: 'allocate', parent_id: 'apra-fleet-f34', sprint_id: 'feat/x', pid: 4321, floor: 3 };
        const result = await fleet.childIdAllocator(options);

        assert.strictEqual(calledName, 'child_id_allocator');
        assert.deepStrictEqual(calledArgs, options);
        assert.deepStrictEqual(result, { status: 'ok' });
    });

    test('shutdownServer', async () => {
        let calledName, calledArgs, calledOpts;
        const mockClient = {
            async callTool(name, args, opts) {
                calledName = name;
                calledArgs = args;
                calledOpts = opts;
                return { status: 'ok' };
            }
        };

        const fleet = new ApraFleet(mockClient);
        const result = await fleet.shutdownServer();

        assert.strictEqual(calledName, 'shutdown_server');
        // shutdown_server takes no arguments -- unlike every other wrapped
        // tool, callers never pass options here.
        assert.deepStrictEqual(calledArgs, {});
        // Defaults to a short timeout: the server closing its own transport
        // as part of shutting down can race this request's response, so
        // callers must not be left hanging up to the SDK's normal 15-minute
        // default waiting for a response that may never arrive.
        assert.deepStrictEqual(calledOpts, { timeoutMs: 5000 });
        assert.deepStrictEqual(result, { status: 'ok' });
    });

    test('shutdownServer honors an explicit timeoutMs override', async () => {
        let calledOpts;
        const mockClient = {
            async callTool(name, args, opts) {
                calledOpts = opts;
                return { status: 'ok' };
            }
        };

        const fleet = new ApraFleet(mockClient);
        await fleet.shutdownServer({ timeoutMs: 2000 });

        assert.deepStrictEqual(calledOpts, { timeoutMs: 2000 });
    });

    test('exports code_reindex and code_status wrappers that call the tools with no arguments', async () => {
        const calls = [];
        const mockClient = { async callTool(name, args) { calls.push([name, args]); return { ok: true }; } };
        const fleet = new ApraFleet(mockClient);
        assert.strictEqual(typeof fleet.codeReindex, 'function');
        assert.strictEqual(typeof fleet.codeStatus, 'function');
        await fleet.codeReindex();
        await fleet.codeStatus();
        assert.deepStrictEqual(calls, [['code_reindex', {}], ['code_status', {}]]);
    });

    test('kb_query and kb_capabilities pass repo_folder through', async () => {
        const calls = [];
        const mockClient = { async callTool(name, args) { calls.push([name, args]); return { ok: true }; } };
        const fleet = new ApraFleet(mockClient);
        await fleet.kbQuery({ query: 'x', repo_folder: 'widgets' });
        await fleet.kbCapabilities({ repo_folder: 'widgets' });
        assert.deepStrictEqual(calls, [
            ['kb_query', { query: 'x', repo_folder: 'widgets' }],
            ['kb_capabilities', { repo_folder: 'widgets' }],
        ]);
    });

    test('vcsCredentialExec forwards url (the server picks the credential for that repository) unchanged', async () => {
        let calledName, calledArgs;
        const fleet = new ApraFleet({ async callTool(name, args) { calledName = name; calledArgs = args; return { structuredContent: { ok: true, credentialLabel: 'orga', credentialResolvedBy: 'url' } }; } });
        const options = { member_name: 'm-1', url: 'https://dev.azure.com/orga/proj/_git/repo', command: 'curl {{vcs_token}}' };
        const res = await fleet.vcsCredentialExec(options);
        assert.strictEqual(calledName, 'vcs_credential_exec');
        assert.deepStrictEqual(calledArgs, options);
        assert.strictEqual(res.structuredContent.credentialResolvedBy, 'url');
    });
});

// codeReindex / codeStatus with repo_folder through the REAL client on a REAL,
// freshly spawned stdio apra-fleet server (dist/index.js) -- no hand-written
// client object. The server's cwd is a scratch folder that is NOT itself a git
// repository and holds one repository, `widgets`. Without repo_folder the
// server cannot resolve a repository there (E-SELF-NOT-A-REPO), so a client
// that stops sending repo_folder fails the code_status assertion below.
const DIST_INDEX = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..', 'dist', 'index.js');

function resultText(result) {
    return (result?.content ?? []).map((item) => item.text ?? '').join('\n');
}

describe(
    'ApraFleet codeReindex and codeStatus repo_folder against a real apra-fleet server',
    { skip: !fs.existsSync(DIST_INDEX) && 'dist/index.js missing -- run npm run build first' },
    () => {
        test('the server receives and honours repo_folder', async (t) => {
            const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'apra-fleet-client-repo-folder-')));
            // The server is stopped before its folder is removed.
            let transport;
            t.after(async () => {
                await transport?.stop();
                try { fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }); } catch { /* best-effort */ }
            });
            const parent = path.join(tmp, 'parent');
            const widgets = path.join(parent, 'widgets');
            fs.mkdirSync(widgets, { recursive: true });
            execFileSync('git', ['init', '-q'], { cwd: widgets });
            execFileSync('git', ['remote', 'add', 'origin', 'https://example.test/repo-folder-client-test.git'], { cwd: widgets });
            const home = path.join(tmp, 'home');
            fs.mkdirSync(home);

            transport = new StdioTransport(process.execPath, [DIST_INDEX, 'run', '--transport', 'stdio'], {
                cwd: parent,
                env: { ...process.env, HOME: home, USERPROFILE: home, APRA_FLEET_DATA_DIR: path.join(tmp, 'data') },
            });
            await transport.start();
            // The client opens `parent`: answer the server's roots/list with it, as an IDE client does.
            transport.on('message', (message) => {
                if (message.method !== 'roots/list') return;
                transport.send({ jsonrpc: '2.0', id: message.id, result: { roots: [{ uri: pathToFileURL(parent).href, name: 'parent' }] } });
            });
            const mcpClient = new McpClient(transport);
            await mcpClient.request('initialize', { protocolVersion: '2024-11-05', capabilities: { roots: {} }, clientInfo: { name: 'fleet-client', version: '1.0.0' } });
            await transport.send({ jsonrpc: '2.0', method: 'notifications/initialized', params: {} });
            const fleet = new ApraFleet(mcpClient);

            // Honoured: the folder resolves to widgets and the reply names it.
            const named = await fleet.codeStatus({ repo_folder: 'widgets' });
            assert.notStrictEqual(named.isError, true, resultText(named));
            assert.match(resultText(named), /Repository: .*widgets/);

            // Not sent: the opened scratch parent is no repository.
            const unnamed = await fleet.codeStatus();
            assert.strictEqual(unnamed.isError, true, resultText(unnamed));
            assert.match(resultText(unnamed), /E-SELF-NOT-A-REPO/);

            // Refused by the server for a folder outside the opened root.
            for (const [call, result] of [
                ['codeStatus', await fleet.codeStatus({ repo_folder: '../outside' })],
                ['codeReindex', await fleet.codeReindex({ repo_folder: '../outside' })],
            ]) {
                assert.strictEqual(result.isError, true, `${call}: ${resultText(result)}`);
                assert.match(resultText(result), /E-REPO-FOLDER-INVALID/, call);
            }
        });
    },
);
