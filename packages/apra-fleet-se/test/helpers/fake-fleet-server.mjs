// A fake fleet server on a loopback port: MCP over HTTP as far as the client
// package uses it, in this process, with nothing behind it. It records every
// call, cancel and session end in order, and can leave a call unanswered.
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';

const ok = (text = '', structuredContent = undefined) => ({ content: [{ type: 'text', text }], ...(structuredContent ? { structuredContent } : {}) });

/**
 * @param {{
 *   dataDir: string, members: string[],
 *   stopPrompt?: (args: object) => object|Promise<object>, sprintIdSupported?: boolean,
 *   hold?: (tool: string, args: object) => boolean|Promise<boolean>,
 *   respond?: (tool: string, args: object) => object|undefined|Promise<object|undefined>,
 * }} opts
 *   `respond` answers a call itself; undefined leaves the default answer.
 */
export async function startFakeFleetServer({ dataDir, members, stopPrompt = () => ({ outcome: 'stopped' }), sprintIdSupported = true, hold = () => false, respond = () => undefined }) {
    /** Entries: { type: 'call'|'cancel'|'delete', tool?, args?, requestId? } */
    const log = [];
    const heldCalls = new Map();

    async function answer(tool, args) {
        if (tool === 'list_members') return ok(JSON.stringify({ members: members.map((name) => ({ name })) }));
        if (tool === 'execute_command') {
            // One shared checkout for all members; every other command prints nothing.
            const stdout = args.command === 'git rev-parse HEAD' ? 'c0ffee0000000000000000000000000000c0ffee' : '';
            return ok(stdout, { exitCode: 0, stdout, stderr: '' });
        }
        if (tool === 'member_reservation') return ok('[OK]', { ok: true, outcome: args.action === 'release' ? 'released' : 'reserved', reservedBy: args.sprint_id });
        if (tool === 'stop_prompt') {
            const structured = await stopPrompt(args);
            return ok('stop_prompt', structured);
        }
        return ok('');
    }

    const server = http.createServer(async (req, res) => {
        if (req.url.startsWith('/health')) { res.end('{}'); return; }
        if (req.method === 'DELETE') { log.push({ type: 'delete' }); res.end(); return; }
        if (req.method === 'GET') { res.writeHead(200, { 'content-type': 'text/event-stream' }); res.write(':\n\n'); return; }
        let raw = '';
        for await (const chunk of req) raw += chunk;
        const msg = JSON.parse(raw);
        const reply = (result) => {
            res.writeHead(200, { 'content-type': 'text/event-stream', 'mcp-session-id': 'sid-1' });
            res.end(`event: message\ndata: ${JSON.stringify({ jsonrpc: '2.0', id: msg.id, result })}\n\n`);
        };
        if (msg.method === 'notifications/cancelled') {
            log.push({ type: 'cancel', requestId: msg.params.requestId, tool: heldCalls.get(msg.params.requestId) });
            res.writeHead(202).end();
        } else if (msg.method === 'tools/list') {
            reply({ tools: [{ name: 'stop_prompt', inputSchema: { type: 'object', properties: { member_name: {}, ...(sprintIdSupported ? { sprint_id: {} } : {}) } } }] });
        } else if (msg.method === 'tools/call') {
            const { name, arguments: args = {} } = msg.params;
            log.push({ type: 'call', tool: name, args, requestId: msg.id });
            if (await hold(name, args)) { heldCalls.set(msg.id, name); return; }
            reply(await respond(name, args) ?? await answer(name, args));
        } else {
            reply({ protocolVersion: '2024-11-05', capabilities: {}, serverInfo: { name: 'fake' } });
        }
    });
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const url = `http://127.0.0.1:${server.address().port}/mcp`;
    fs.mkdirSync(dataDir, { recursive: true });
    fs.writeFileSync(path.join(dataDir, 'server.json'), JSON.stringify({ pid: process.pid, url, port: server.address().port }));
    return {
        log, url, heldCalls,
        calls: (tool) => log.filter((e) => e.type === 'call' && e.tool === tool),
        close: () => { server.closeAllConnections(); return new Promise((resolve) => server.close(resolve)); },
    };
}
