/**
 * A local fake of the cloud routes device sync uses: /health, the device
 * websocket (ping -> pong with changeSeq, the 10 s pong limit, the close
 * after 5 unanswered pings in a minute), the join, the heartbeat, the secret manifest (ETag,
 * changeSeq in the body and X-Change-Seq), the value route, and the device
 * write routes (secrets POST/PATCH, members, repositories) with the
 * workspace lock. Listens on 127.0.0.1 only; tests never reach a real cloud.
 */
import { folderKey } from '../../src/services/cloud-device-upload.js';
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
  /** The dashboard policy (default confirm, as a legacy row reports). Any string, to test unknown values. */
  networkPolicy?: string;
  /** Default true. */
  deviceLinked?: unknown;
  /** This device's member ids the secret reaches. */
  members?: unknown;
  /** Sent with the entry when set: a temporary secret. */
  transient?: unknown;
  /** The owner turned device updates off for it. */
  devicesMayUpdate?: boolean;
}

/** One device write the fake received (method, route, parsed body). */
export interface FakeWrite {
  method: string;
  route: string;
  body: Record<string, unknown>;
}

/**
 * A fault for the next matching write:
 *  - status: answer with this status and error code, store nothing;
 *  - drop-after-store: store the write, then drop the connection (a lost reply);
 *  - drop-before-store: drop the connection, store nothing.
 */
export type FakeFault =
  | { route: 'secrets' | 'patch' | 'members' | 'memberPatch' | 'repositories' | 'value'; mode: 'status'; status: number; code: string; field?: string }
  | { route: 'secrets' | 'patch' | 'members' | 'memberPatch' | 'repositories' | 'value'; mode: 'drop-after-store' | 'drop-before-store' }
  /** The member's row changes (a concurrent dashboard rename) just before this PATCH is checked. */
  | { route: 'memberPatch'; mode: 'concurrent-rename'; friendlyName: string }
  /** Another field of the member changes just before this PATCH is checked (its version moves, its name does not). */
  | { route: 'memberPatch'; mode: 'bump-version' }
  /** The PATCH succeeds but the cloud stores this spelling of the name (a normalised name). */
  | { route: 'memberPatch'; mode: 'store-as'; friendlyName: string }
  | { route: 'bootstrap'; mode: 'status'; status: number; code: string }
  | { route: 'bootstrap'; mode: 'oversize' }
  | { route: 'manifest'; mode: 'status'; status: number; code: string };

export interface FakeCloud {
  server: string;
  wsUrl: string;
  secrets: Map<string, FakeSecret>;
  hits: { health: number; manifest: number; manifest304: number; value: Record<string, number>; upgrades: number; upgradesAtHealth: number[]; pings: number; pongs: number; bootstrap: number };
  /** The device's change marker (0 until moved). */
  changeSeq: () => number;
  /** Moves the marker (a write that changes what the device is given); returns the new value. */
  bump: () => number;
  /** The manifest reports a changeSeq this much lower than the marker (built before the change). */
  setManifestSeqLag: (n: number) => void;
  /** Authorization headers of each accepted upgrade, in order. */
  upgradeAuth: string[];
  /** The bootstrap reply's commandKeys (absent while undefined). */
  setCommandKeys: (k: unknown) => void;
  /** The credential the fake accepts (default FAKE_CREDENTIAL). */
  setAcceptedCredentials: (c: string[]) => void;
  /** Last If-None-Match the manifest route saw. */
  lastIfNoneMatch: () => string | undefined;
  /** Every manifest request: its Authorization header and If-None-Match. */
  manifestRequests: Array<{ auth: string; ifNoneMatch?: string }>;
  /** Status to refuse the next upgrades with (0 = accept). */
  rejectUpgrade: (status: number) => void;
  /** Accept each upgrade and close it at once. */
  closeOnAccept: (on: boolean) => void;
  /** What /health returns as wsUrl (default: this server's ws URL). */
  setHealthWsUrl: (url: string | undefined) => void;
  /** The workspace lock (device writes answer 403 workspace_locked while true). */
  setLocked: (locked: boolean) => void;
  /** What bootstrap reports as workspace.deviceWrites instead of the lock ('absent': the field is left out). */
  setReportedLock: (v: unknown) => void;
  /** Runs after each bootstrap reply was built. */
  onBootstrapRead: (fn: () => void) => void;
  /** A secret a device creates is left out of the next `pulls` manifest pulls (index lag). */
  setManifestLag: (pulls: number) => void;
  /** The manifest leaves out networkPolicy, deviceLinked and members (an older cloud). */
  setLegacyManifest: (on: boolean) => void;
  /** The body of each accepted heartbeat, in order. */
  beats: Array<{ facts?: Record<string, unknown>; problems?: Array<{ code: string; message?: string }> }>;
  /** Device writes received, in order. */
  writes: FakeWrite[];
  faults: FakeFault[];
  /** The value route returns a different value for these ids (a corrupted copy). */
  corrupt: Set<string>;
  /** Workspace members (a device POST adds one on FAKE_DEVICE); a test may add rows for other devices. */
  members: Map<string, FakeMember>;
  repositories: Map<string, { id: string; url: string }>;
  /**
   * Moves the marker and sends each open socket the pong its next keep-alive
   * ping would get (the cloud never pushes; this stands in for the ping
   * interval, so tests need not wait for it).
   */
  signal: () => void;
  sendRaw: (text: string) => void;
  dropSockets: () => void;
  openSockets: () => number;
  close: () => Promise<void>;
}

