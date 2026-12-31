import { spawn } from 'node:child_process';
import { EventEmitter } from 'node:events';
import crypto from 'node:crypto';
import { fetch as undiciFetch, Agent as UndiciAgent } from 'undici';

// Node's built-in fetch enforces a default ~300s idle bodyTimeout on
// response bodies. MCP streamable-HTTP responses arrive over SSE streams
// that can legitimately sit silent for far longer than that (a long
// execute_prompt dispatch prints nothing until the member CLI finishes --
// observed live: a 675s planner run whose POST response stream was killed
// at ~300s, losing a 16k-token result and forcing a duplicate dispatch).
// Use undici's own fetch with an explicit dispatcher that disables the
// header/body idle timeouts. This does NOT create unbounded hangs: every
// JSON-RPC request still has McpClient's own per-request timeout, and the
// persistent GET stream has its own reconnect loop.
const sseDispatcher = new UndiciAgent({
    headersTimeout: 0,
    bodyTimeout: 0,
    // Used only when the server sends no Keep-Alive hint. When it does (the
    // fleet server and the supervisor send timeout=65), undici keeps an idle
    // connection for the hint minus 2 s, so it lets go before the server does.
    // A pooled connection the server has just decided to close can otherwise
    // be picked for reuse ("fetch failed", cause ECONNRESET).
    keepAliveTimeout: 4000,
});

// Connection-level fetch rejections that are safe to retry: the request
// never produced a response (nothing was streamed back), and the dominant
// cause is the dead-socket-reuse race above or a momentary listen-queue
// blip on the local fleet server. Deliberately narrow -- protocol-level
// failures (non-ok status, malformed response) are NOT retried here.
function isTransientFetchError(err) {
    if (!err) return false;
    if (err.name === 'AbortError') return false;
    const causeCode = err.cause && err.cause.code;
    if (causeCode && ['ECONNRESET', 'ECONNREFUSED', 'EPIPE', 'UND_ERR_SOCKET', 'UND_ERR_CLOSED'].includes(causeCode)) {
        return true;
    }
    return /fetch failed/i.test(err.message || '');
}

export class StdioTransport extends EventEmitter {
    constructor(command, args, options = {}) {
        super();
        this.command = command;
        this.args = args;
        this.options = options;
        this.process = null;
        this.buffer = '';
    }

    start() {
        this.process = spawn(this.command, this.args, { windowsHide: true, ...this.options });
        
        this.process.stdout.on('data', (chunk) => {
            this.buffer += chunk.toString();
            this.processBuffer();
        });

        this.process.stderr.on('data', (chunk) => {
            // Simply log or emit stderr if needed
            // console.error(`[StdioTransport] stderr: ${chunk.toString()}`);
        });

        this.process.on('close', (code) => {
            this.emit('close', code);
        });
        
        this.process.on('error', (err) => {
            this.emit('error', err);
        });
    }

    processBuffer() {
        const lines = this.buffer.split(/\r?\n/);
        this.buffer = lines.pop() ?? '';
        
        for (const line of lines) {
            if (line.trim()) {
                try {
                    const message = JSON.parse(line);
                    this.emit('message', message);
                } catch (e) {
                    console.error('[StdioTransport] parse error', e, line);
                }
            }
        }
    }

    async send(message) {
        if (!this.process) {
            throw new Error('Transport not started');
        }
        const data = JSON.stringify(message) + '\n';
        this.process.stdin.write(data);
    }
    
    stop() {
        if (this.process) {
            this.process.kill();
            this.process = null;
        }
    }

    /** Same as stop(): a stdio server lives and dies with its process. Lets
     *  every caller end any transport with close(). */
    async close() {
        this.stop();
    }
}

export class StreamableHttpTransport extends EventEmitter {
    constructor(url, options = {}) {
        super();
        this.url = url;
        this.options = options;
        this.controller = null;
        this.sessionId = null;
        // Ids of requests sent on this session with no response yet. close()
        // cancels them first: the server keeps a call running when its
        // session merely closes, so releasing a session must not leave this
        // client's own calls (e.g. a dispatch whose response stream died)
        // running unseen on the server.
        this.inFlight = new Set();
    }

