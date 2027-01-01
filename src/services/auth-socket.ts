import net from 'node:net';
import fs from 'node:fs';
import path from 'node:path';
import { FLEET_DIR } from '../paths.js';
import { credentialSetValue } from './credential-store.js';

/**
 * The local socket exists ONLY so `apra-fleet secret --set NAME --persist:false`
 * can hand a value to the running server, whose memory holds session secrets.
 * Fleet never opens a window, a page or a prompt, and nothing waits for a value.
 */
const SOCKET_PATH = path.join(FLEET_DIR, 'auth.sock');
const MAX_BUFFER_SIZE = 64 * 1024; // 64KB -- reject oversized messages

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
let testPipeGeneration = 0;

export function getSocketPath(): string {
  if (process.platform === 'win32') {
    // Note: this path is automatically scoped to the user session by Windows.
    const username = process.env.USERNAME ?? 'user';
    const suffix = process.env.NODE_ENV === 'test' ? `-${testPipeGeneration}` : '';
    return `\\\\.\\pipe\\apra-fleet-auth-${username}${suffix}`;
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
    return { ok: true };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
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

export async function ensureAuthSocket(): Promise<void> {
  // If already closing, wait for it to finish before trying to start again
  if (closingPromise) {
    await closingPromise;
  }

  if (socketServer) return;

  const sockPath = getSocketPath();

  // Ensure parent directory exists
  const sockDir = path.dirname(sockPath);
  if (!fs.existsSync(sockDir)) {
    fs.mkdirSync(sockDir, { recursive: true, mode: 0o700 });
  }

  // Unlink a stale socket file (Unix only -- named pipes leave none), but never
  // one a live server still answers on: that would cut it off from the CLI.
  if (process.platform !== 'win32' && fs.existsSync(sockPath)) {
    if (await socketAnswers(sockPath)) {
      throw new Error(`another fleet server is already listening on ${sockPath}`);
    }
    try { fs.unlinkSync(sockPath); } catch { /* not present */ }
  }

  const tryListen = (retriesLeft: number): Promise<void> => new Promise((resolve, reject) => {
    const server = net.createServer((conn) => {
      activeSockets.add(conn);
      conn.on('close', () => activeSockets.delete(conn));
      let buffer = '';
      conn.on('data', (chunk) => {
        buffer += chunk.toString();
        if (buffer.length > MAX_BUFFER_SIZE) {
          conn.write(JSON.stringify({ type: 'ack', ok: false, error: 'Message too large' }) + '\n');
          conn.end();
          return;
        }
        const newlineIdx = buffer.indexOf('\n');
        if (newlineIdx === -1) return;

        const line = buffer.slice(0, newlineIdx);
        buffer = buffer.slice(newlineIdx + 1);

        try {
          const msg = JSON.parse(line);
          if (msg.type === 'session' && typeof msg.name === 'string' && typeof msg.value === 'string' && msg.value) {
            const res = storeSessionSecret(msg.name, msg.value);
            // Best-effort: JS strings are immutable; original may persist in V8 heap until GC
            (msg as any).value = '';
            conn.write(JSON.stringify({ type: 'ack', ...res }) + '\n');
          } else {
            conn.write(JSON.stringify({ type: 'ack', ok: false, error: 'Invalid message' }) + '\n');
          }
        } catch {
          conn.write(JSON.stringify({ type: 'ack', ok: false, error: 'Invalid JSON' }) + '\n');
        }
      });
    });

    server.on('error', (err: NodeJS.ErrnoException) => {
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

