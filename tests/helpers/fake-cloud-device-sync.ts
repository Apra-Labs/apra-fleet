/**
 * A local fake of the cloud routes device sync uses: /health, the device
 * websocket, the secret manifest (ETag) and the value route. Listens on
 * 127.0.0.1 only; tests never reach a real cloud.
 */
import crypto from 'node:crypto';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { WebSocketServer, type WebSocket } from 'ws';

export interface FakeSecret {
  id: string;
  name: string;
  kind: string;
  valueVersion: number;
  value: string;
  updatedAt: number;
  expiresAt: number | null;
  /** The value route refuses it with this code (403). */
  refuse?: string;
}

export interface FakeCloud {
  server: string;
  wsUrl: string;
  secrets: Map<string, FakeSecret>;
  hits: { health: number; manifest: number; manifest304: number; value: Record<string, number>; upgrades: number; upgradesAtHealth: number[] };
  /** Last If-None-Match the manifest route saw. */
  lastIfNoneMatch: () => string | undefined;
  /** Status to refuse the next upgrades with (0 = accept). */
  rejectUpgrade: (status: number) => void;
  /** Accept each upgrade and close it at once. */
  closeOnAccept: (on: boolean) => void;
  /** What /health returns as wsUrl (default: this server's ws URL). */
  setHealthWsUrl: (url: string | undefined) => void;
  signal: (scope?: string) => void;
  sendRaw: (text: string) => void;
  dropSockets: () => void;
  openSockets: () => number;
  close: () => Promise<void>;
}

export const FAKE_CREDENTIAL = 'fake-device-credential';
export const FAKE_WS = 'ws-fake';

function manifestOf(secrets: Map<string, FakeSecret>) {
  const entries = [...secrets.values()]
    .map(({ id, name, kind, valueVersion, expiresAt, updatedAt }) => ({ id, name, kind, valueVersion, expiresAt, updatedAt }))
    .sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : a.id < b.id ? -1 : 1));
  const manifestVersion = crypto.createHash('sha256').update(JSON.stringify(entries)).digest('hex').slice(0, 32);
  return { manifestVersion, secrets: entries };
}

export async function startFakeCloud(): Promise<FakeCloud> {
  const secrets = new Map<string, FakeSecret>();
  const hits = { health: 0, manifest: 0, manifest304: 0, value: {} as Record<string, number>, upgrades: 0, upgradesAtHealth: [] as number[] };
  let ifNoneMatch: string | undefined;
  let reject = 0;
  let closeAtOnce = false;
  let healthWsUrl: string | undefined;
  const sockets = new Set<WebSocket>();

  const server = http.createServer((req, res) => {
    const url = req.url ?? '';
    const authed = req.headers.authorization === `Bearer ${FAKE_CREDENTIAL}`;
    if (req.method === 'GET' && url === '/health') {
      hits.health++;
      hits.upgradesAtHealth.push(hits.upgrades);
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify(healthWsUrl ? { status: 'ok', wsUrl: healthWsUrl } : { status: 'ok' }));
      return;
    }
    if (!authed) { res.writeHead(401).end(); return; }
    if (req.method === 'GET' && url === `/v1/ws/${FAKE_WS}/device/secrets`) {
      hits.manifest++;
      ifNoneMatch = req.headers['if-none-match'] as string | undefined;
      const m = manifestOf(secrets);
      const etag = `"${m.manifestVersion}"`;
      if (ifNoneMatch === etag) { hits.manifest304++; res.writeHead(304, { etag }).end(); return; }
      res.writeHead(200, { 'content-type': 'application/json', etag });
      res.end(JSON.stringify(m));
      return;
    }
    const vm = url.match(new RegExp(`^/v1/ws/${FAKE_WS}/device/secrets/([^/]+)/value$`));
    if (req.method === 'POST' && vm) {
      const id = decodeURIComponent(vm[1]);
      hits.value[id] = (hits.value[id] ?? 0) + 1;
      const s = secrets.get(id);
      if (!s) { res.writeHead(404, { 'content-type': 'application/json' }).end(JSON.stringify({ error: { code: 'not_found', message: 'secret not found' } })); return; }
      if (s.refuse) { res.writeHead(403, { 'content-type': 'application/json' }).end(JSON.stringify({ error: { code: s.refuse, message: 'refused' } })); return; }
      res.writeHead(200, { 'content-type': 'application/json', 'cache-control': 'no-store' });
      res.end(JSON.stringify({ name: s.name, kind: s.kind, valueVersion: s.valueVersion, expiresAt: s.expiresAt, value: s.value }));
      return;
    }
    res.writeHead(404).end();
  });

  const wss = new WebSocketServer({ noServer: true });
  server.on('upgrade', (req, socket, head) => {
    hits.upgrades++;
    const status = reject || (req.headers.authorization === `Bearer ${FAKE_CREDENTIAL}` ? 0 : 401);
    if (status) {
      socket.end(`HTTP/1.1 ${status} Refused\r\nContent-Length: 0\r\nConnection: close\r\n\r\n`);
      return;
    }
    wss.handleUpgrade(req, socket, head, (ws) => {
      if (closeAtOnce) { ws.close(); return; }
      sockets.add(ws);
      ws.on('close', () => sockets.delete(ws));
    });
  });

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as AddressInfo).port;
  const wsUrl = `ws://127.0.0.1:${port}/`;
  healthWsUrl = wsUrl;

  return {
    server: `http://127.0.0.1:${port}`,
    wsUrl,
    secrets,
    hits,
    lastIfNoneMatch: () => ifNoneMatch,
    rejectUpgrade: (s) => { reject = s; },
    closeOnAccept: (on) => { closeAtOnce = on; },
    setHealthWsUrl: (u) => { healthWsUrl = u; },
    signal: (scope = 'secrets') => { for (const ws of sockets) ws.send(JSON.stringify({ type: 'changed', scope })); },
    sendRaw: (text) => { for (const ws of sockets) ws.send(text); },
    dropSockets: () => { for (const ws of sockets) ws.terminate(); },
    openSockets: () => sockets.size,
    close: async () => {
      for (const ws of sockets) ws.terminate();
      wss.close();
      server.closeAllConnections?.();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}
