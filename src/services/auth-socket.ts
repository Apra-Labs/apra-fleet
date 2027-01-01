import net from 'node:net';
import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { FLEET_DIR } from '../paths.js';
import { credentialSetValue } from './credential-store.js';
import { fleetEvents } from './event-bus.js';

/**
 * The local socket exists ONLY so `apra-fleet secret --set NAME --persist:false`
 * can hand a value to the running server, whose memory holds session secrets.
 * Fleet never opens a window, a page or a prompt, and nothing waits for a value.
 */
const SOCKET_PATH = path.join(FLEET_DIR, 'auth.sock');
const MAX_MESSAGE_BYTES = 64 * 1024;
/** A client that sends nothing for this long is dropped. */
const IDLE_MS = 30_000;
/** After the answer the rest of the input is read and thrown away, at most this long. */
const DRAIN_MS = 5_000;

export interface SessionStoreResult {
  ok: boolean;
  error?: string;
}

const activeSockets = new Set<net.Socket>();
let socketServer: net.Server | null = null;
/**
 * Identity (dev, ino) of the socket file this process bound, POSIX only. Only a
 * process that bound the socket removes the path, and only while it still names
 * that file, so a process that never listened (a stdio server, the CLI, a test)
 * can never delete the running HTTP server's socket.
 */
let ownedSocketFile: { dev: number; ino: number } | null = null;
let closingPromise: Promise<void> | null = null;
/** The start that runs, if one does. cancelled: stop trying, and close what it opens. */
let starting: { promise: Promise<void>; cancelled: boolean } | null = null;
let testPipeGeneration = 0;

/**
 * Names the data folder in the pipe name, so that the CLI reaches the server of
 * its own data folder and no other: two servers of one user have two pipes.
 */
function dataDirTag(): string {
  let dir = path.resolve(FLEET_DIR);
  try { dir = fs.realpathSync.native(dir); } catch { /* not there yet */ }
  return createHash('sha256').update(dir.toLowerCase()).digest('hex').slice(0, 16);
}

export function getSocketPath(): string {
  if (process.platform === 'win32') {
    const username = process.env.USERNAME ?? 'user';
    const suffix = process.env.NODE_ENV === 'test' ? `-${testPipeGeneration}` : '';
    return `\\\\.\\pipe\\apra-fleet-auth-${username}-${dataDirTag()}${suffix}`;
  }
  return SOCKET_PATH;
}

/**
 * Store a delivered value as a memory-only (session) secret on this server,
 * under the same checks credentialSetValue applies with persist false (for
 * example a name that has a persistent record is refused).
 */