    async start() {
        this.controller = new AbortController();
        try {
            // 1. Send the initialize request via POST to get session ID
            const initMsg = {
                jsonrpc: '2.0',
                id: crypto.randomUUID ? crypto.randomUUID() : Math.random().toString(36).slice(2),
                method: 'initialize',
                params: {
                    protocolVersion: '2024-11-05',
                    capabilities: {},
                    clientInfo: { name: 'fleet-client', version: '1.0.0' }
                }
            };

            const postHeaders = {
                'Content-Type': 'application/json',
                'Accept': 'application/json, text/event-stream',
                ...(this.options.headers || {})
            };

            const postResponse = await undiciFetch(this.url, {
                method: 'POST',
                headers: postHeaders,
                body: JSON.stringify(initMsg),
                signal: this.controller.signal,
                dispatcher: sseDispatcher
            });
            
            if (!postResponse.ok) {
                const initErr = new Error(`Init POST error! status: ${postResponse.status}`);
                // Typed so callers can tell a refused member identity (403) from a network failure.
                initErr.status = postResponse.status;
                initErr.code = `HTTP_${postResponse.status}`;
                throw initErr;
            }

            this.sessionId = postResponse.headers.get('mcp-session-id');
            if (!this.sessionId) {
                throw new Error('No mcp-session-id returned by server during initialization');
            }

            // Read the init response body so fetch doesn't hold the connection
            const initResponseText = await postResponse.text();
            
            // 2. Open the persistent SSE stream via GET using the session ID.
            // Run it as a self-reconnecting background loop rather than a
            // single fetch: this stream is normally SILENT (JSON-RPC
            // responses arrive over each POST's own SSE response, not here),
            // and Node's built-in fetch (undici) enforces a default
            // ~300s idle bodyTimeout on response bodies -- so a single-shot
            // GET stream deterministically dies ~5 minutes into every
            // session, which used to emit 'close' and reject EVERY in-flight
            // request (observed live killing fleet-sprint runs mid-dispatch,
            // always at start+~304s). An idle timeout on a keepalive channel
            // is an expected, recoverable event: quietly reopen the stream
            // and only surface 'close'/'error' on deliberate stop() or
            // persistent (5x consecutive) reconnect failure.
            this._runPersistentStream().catch(() => { /* loop handles its own errors */ });

            this.emit('ready');
        } catch (error) {
            this.emit('error', error);
        }
    }

    async _runPersistentStream() {
        let consecutiveFailures = 0;
        while (this.controller && !this.controller.signal.aborted) {
            try {
                const getResponse = await undiciFetch(this.url, {
                    method: 'GET',
                    headers: {
                        'Accept': 'text/event-stream',
                        'mcp-session-id': this.sessionId,
                        ...(this.options.headers || {})
                    },
                    signal: this.controller.signal,
                    dispatcher: sseDispatcher
                });
                if (!getResponse.ok) {
                    throw new Error(`Stream GET error! status: ${getResponse.status}`);
                }
                consecutiveFailures = 0;
                // Returns when the stream ends (server closed it, or undici's
                // idle bodyTimeout fired as a thrown error caught below).
                await this.readStream(getResponse.body);
            } catch (err) {
                if (err.name === 'AbortError' || (this.controller && this.controller.signal.aborted)) {
                    break;
                }
                consecutiveFailures += 1;
                if (consecutiveFailures >= 5) {
                    const giveUp = new Error(`Persistent SSE stream failed ${consecutiveFailures} consecutive reconnect attempts: ${err.message}`);
                    this.emit('error', giveUp);
                    this.emit('close');
                    return;
                }
            }
            // Small backoff before reopening (also on clean stream end --
            // an immediately-dying stream must not become a hot loop).
            await new Promise((resolve) => setTimeout(resolve, Math.min(1000 * 2 ** consecutiveFailures, 15000)));
        }
        // Deliberate stop(): reject in-flight requests exactly as before.
        this.emit('close');
    }

    async readStream(body, emitClose = false) {
        const decoder = new TextDecoder();
        let buffer = '';
        let eventType = 'message';
        let data = [];

        try {
            for await (const chunk of body) {
                const textChunk = decoder.decode(chunk, { stream: true });
                buffer += textChunk;
                const lines = buffer.split(/\r?\n/);
                buffer = lines.pop() ?? '';

                for (const line of lines) {
                    if (line.startsWith('event:')) {
                        eventType = line.slice(6).trim();
                    } else if (line.startsWith('data:')) {
                        const dataContent = line.startsWith('data: ') ? line.slice(6) : line.slice(5);
                        data.push(dataContent);
                    } else if (line === '') {
                        if (data.length > 0) {
                            this.handleEvent(eventType, data.join('\n'));
                            data = [];
                        }
                        eventType = 'message';
                    }
                }
            }
        } catch (e) {
            throw e;
        } finally {
            if (emitClose) {
                this.emit('close');
            }
        }
    }

    handleEvent(eventType, eventData) {
        if (eventType === 'message') {
            try {
                const message = JSON.parse(eventData);
                if (message && message.id !== undefined && message.method === undefined) this.inFlight.delete(message.id);
                this.emit('message', message);
            } catch (e) {
                console.error('[StreamableHttpTransport] parse error', e, eventData);
            }
        }
    }

