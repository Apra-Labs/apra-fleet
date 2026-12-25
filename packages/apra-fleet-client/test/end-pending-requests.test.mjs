import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { StreamableHttpTransport } from '../src/client/transport.mjs';
import { ReconnectingHttpTransport } from '../src/client/reconnecting-transport.mjs';
import { McpClient } from '../src/client/client.mjs';
import { ApraFleet } from '../src/client/api.mjs';

/** Answers `quick` after 200 ms and never answers `endless`. */
async function startServer() {
    const seen = [];
    const server = http.createServer(async (req, res) => {
        if (req.method !== 'POST') { seen.push(req.method); res.writeHead(200, { 'content-type': 'text/event-stream' }); if (req.method === 'GET') res.write(':\n\n'); else res.end(); return; }
        let raw = '';
        for await (const c of req) raw += c;
        const msg = JSON.parse(raw);
        const tool = msg.params?.name;
        seen.push(msg.method === 'notifications/cancelled' ? `cancel ${msg.params.requestId}` : `${msg.method} ${tool ?? ''} ${JSON.stringify(msg.params?.arguments ?? {})}`);
        if (tool === 'endless') return;
        const reply = () => {
            res.writeHead(200, { 'content-type': 'text/event-stream', 'mcp-session-id': 'sid' });
            res.end(`data: ${JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { done: true } })}\n\n`);
        };
        if (tool === 'quick') setTimeout(reply, 200); else reply();
    });
    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    return { seen, url: `http://127.0.0.1:${server.address().port}/mcp`, stop: () => { server.closeAllConnections(); return new Promise((r) => server.close(r)); } };
}

for (const [name, make] of [
    ['StreamableHttpTransport', (url) => new StreamableHttpTransport(url)],
    ['ReconnectingHttpTransport', (url) => new ReconnectingHttpTransport(url, { relocate: async () => url })],
]) {
    test(`${name}.endPendingRequests lets a short call finish, cancels the rest, and keeps the session usable`, async () => {
        const s = await startServer();
        const transport = make(s.url);
        try {
            await transport.start();
            const client = new McpClient(transport);
            // A caller that stopped waiting: the call still runs on the server.
            const abort = new AbortController();
            client.callTool('endless', {}, { signal: abort.signal }).catch(() => {});
            const quick = client.callTool('quick', {});
            await new Promise((r) => setTimeout(r, 50));
            abort.abort();
            assert.equal(await transport.endPendingRequests(1000), 1);
            assert.deepEqual(await quick, { done: true });
            assert.equal(s.seen.filter((l) => l.startsWith('cancel')).length, 1, s.seen.join('\n'));
            assert.ok(!s.seen.includes('DELETE'));
            assert.equal(await transport.endPendingRequests(1000), 0, 'nothing left');
            await new ApraFleet(client).stopPrompt({ member_name: 'm', sprint_id: 's', timeoutMs: 5000 });
            assert.equal(s.seen.at(-1), 'tools/call stop_prompt {"member_name":"m","sprint_id":"s"}');
        } finally {
            await transport.close();
            await s.stop();
        }
    });
}