export function storeSessionSecret(name: string, value: string): SessionStoreResult {
  if (!/^[a-zA-Z0-9_-]{1,64}$/.test(name)) return { ok: false, error: `Invalid secret name: ${name}` };
  try {
    credentialSetValue(name, value, { persist: false });
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
  try { fleetEvents.emit('credential:stored', { name }); } catch { /* the value is stored all the same */ }
  return { ok: true };
}

type Reply = SessionStoreResult & { reason?: string };

function replyTo(line: string): Reply {
  let msg: { type?: unknown; name?: unknown; value?: unknown; member_name?: unknown } | null;
  try { msg = JSON.parse(line); } catch { return { ok: false, error: 'Invalid JSON' }; }
  if (msg?.type === 'session' && typeof msg.name === 'string' && typeof msg.value === 'string' && msg.value) {
    return storeSessionSecret(msg.name, msg.value);
  }
  // What the CLI of an older release sends first. On no_pending it stores a
  // persistent secret itself; the text, whose start it also knows, is for
  // --persist:false, where it stores nothing.
  if (msg?.type === 'auth') {
    const name = typeof msg.member_name === 'string' && /^[a-zA-Z0-9_-]{1,64}$/.test(msg.member_name) ? msg.member_name : 'this secret';
    return { ok: false, reason: 'no_pending', error: `No pending auth for ${name}: this apra-fleet command is older than the running fleet server; update it to store a memory-only secret` };
  }
  return { ok: false, error: 'Invalid message' };
}

/**
 * One connection: one line in, one answer, closed. Whatever a client sends, and
 * whenever it goes away, only its own connection ends. After the answer the rest
 * of the input is read and dropped: a client that still writes would otherwise
 * get a broken pipe and never see the answer.
 */
function serveConnection(conn: net.Socket): void {
  activeSockets.add(conn);
  let drain: ReturnType<typeof setTimeout> | undefined;
  conn.on('close', () => { clearTimeout(drain); activeSockets.delete(conn); });
  conn.on('error', () => conn.destroy());
  conn.setTimeout(IDLE_MS, () => conn.destroy());
  conn.setEncoding('utf8');
  let buffer = '';
  let bytes = 0;
  let answered = false;
  const answer = (reply: Reply): void => {
    answered = true;
    buffer = '';
    drain = setTimeout(() => conn.destroy(), DRAIN_MS);
    drain.unref?.();
    conn.end(JSON.stringify({ type: 'ack', ...reply }) + '\n');
  };
  conn.on('data', (chunk: string) => {
    if (answered) return;
    buffer += chunk;
    bytes += Buffer.byteLength(chunk);
    if (bytes > MAX_MESSAGE_BYTES) {
      answer({ ok: false, error: `The value is too large for a memory-only secret (at most ${MAX_MESSAGE_BYTES / 1024} KB); nothing was stored.` });
      return;
    }
    const end = buffer.indexOf('\n');
    if (end !== -1) answer(replyTo(buffer.slice(0, end)));
  });
  conn.on('end', () => {
    if (answered) return;
    if (buffer) answer({ ok: false, error: 'Invalid message' });
    else conn.end();
  });
}

/** True when something accepts a connection on `sockPath` within a short bound. */
function socketAnswers(sockPath: string): Promise<boolean> {
  return new Promise((resolve) => {
    const conn = net.connect(sockPath);
    const done = (answered: boolean) => { clearTimeout(timer); conn.destroy(); resolve(answered); };
    const timer = setTimeout(() => done(false), 500);
    conn.once('connect', () => done(true));
    conn.once('error', () => done(false));
  });
}

/** Open the socket. Calling it again while it is open or opening changes nothing. */
export async function ensureAuthSocket(): Promise<void> {
  // If already closing, wait for it to finish before trying to start again
  if (closingPromise) await closingPromise;
  if (socketServer) return;
  if (starting && !starting.cancelled) return starting.promise;
  if (starting) await starting.promise.catch(() => undefined);
  const run = { cancelled: false } as { promise: Promise<void>; cancelled: boolean };
  starting = run;
  run.promise = openSocket(run).finally(() => { if (starting === run) starting = null; });
  return run.promise;
}

async function openSocket(run: { cancelled: boolean }): Promise<void> {
  fs.mkdirSync(FLEET_DIR, { recursive: true, mode: 0o700 });
  const sockPath = getSocketPath();

  // Unlink a stale socket file (Unix only -- named pipes leave none), but never
  // one a live server still answers on: that would cut it off from the CLI.
  if (process.platform !== 'win32' && fs.existsSync(sockPath)) {
    if (await socketAnswers(sockPath)) {
      throw new Error(`another fleet server is already listening on ${sockPath}`);
    }
    try { fs.unlinkSync(sockPath); } catch { /* not present */ }
  }

  const tryListen = (retriesLeft: number): Promise<void> => new Promise((resolve, reject) => {
    if (run.cancelled) { resolve(); return; }
    const server = net.createServer({ allowHalfOpen: true }, serveConnection);

    server.on('error', (err: NodeJS.ErrnoException) => {
      if (socketServer === server) return; // listening: one failed accept ends nothing
      server.close();
      // On Windows, named pipes may not be released immediately after close.
      // Retry a few times with increasing delays before giving up.
      if (err.code === 'EADDRINUSE' && process.platform === 'win32' && retriesLeft > 0) {
        // Increase delay for later retries -- earlier retries happen faster
        const totalRetries = process.env.NODE_ENV === 'test' ? 15 : 5;
        const delayBase = process.env.NODE_ENV === 'test' ? 100 : 250;
        const delay = delayBase * (totalRetries - retriesLeft + 1);
        setTimeout(() => tryListen(retriesLeft - 1).then(resolve, reject), delay);
      } else {
        reject(err);
      }
    });
    server.listen(sockPath, () => {
      if (run.cancelled) { server.close(() => resolve()); return; }
      // Set socket file permissions (Unix only)
      if (process.platform !== 'win32') {
        try { fs.chmodSync(sockPath, 0o600); } catch { /* best effort */ }
        try {
          const st = fs.statSync(sockPath);
          ownedSocketFile = { dev: st.dev, ino: st.ino };
        } catch { ownedSocketFile = null; }
      }
      socketServer = server;
      resolve();
    });
  });

  // Increase retries on Windows where named pipes take longer to release
  // In tests, we retry more aggressively; in production the default is sufficient
  const maxRetries = process.platform === 'win32' ? (process.env.NODE_ENV === 'test' ? 10 : 5) : 0;
  return tryListen(maxRetries);
}

/** Remove the socket file only if it is still the one this process bound. */
function unlinkOwnedSocketFile(): void {
  const owned = ownedSocketFile;
  ownedSocketFile = null;
  if (process.platform === 'win32' || !owned) return;
  const sockPath = getSocketPath();
  try {
    const st = fs.statSync(sockPath);
    if (st.dev !== owned.dev || st.ino !== owned.ino) return; // another server rebound it
    fs.unlinkSync(sockPath);
  } catch { /* already gone */ }
}

/**
 * Close this process's socket server, if it has one, and remove the socket file
 * it bound. A process that never listened changes nothing on disk.
 */
export function cleanupAuthSocket(): Promise<void> {
  // If already closing, wait for it to finish.
  // This ensures that we don't start a new server while the old one is still releasing the pipe.
  if (closingPromise) {
    return closingPromise;
  }

  if (starting) starting.cancelled = true;

  // Destroy all active client connections immediately
  for (const s of activeSockets) {
    s.destroy();
  }
  activeSockets.clear();

  if (!socketServer) return Promise.resolve();

  const server = socketServer;
  socketServer = null; // Clear immediately so ensureAuthSocket knows we are closing

  closingPromise = new Promise((resolve) => {
    server.close(() => {
      const onComplete = () => {
        unlinkOwnedSocketFile();
        if (process.platform === 'win32' && process.env.NODE_ENV === 'test') {
          testPipeGeneration++;
        }
        closingPromise = null;
        resolve();
      };

      if (process.platform === 'win32' && process.env.NODE_ENV !== 'test') {
        // Windows named pipes need extra time to be fully released by the OS.
        // In test mode we use unique pipe names per generation, so no delay needed.
        setTimeout(onComplete, 500);
      } else {
        onComplete();
      }
    });
  });

  return closingPromise;
}