    async send(message) {
        if (!this.sessionId) {
            throw new Error('Transport not ready (no session ID)');
        }
        
        const headers = {
            'Content-Type': 'application/json',
            'Accept': 'application/json, text/event-stream',
            'mcp-session-id': this.sessionId,
            'mcp-protocol-version': '2024-11-05',
            ...(this.options.headers || {})
        };
        // dispatcher disables undici's ~300s idle bodyTimeout: this POST's
        // SSE response stream stays silent for the full duration of a long
        // dispatch (e.g. an execute_prompt that thinks for 10+ minutes) and
        // must not be idle-killed -- that would emit 'error', reject every
        // pending request, and orphan the still-running remote session.
        //
        // Bounded retry on connection-level rejections only (see
        // isTransientFetchError): when fetch itself rejects, no response was
        // received and the server almost certainly never processed the
        // request, so a re-send is safe. Observed live (stabilization log
        // Issue 13): sporadic 'fetch failed' on an otherwise-healthy local
        // server was surfacing as sprint-fatal sync errors.
        const SEND_RETRY_DELAYS_MS = [500, 2000];
        const isRequest = message && message.id !== undefined && typeof message.method === 'string';
        if (isRequest) this.inFlight.add(message.id);
        let response;
        for (let attempt = 0; ; attempt++) {
            try {
                response = await undiciFetch(this.url, {
                    method: 'POST',
                    headers,
                    body: JSON.stringify(message),
                    dispatcher: sseDispatcher
                });
                break;
            } catch (err) {
                if (attempt >= SEND_RETRY_DELAYS_MS.length || !isTransientFetchError(err)) {
                    if (isRequest) this.inFlight.delete(message.id);
                    throw err;
                }
                await new Promise((resolve) => setTimeout(resolve, SEND_RETRY_DELAYS_MS[attempt]));
            }
        }
        
        if (!response.ok) {
            if (isRequest) this.inFlight.delete(message.id);
            // .status lets callers classify the failure (404 = unknown
            // session, rejected before any tool ran -- see
            // reconnecting-transport.mjs) without parsing the message.
            const httpErr = new Error(`Failed to send message: HTTP ${response.status}`);
            httpErr.status = response.status;
            try { await response.body?.cancel(); } catch { /* ignore */ }
            throw httpErr;
        }
        
        // The server sends the JSON-RPC response over an SSE stream in the POST response
        this.readStream(response.body).catch(err => {
            if (err.name !== 'AbortError') {
                this.emit('error', err);
            }
        });
    }
    
    /**
     * Send an explicit notifications/cancelled for each of this client's own
     * unanswered requests, so the server stops them. Best effort, bounded.
     */
    async cancelInFlight() {
        const sid = this.sessionId;
        const pending = [...this.inFlight];
        this.inFlight.clear();
        if (!sid) return;
        await Promise.all(pending.map(async (requestId) => {
            try {
                const res = await undiciFetch(this.url, {
                    method: 'POST',
                    headers: {
                        'Content-Type': 'application/json',
                        'Accept': 'application/json, text/event-stream',
                        'mcp-session-id': sid,
                        'mcp-protocol-version': '2024-11-05',
                        ...(this.options.headers || {}),
                    },
                    body: JSON.stringify({ jsonrpc: '2.0', method: 'notifications/cancelled', params: { requestId, reason: 'client released its session' } }),
                    signal: AbortSignal.timeout(5000),
                    dispatcher: sseDispatcher,
                });
                if (res && res.body) await res.body.cancel().catch(() => {});
            } catch { /* best effort: the session may already be gone */ }
        }));
    }

    /**
     * Give unanswered requests up to `waitMs` to finish (also those whose
     * caller stopped waiting), then cancel the rest. The session stays open.
     * @returns {Promise<number>} how many were cancelled
     */
    async endPendingRequests(waitMs) {
        const deadline = Date.now() + waitMs;
        while (this.inFlight.size > 0 && Date.now() < deadline) {
            await new Promise((resolve) => setTimeout(resolve, 100));
        }
        const left = this.inFlight.size;
        await this.cancelInFlight();
        return left;
    }

    /**
     * Release the server-side session (HTTP DELETE with the session id, best
     * effort and short-bounded), then stop(). stop() alone only aborts the
     * local streams and leaves the server's session, McpServer and any member
     * registry entry alive; short-lived callers (apra-fleet call, memberCall)
     * must use close(). Requests still awaiting a response are cancelled
     * first (see inFlight).
     */
    async close() {
        const sid = this.sessionId;
        if (sid) {
            // Cancel this client's own unanswered requests first: a bare
            // session close would leave them running on the server.
            await this.cancelInFlight();
            try {
                const res = await undiciFetch(this.url, {
                    method: 'DELETE',
                    headers: { 'mcp-session-id': sid, ...(this.options.headers || {}) },
                    signal: AbortSignal.timeout(5000),
                    dispatcher: sseDispatcher,
                });
                if (res && res.body) await res.body.cancel().catch(() => {});
            } catch { /* best effort: the server may already be gone */ }
            this.sessionId = null;
        }
        this.stop();
    }

    stop() {
        if (this.controller) {
            this.controller.abort();
            this.controller = null;
        }
    }
}
