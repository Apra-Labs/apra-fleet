// A minimal MCP client over the fleet server's Streamable HTTP endpoint
// (POST /mcp, JSON or SSE answers, session id in the mcp-session-id header).
// No dependencies, so the suite runs from a bare copy on a member with only
// node installed -- the way an MCP client a user runs reaches the server.
//
// toolResult()/execOutcome() mirror tests/integration/member-host/lib/mcp-result.mjs:
// display-only items are dropped; execute_command's exit code comes from
// structuredContent, never from isError.

const PROTOCOL_VERSION = '2025-03-26';

/** Parse a Streamable HTTP response body: plain JSON, or SSE `data:` events. */
export function parseMcpBody(contentType, body) {
  if (/text\/event-stream/i.test(contentType || '')) {
    const msgs = [];
    for (const block of String(body).split(/\r?\n\r?\n/)) {
      const data = block.split(/\r?\n/).filter((l) => l.startsWith('data:')).map((l) => l.slice(5).replace(/^ /, '')).join('\n');
      if (!data) continue;
      try { msgs.push(JSON.parse(data)); } catch { /* keep-alive or partial */ }
    }
    return msgs;
  }
  if (!String(body).trim()) return [];
  const parsed = JSON.parse(body);
  return Array.isArray(parsed) ? parsed : [parsed];
}

export class McpHttpClient {
  /** `headers`: sent on every request, e.g. the install's access secret
   *  (X-Apra-Fleet-Member-Secret, from <data dir>/member-access.key) that an
   *  installed client's MCP config carries. */
  constructor(url, headers = {}) {
    this.url = url;
    this.headers = headers;
    this.sessionId = null;
    this.nextId = 1;
  }

  async #post(payload, timeoutMs) {
    const headers = { ...this.headers, 'content-type': 'application/json', accept: 'application/json, text/event-stream' };
    if (this.sessionId) {
      headers['mcp-session-id'] = this.sessionId;
      headers['mcp-protocol-version'] = PROTOCOL_VERSION;
    }
    const res = await fetch(this.url, {
      method: 'POST', headers, body: JSON.stringify(payload),
      ...(timeoutMs ? { signal: AbortSignal.timeout(timeoutMs) } : {}),
    });
    const sid = res.headers.get('mcp-session-id');
    if (sid) this.sessionId = sid;
    const body = await res.text();
    if (!res.ok && res.status !== 202) throw new Error(`MCP HTTP ${res.status}: ${body.slice(0, 300)}`);
    return parseMcpBody(res.headers.get('content-type'), body);
  }

  async #request(method, params, timeoutMs) {
    const id = this.nextId++;
    const msgs = await this.#post({ jsonrpc: '2.0', id, method, params }, timeoutMs);
    const reply = msgs.find((m) => m && m.id === id);
    if (!reply) throw new Error(`no JSON-RPC reply to ${method}`);
    if (reply.error) throw new Error(`${method}: ${reply.error.message ?? JSON.stringify(reply.error)}`);
    return reply.result;
  }

  async connect() {
    const init = await this.#request('initialize', {
      protocolVersion: PROTOCOL_VERSION,
      capabilities: {},
      clientInfo: { name: 'fitness-secrets', version: '1.0.0' },
    }, 30000);
    await this.#post({ jsonrpc: '2.0', method: 'notifications/initialized' }, 30000);
    return init;
  }

  /** Raw tools/call result ({content, isError, structuredContent}). A
   *  JSON-RPC level error (schema refusal) comes back as an isError result
   *  so callers see every refusal the same way. */
  async callTool(name, args = {}, timeoutMs = 300000) {
    try {
      return await this.#request('tools/call', { name, arguments: args }, timeoutMs);
    } catch (err) {
      return { content: [{ type: 'text', text: String(err.message || err) }], isError: true, rpcError: true };
    }
  }

  async close() {
    if (!this.sessionId) return;
    try {
      await fetch(this.url, { method: 'DELETE', headers: { ...this.headers, 'mcp-session-id': this.sessionId }, signal: AbortSignal.timeout(5000) });
    } catch { /* server may already be gone */ }
  }
}

const isDisplayItem = (c) => /^\s*<apra-fleet-display>/.test(String(c?.text ?? ''))
  || (Array.isArray(c?.annotations?.audience) && c.annotations.audience.length === 1 && c.annotations.audience[0] === 'user');

/** { isError, text (payload items only), structured } of a raw callTool() result. */
export function toolResult(raw) {
  const items = (raw?.content ?? []).filter((c) => !isDisplayItem(c));
  return {
    isError: !!raw?.isError,
    text: items.map((c) => c.text ?? '').join('\n'),
    structured: raw?.structuredContent && typeof raw.structuredContent === 'object' ? raw.structuredContent : null,
  };
}

/** execute_command outcome: { exitCode (-1 when it never ran), stdout, stderr, failure }. */
export function execOutcome(r) {
  const sc = r?.structured;
  if (!sc || typeof sc.exitCode !== 'number') {
    return { exitCode: -1, stdout: '', stderr: String(r?.text ?? ''), failure: r?.isError ? 'error-result' : 'no-structured' };
  }
  if (sc.isError) return { exitCode: -1, stdout: String(sc.stdout ?? ''), stderr: String(sc.stderr ?? ''), failure: String(sc.reason ?? 'error') };
  return { exitCode: sc.exitCode, stdout: String(sc.stdout ?? ''), stderr: String(sc.stderr ?? ''), failure: null };
}
