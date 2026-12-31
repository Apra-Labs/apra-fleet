// A minimal fleet server on loopback for tests that run a real process.
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';

/** A fleet server that knows only `names`; every command answers `exitCode`. */
export async function stubFleet(names, { exitCode = 1 } = {}) {
    const calls = [];
    const server = http.createServer(async (req, res) => {
        if (req.url === '/health') return res.writeHead(200).end('{}');
        if (req.method !== 'POST') return res.writeHead(405).end();
        let body = '';
        for await (const chunk of req) body += chunk;
        const msg = JSON.parse(body);
        if (msg.method === 'initialize') return res.writeHead(200, { 'mcp-session-id': 's1' }).end('{}');
        const { name, arguments: args = {} } = msg.params ?? {};
        if (name) calls.push({ name, args });
        let result = { content: [] };
        if (name === 'list_members') result = { content: [{ type: 'text', text: JSON.stringify({ members: names.map((n) => ({ id: `id-${n}`, name: n, type: 'local' })) }) }] };
        if (name === 'member_detail') result = { content: [{ type: 'text', text: names.some((n) => `id-${n}` === args.member_name || n.toLowerCase() === String(args.member_name).toLowerCase()) ? JSON.stringify({ name: args.member_name }) : 'Member not found' }] };
        if (name === 'execute_command') result = { isError: exitCode !== 0, content: [{ type: 'text', text: `Exit code: ${exitCode}\nx` }], structuredContent: { exitCode, stdout: 'x', stderr: '' } };
        res.writeHead(200, { 'Content-Type': 'text/event-stream' });
        return res.end(`event: message\ndata: ${JSON.stringify({ jsonrpc: '2.0', id: msg.id, result })}\n\n`);
    });
    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    return {
        calls, url: `http://127.0.0.1:${server.address().port}/mcp`,
        /** Make `dataDir` point at this server, as a running fleet server does. */
        publish: (dataDir) => fs.writeFileSync(path.join(dataDir, 'server.json'), JSON.stringify({ pid: process.pid, url: `http://127.0.0.1:${server.address().port}/mcp` })),
        close: () => { server.closeAllConnections(); return new Promise((r) => server.close(r)); },
    };
}