export const FAKE_CREDENTIAL = 'fake-device-credential';
export const FAKE_WS = 'ws-fake';
/** The device id the fake gives a member a device creates (the tests' device). */
export const FAKE_DEVICE = 'dev-1';

export interface FakeMember { id: string; friendlyName: string; deviceId: string; workFolder?: string; version?: number; llmProvider?: string; isDefault?: boolean }

function manifestOf(secrets: Map<string, FakeSecret>, hidden: (id: string) => boolean = () => false, legacy = false) {
  const entries = [...secrets.values()].filter((x) => !hidden(x.id))
    .map(({ id, name, kind, valueVersion, expiresAt, updatedAt, networkPolicy, deviceLinked, members, transient }) => (legacy
      ? { id, name, kind, valueVersion, expiresAt, updatedAt }
      : { id, name, kind, networkPolicy: networkPolicy ?? 'confirm', deviceLinked: deviceLinked ?? true, members: members ?? [], valueVersion, expiresAt, updatedAt, ...(transient !== undefined ? { transient } : {}) }))
    .sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : a.id < b.id ? -1 : 1));
  const manifestVersion = crypto.createHash('sha256').update(JSON.stringify(entries)).digest('hex').slice(0, 32);
  return { manifestVersion, secrets: entries };
}

export async function startFakeCloud(): Promise<FakeCloud> {
  const secrets = new Map<string, FakeSecret>();
  let commandKeys: unknown;
  const hits = { health: 0, bootstrap: 0, manifest: 0, manifest304: 0, value: {} as Record<string, number>, upgrades: 0, upgradesAtHealth: [] as number[], pings: 0, pongs: 0 };
  let changeSeq = 0;
  let manifestSeqLag = 0;
  const upgradeAuth: string[] = [];
  let accepted = [FAKE_CREDENTIAL];
  let ifNoneMatch: string | undefined;
  const manifestRequests: Array<{ auth: string; ifNoneMatch?: string }> = [];
  let reject = 0;
  let closeAtOnce = false;
  let healthWsUrl: string | undefined;
  const sockets = new Set<WebSocket>();
  let locked = false;
  let reportedLock: unknown;
  let bootstrapRead: () => void = () => {};
  let lag = 0;
  let legacyManifest = false;
  const visibleAfter = new Map<string, number>();
  const writes: FakeWrite[] = [];
  const beats: FakeCloud['beats'] = [];
  const faults: FakeFault[] = [];
  const corrupt = new Set<string>();
  const members = new Map<string, FakeMember>();
  const repositories = new Map<string, { id: string; url: string }>();

  const server = http.createServer((req, res) => {
    const url = req.url ?? '';
    const authed = accepted.some((c) => req.headers.authorization === `Bearer ${c}`);
    if (req.method === 'GET' && url === '/health') {
      hits.health++;
      hits.upgradesAtHealth.push(hits.upgrades);
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify(healthWsUrl ? { status: 'ok', wsUrl: healthWsUrl } : { status: 'ok' }));
      return;
    }
    if (req.method === 'POST' && url === '/v1/devices/join') {
      req.resume().on('end', () => json(res, 200, { workspaceId: FAKE_WS, device: { id: FAKE_DEVICE, name: 'this-computer' }, credential: FAKE_CREDENTIAL, defaultMember: null }));
      return;
    }
    if (!authed) { json(res, 401, { error: { code: 'revoked', message: 'refused' } }); return; }
    if (req.method === 'GET' && url === `/v1/ws/${FAKE_WS}/bootstrap`) {
      hits.bootstrap++;
      const f = faults.findIndex((x) => x.route === 'bootstrap');
      if (f >= 0) {
        const [fault] = faults.splice(f, 1);
        // A 200 whose body is over the device's 1 MiB reply cap.
        if (fault.mode === 'oversize') { json(res, 200, { members: [], pad: 'p'.repeat(1024 * 1024 + 16) }); return; }
        json(res, (fault as { status: number }).status, { error: { code: 'internal' } });
        return;
      }
      json(res, 200, { workspace: { id: FAKE_WS, ...(reportedLock === 'absent' ? {} : { deviceWrites: reportedLock ?? { unlocked: !locked, until: null } }) }, devices: [], members: [...members.values()].map((m) => ({ ...m, version: m.version ?? 1, isDefault: m.isDefault === true, llmProvider: m.llmProvider ?? 'none' })), projects: [], repositories: [], secrets: [], links: [], workflowDefinitions: [], serverTime: Date.now(), ...(commandKeys !== undefined ? { commandKeys } : {}) });
      bootstrapRead();
      return;
    }
    if (req.method === 'POST' && url === `/v1/ws/${FAKE_WS}/device/heartbeat`) {
      const body: Buffer[] = [];
      req.on('data', (d: Buffer) => body.push(d));
      req.on('end', () => { beats.push(JSON.parse(Buffer.concat(body).toString('utf-8'))); json(res, 200, { serverTime: Date.now(), changeSeq, channels: { v: 1, rev: 1, pingIntervalSec: 300, hint: [{ kind: 'heartbeat' }] } }); });
      return;
    }
    if (req.method === 'GET' && url === `/v1/ws/${FAKE_WS}/device/secrets`) {
      hits.manifest++;
      ifNoneMatch = req.headers['if-none-match'] as string | undefined;
      manifestRequests.push({ auth: String(req.headers.authorization), ...(ifNoneMatch ? { ifNoneMatch } : {}) });
      const mf = takeFault('manifest');
      if (mf?.mode === 'status') { err(res, mf.status, mf.code); return; }
      // Read BEFORE the manifest is built, as the real cloud does.
      const seqNow = Math.max(0, changeSeq - manifestSeqLag);
      const m = manifestOf(secrets, (sid) => (visibleAfter.get(sid) ?? 0) >= hits.manifest, legacyManifest);
      const etag = `"${m.manifestVersion}"`;
      if (ifNoneMatch === etag) { hits.manifest304++; res.writeHead(304, { etag, 'x-change-seq': String(seqNow) }).end(); return; }
      res.writeHead(200, { 'content-type': 'application/json', etag, 'x-change-seq': String(seqNow) });
      res.end(JSON.stringify({ changeSeq: seqNow, ...m }));
      return;
    }
    const vm = url.match(new RegExp(`^/v1/ws/${FAKE_WS}/device/secrets/([^/]+)/value$`));
    if (req.method === 'POST' && vm) {
      const id = decodeURIComponent(vm[1]);
      hits.value[id] = (hits.value[id] ?? 0) + 1;
      const s = secrets.get(id);
      if (!s) { res.writeHead(404, { 'content-type': 'application/json' }).end(JSON.stringify({ error: { code: 'not_found', message: 'secret not found' } })); return; }
      if (s.refuse) { res.writeHead(403, { 'content-type': 'application/json' }).end(JSON.stringify({ error: { code: s.refuse, message: 'refused' } })); return; }
      const vf = takeFault('value');
      if (vf?.mode === 'status') { res.writeHead(vf.status, { 'content-type': 'application/json' }).end(JSON.stringify({ error: { code: vf.code, message: vf.code } })); return; }
      if (vf) { req.socket.destroy(); return; }
      res.writeHead(200, { 'content-type': 'application/json', 'cache-control': 'no-store' });
      res.end(JSON.stringify({ name: s.name, kind: s.kind, valueVersion: s.valueVersion, expiresAt: s.expiresAt, value: corrupt.has(id) ? `${s.value}-corrupted` : s.value }));
      return;
    }
    const wm = url.match(new RegExp(`^/v1/ws/${FAKE_WS}/device/(secrets|members|repositories)(?:/([^/]+))?$`));
    if (wm && (req.method === 'POST' || req.method === 'PATCH')) {
      const chunks: Buffer[] = [];
      req.on('data', (d: Buffer) => chunks.push(d));
      req.on('end', () => handleWrite(req.method as string, wm[1], wm[2] ? decodeURIComponent(wm[2]) : undefined, chunks, req, res));
      return;
    }
    res.writeHead(404).end();
  });

  const json = (res: http.ServerResponse, status: number, body: unknown) => {
    res.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store' });
    res.end(JSON.stringify(body));
  };
  const err = (res: http.ServerResponse, status: number, code: string, field?: string) => json(res, status, { error: { code, message: code, ...(field ? { field } : {}) } });
  let seq = 0;

  function takeFault(route: FakeFault['route']): FakeFault | undefined {
    const i = faults.findIndex((f) => f.route === route);
    return i === -1 ? undefined : faults.splice(i, 1)[0];
  }

  function handleWrite(method: string, kind: string, id: string | undefined, chunks: Buffer[], req: http.IncomingMessage, res: http.ServerResponse) {
    let body: Record<string, unknown> = {};
    try { body = JSON.parse(Buffer.concat(chunks).toString('utf-8') || '{}'); } catch { /* empty */ }
    const route = kind === 'secrets' && method === 'PATCH' ? 'patch' : kind === 'members' && method === 'PATCH' ? 'memberPatch' : kind as FakeFault['route'];
    writes.push({ method, route: kind + (id ? `/${id}` : ''), body });
    const fault = takeFault(route);
    if (fault?.mode === 'drop-before-store') { req.socket.destroy(); return; }
    if (fault?.mode === 'status') { err(res, fault.status, fault.code, fault.field); return; }
    if (locked) { err(res, 403, 'workspace_locked'); return; }
    if (kind === 'members' && method === 'PATCH') {
      const m = id ? members.get(id) : undefined;
      if (!m || m.deviceId !== FAKE_DEVICE) { err(res, 404, 'not_found'); return; }
      if (fault?.mode === 'concurrent-rename') { m.friendlyName = fault.friendlyName; m.version = (m.version ?? 1) + 1; changeSeq++; }
      if (fault?.mode === 'bump-version') { m.version = (m.version ?? 1) + 1; }
      const keys = Object.keys(body).sort().join(',');
      if (keys !== 'friendlyName,version' || typeof body.version !== 'number' || typeof body.friendlyName !== 'string') { err(res, 400, 'invalid_request'); return; }
      if (body.version !== (m.version ?? 1)) { json(res, 409, { error: { code: 'stale', message: 'stale', current: { ...m, version: m.version ?? 1 } } }); return; }
      if ([...members.values()].some((x) => x.id !== m.id && x.friendlyName === body.friendlyName)) { err(res, 409, 'name_taken'); return; }
      m.friendlyName = fault?.mode === 'store-as' ? fault.friendlyName : body.friendlyName;
      m.version = (m.version ?? 1) + 1;
      changeSeq++;
      json(res, 200, { ...m });
      return;
    }
    let reply: [number, unknown];
    if (kind === 'secrets' && method === 'POST') {
      if (body.kind === 'live' || 'script' in body) { err(res, 400, 'invalid_request', 'kind'); return; }
      const name = String(body.name);
      if ([...secrets.values()].some((x) => x.name === name)) { err(res, 409, 'name_taken_on_device'); return; }
      const ms = (body.members as string[] | undefined) ?? [];
      if (ms.length > 20 || ms.some((m) => ![...members.values()].some((x) => x.id === m))) { err(res, 400, 'invalid_request', 'members'); return; }
      const sid = `up-${++seq}`;
      const s: FakeSecret = { id: sid, name, kind: 'static', valueVersion: 1, value: String(body.value), updatedAt: Date.now() + 1, expiresAt: typeof body.expiresAt === 'number' ? body.expiresAt : null, networkPolicy: (body.networkPolicy as string) ?? 'confirm', deviceLinked: true, members: ms };
      secrets.set(sid, s);
      if (lag > 0) visibleAfter.set(sid, hits.manifest + lag);
      reply = [201, { id: sid, name, kind: 'static', networkPolicy: s.networkPolicy, valueVersion: 1, createdByType: 'device' }];
    } else if (kind === 'secrets') {
      const s = id ? secrets.get(id) : undefined;
      if (!s) { err(res, 404, 'not_found'); return; }
      if (s.devicesMayUpdate === false) { err(res, 403, 'devices_may_not_update'); return; }
      s.value = String(body.value);
      s.valueVersion++;
      s.updatedAt = Date.now() + 1;
      reply = [200, { id: s.id, name: s.name, valueVersion: s.valueVersion }];
    } else if (kind === 'members') {
      const fn = String(body.friendlyName);
      if ('projectId' in body || 'repositoryId' in body || 'deviceId' in body) { err(res, 400, 'invalid_request', 'projectId'); return; }
      if ([...members.values()].some((m) => m.friendlyName === fn)) { err(res, 409, 'name_taken'); return; }
      // One member with an LLM and one without may share a folder on a device, no more.
      const llm = String(body.llmProvider ?? 'none');
      const slot = (folder: string, provider: string) => `${folderKey(folder)}#${provider === 'none' ? 'none' : 'llm'}`;
      if ([...members.values()].some((m) => m.deviceId === FAKE_DEVICE && m.workFolder && slot(m.workFolder, m.llmProvider ?? 'none') === slot(String(body.workFolder), llm))) { err(res, 409, 'folder_taken', 'workFolder'); return; }
      const mid = `mem-${++seq}`;
      members.set(mid, { id: mid, friendlyName: fn, deviceId: FAKE_DEVICE, workFolder: String(body.workFolder), version: 1, llmProvider: llm });
      reply = [201, { id: mid, friendlyName: fn, version: 1 }];
    } else {
      const u = String(body.url);
      const key = u.toLowerCase().replace(/^[a-z+]+:\/\//, '').replace(/^[^@/]+@/, '').replace(':', '/').replace(/\.git$/, '').replace(/\/+$/, '');
      const existing = repositories.get(key);
      if (existing) reply = [200, existing];
      else { const rid = `repo-${++seq}`; repositories.set(key, { id: rid, url: u }); reply = [201, { id: rid, url: u }]; }
    }
    if (fault?.mode === 'drop-after-store') { req.socket.destroy(); return; }
    json(res, reply[0], reply[1]);
  }

  const wss = new WebSocketServer({ noServer: true });
  server.on('upgrade', (req, socket, head) => {
    // A device may hang up during the handshake (it drops a socket whose credential was just refused).
    socket.on('error', () => {});
    hits.upgrades++;
    const status = reject || (accepted.some((c) => req.headers.authorization === `Bearer ${c}`) ? 0 : 401);
    if (status) {
      socket.end(`HTTP/1.1 ${status} Refused\r\nContent-Length: 0\r\nConnection: close\r\n\r\n`);
      return;
    }
    wss.handleUpgrade(req, socket, head, (ws) => {
      if (closeAtOnce) { ws.close(); return; }
      sockets.add(ws);
      upgradeAuth.push(String(req.headers.authorization));
      let lastPong = -Infinity;
      const refusedAt: number[] = [];
      ws.on('message', (data) => {
        let f: { type?: unknown } | null = null;
        try { f = JSON.parse(data.toString()); } catch { return; }
        if (f?.type !== 'ping') return;
        hits.pings++;
        const t = Date.now();
        if (t - lastPong < 10_000) {
          refusedAt.push(t);
          while (refusedAt.length && t - refusedAt[0] > 60_000) refusedAt.shift();
          if (refusedAt.length >= 5) ws.close();
          return;
        }
        lastPong = t;
        hits.pongs++;
        ws.send(JSON.stringify({ type: 'pong', changeSeq }));
      });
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
    manifestRequests,
    rejectUpgrade: (s) => { reject = s; },
    closeOnAccept: (on) => { closeAtOnce = on; },
    setHealthWsUrl: (u) => { healthWsUrl = u; },
    setLocked: (l) => { locked = l; },
    setReportedLock: (v) => { reportedLock = v; },
    onBootstrapRead: (fn) => { bootstrapRead = fn; },
    setManifestLag: (n) => { lag = n; },
    setCommandKeys: (k) => { commandKeys = k; },
    setLegacyManifest: (on) => { legacyManifest = on; },
    writes,
    beats,
    faults,
    corrupt,
    members,
    repositories,
    changeSeq: () => changeSeq,
    bump: () => ++changeSeq,
    setManifestSeqLag: (n) => { manifestSeqLag = n; },
    upgradeAuth,
    setAcceptedCredentials: (c) => { accepted = c; },
    signal: () => { changeSeq++; for (const ws of sockets) ws.send(JSON.stringify({ type: 'pong', changeSeq })); },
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
