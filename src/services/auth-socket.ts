import net from 'node:net';
import fs from 'node:fs';
import { promises as fsPromises } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawn, execSync, execFileSync, ChildProcess } from 'node:child_process';
import { FLEET_DIR } from '../paths.js';
import { encryptPassword } from '../utils/crypto.js';
import { logError } from '../utils/log-helpers.js';
import { windowsExecutable } from '../os/windows-executable.js';
import { escapeShellArg, escapeAppleScriptString, quoteWindowsArgv } from '../utils/shell-escape.js';
import { OOB_TIMEOUT_MS } from '../utils/oob-timeout.js';
import { launchAuthWeb } from './auth-web.js';
import { fleetEvents } from './event-bus.js';

const SOCKET_PATH = path.join(FLEET_DIR, 'auth.sock');
const PENDING_TTL_MS = 10 * 60 * 1000; // 10 minutes
const MAX_BUFFER_SIZE = 64 * 1024; // 64KB — reject oversized messages

/** Appended to `secret --set` when the server launches it for an OOB request. */
export const SERVER_LAUNCHED_FLAG = '--launched-by-server';

/**
 * Checks a delivered value before it is accepted for a pending request.
 * Called with the effective persist flag (the one delivered with the value,
 * else the pending entry's); returns refusal text, or null to accept.
 */
export type OobSubmitValidator = (persist: boolean) => string | null;

/**
 * Why submitPassword refused a value: `no_pending` = nothing is waiting for
 * this name (a CLI with --persist may still store it locally); `refused` = a
 * request is waiting but its validator rejected the value.
 */
export type SubmitRefusalReason = 'no_pending' | 'refused';

export interface SubmitResult {
  ok: boolean;
  error?: string;
  reason?: SubmitRefusalReason;
}

interface PendingAuth {
  encryptedPassword?: string;
  createdAt: number;
  /** The terminal launcher this server spawned for the request. Kept as the
   *  handle, not a bare pid: once it exits its pid can be reused. */
  spawned_child?: ChildProcess;
  persist?: boolean;
  validator?: OobSubmitValidator;
  /**
   * Text of the most recent validator refusal for this request. When the
   * spawned terminal then exits without a delivery (the CLI prints the refusal
   * and exits 1), collectOobInput returns it instead of the generic
   * cancelled message, so the tool reports the real reason.
   */
  lastRefusal?: string;
}

interface PasswordWaiter {
  resolve: (encryptedPassword: string) => void;
  reject: (error: Error) => void;
  timer: ReturnType<typeof setTimeout>;
}

const pendingRequests = new Map<string, PendingAuth>();
const passwordWaiters = new Map<string, PasswordWaiter>();
const activeSockets = new Set<net.Socket>();
let socketServer: net.Server | null = null;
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
 * Kill a terminal launcher this server spawned, only while its own handle says
 * it is still running. A remembered pid alone can belong to an unrelated
 * process once the launcher exits (pids are reused, quickly on Windows).
 */
export function killSpawnedChild(child: ChildProcess | undefined): void {
  if (!child || !child.pid) return;
  if (child.exitCode !== null || child.signalCode !== null) return; // exited: its pid is not ours any more
  const pid = child.pid;
  try {
    if (process.platform === 'win32') {
      execFileSync(windowsExecutable('taskkill'), ['/F', '/PID', String(pid)], { stdio: 'ignore', windowsHide: true });
    } else {
      process.kill(pid, 'SIGTERM');
    }
  } catch {
    // Process may have already exited
  }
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

  // Unlink stale socket (Unix only — named pipes don't leave stale files)
  if (process.platform !== 'win32') {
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
          if (msg.type === 'auth' && msg.member_name && msg.password) {
            const res = submitPassword(msg.member_name, msg.password, msg.persist);
            // Best-effort: JS strings are immutable; original may persist in V8 heap until GC
            (msg as any).password = '';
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
        // Increase delay for later retries — earlier retries happen faster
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

export function createPendingAuth(memberName: string, opts?: { validator?: OobSubmitValidator }): void {
  // Clean expired entries
  const now = Date.now();
  for (const [name, entry] of pendingRequests) {
    if (now - entry.createdAt > PENDING_TTL_MS) {
      pendingRequests.delete(name);
    }
  }
  pendingRequests.set(memberName, { createdAt: now, ...(opts?.validator ? { validator: opts.validator } : {}) });
}

export function getPendingPassword(memberName: string): string | null {
  const entry = pendingRequests.get(memberName);
  if (!entry) return null;
  if (Date.now() - entry.createdAt > PENDING_TTL_MS) {
    pendingRequests.delete(memberName);
    return null;
  }
  if (!entry.encryptedPassword) return null;
  // Consume the entry
  const pw = entry.encryptedPassword;
  pendingRequests.delete(memberName);
  return pw;
}

/**
 * Deliver a plaintext credential to a pending auth request: encrypt it
 * immediately, store it on the pending entry, and resolve any waiting tool
 * handler. Shared by the socket handler (CLI entry) and the browser fallback
 * (local web UI entry) so both delivery paths behave identically.
 *
 * When the pending request carries a validator, it runs first with the
 * effective persist flag. On refusal NOTHING changes: the value is not
 * encrypted or kept, the waiter stays pending and the spawned terminal is not
 * killed, so the operator can deliver again (e.g. with --persist) or cancel.
 */
export function submitPassword(memberName: string, plaintext: string, persist?: boolean): SubmitResult {
  const pending = pendingRequests.get(memberName);
  if (!pending) return { ok: false, error: `No pending auth for ${memberName}`, reason: 'no_pending' };
  if (pending.validator) {
    const effectivePersist = persist !== undefined ? !!persist : !!pending.persist;
    let refusal: string | null;
    try {
      refusal = pending.validator(effectivePersist);
    } catch (err) {
      // A throwing validator refuses (fail closed), never accepts.
      refusal = (err instanceof Error ? err.message : String(err)) || 'Value refused by the waiting request.';
    }
    if (refusal) {
      pending.lastRefusal = refusal;
      return { ok: false, error: refusal, reason: 'refused' };
    }
  }
  // Encrypt immediately; plaintext is never stored or logged.
  pending.encryptedPassword = encryptPassword(plaintext);
  if (persist !== undefined) pending.persist = !!persist;
  // Kill the spawned terminal process if one was launched.
  if (pending.spawned_child) {
    killSpawnedChild(pending.spawned_child);
    pending.spawned_child = undefined;
  }
  const waiter = passwordWaiters.get(memberName);
  if (waiter) {
    clearTimeout(waiter.timer);
    passwordWaiters.delete(memberName);
    waiter.resolve(pending.encryptedPassword);
    fleetEvents.emit('credential:stored', { name: memberName });
  }
  return { ok: true };
}

/**
 * Wait for a pending auth password to arrive over the socket.
 * Returns the encrypted password, or rejects on timeout.
 */
export function waitForPassword(memberName: string, timeoutMs: number = OOB_TIMEOUT_MS): Promise<string> {
  // Race: password may have arrived before we started waiting
  const existing = getPendingPassword(memberName);
  if (existing) return Promise.resolve(existing);

  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      passwordWaiters.delete(memberName);
      const pending = pendingRequests.get(memberName);
      killSpawnedChild(pending?.spawned_child);
      // Read the recorded refusal before the entry is deleted: a refused
      // terminal left at its pause (or an abandoned web form) times out, and
      // the refusal is the real reason.
      const refusal = pending?.lastRefusal;
      pendingRequests.delete(memberName);
      const err: Error & { refusal?: string } = new Error(`Password entry timed out for ${memberName}`);
      if (refusal) err.refusal = refusal;
      reject(err);
    }, timeoutMs);

    passwordWaiters.set(memberName, { resolve, reject, timer });
  });
}

export function cancelPendingAuth(memberName: string): void {
  const pending = pendingRequests.get(memberName);
  killSpawnedChild(pending?.spawned_child);
  const waiter = passwordWaiters.get(memberName);
  if (waiter) { clearTimeout(waiter.timer); waiter.reject(new Error('cancelled')); }
  passwordWaiters.delete(memberName);
  pendingRequests.delete(memberName);
}

export function hasPendingAuth(memberName: string): boolean {
  const entry = pendingRequests.get(memberName);
  if (!entry) return false;
  if (Date.now() - entry.createdAt > PENDING_TTL_MS) {
    pendingRequests.delete(memberName);
    return false;
  }
  return true;
}

export function cleanupAuthSocket(): Promise<void> {
  // If already closing, wait for it to finish.
  // This ensures that we don't start a new server while the old one is still releasing the pipe.
  if (closingPromise) {
    return closingPromise;
  }

  // Reject any pending waiters immediately
  for (const [, waiter] of passwordWaiters) {
    clearTimeout(waiter.timer);
    waiter.reject(new Error('Auth socket closed'));
  }
  passwordWaiters.clear();
  pendingRequests.clear();

  // Destroy all active client connections immediately
  for (const s of activeSockets) {
    s.destroy();
  }
  activeSockets.clear();

  if (!socketServer) {
    if (process.platform !== 'win32') {
      try { fs.unlinkSync(getSocketPath()); } catch { /* ignore */ }
    }
    return Promise.resolve();
  }

  const server = socketServer;
  socketServer = null; // Clear immediately so ensureAuthSocket knows we are closing

  closingPromise = new Promise((resolve) => {
    server.close(() => {
      const onComplete = () => {
        if (process.platform !== 'win32') {
          try { fs.unlinkSync(getSocketPath()); } catch { /* ignore */ }
        }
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

/**
 * Outcome of an out-of-band collection: the encrypted value (with the
 * delivered persist flag), or a fallback message for the tool to return.
 * `refused` is set when the fallback carries a validator refusal (the
 * terminal ended after the waiting request refused the delivered value).
 */
export interface OobCollectResult {
  password?: string;
  fallback?: string;
  persist?: boolean;
  refused?: true;
}

type OobLaunchFn = (
  name: string,
  extraArgs: string[] | undefined,
  onExit: (code: number | null) => void,
) => string;


/**
 * Core logic for out-of-band credential collection.
 * Launches a terminal, then races a password waiter against a cancellation signal.
 */
async function collectOobInput(
  mode: 'password' | 'api-key' | 'confirm',
  memberName: string,
  toolName: string,
  _opts?: { waitTimeoutMs?: number; launchFn?: OobLaunchFn; prompt?: string; additionalArgs?: string[]; validator?: OobSubmitValidator },
): Promise<OobCollectResult> {
  const launch = _opts?.launchFn ?? launchAuthTerminal;
  const waitTimeoutMs = _opts?.waitTimeoutMs;

  const modeArgs = mode === 'api-key' ? ['--api-key'] : mode === 'confirm' ? ['--confirm'] : [];
  const promptArgs = _opts?.prompt ? ['--prompt', _opts.prompt] : [];
  const extraArgs = [...modeArgs, ...promptArgs, ...(_opts?.additionalArgs ?? [])];
  const inputType = mode === 'api-key' ? 'API key' : mode === 'confirm' ? 'confirmation' : 'Password';

  const timeoutMessage = `❌ Password entry timed out for ${memberName}. Call ${toolName} again to retry.`;
  const cancelledMessage = `❌ Password entry cancelled. Call ${toolName} again to retry.`;
  // The terminal ended without a delivery. When the waiting request refused a
  // delivered value, that refusal is why (the CLI printed it and exited 1), so
  // it is returned instead of the generic cancelled text. Read before the
  // pending entry is deleted.
  const cancelledResult = (recorded?: string): { fallback: string; refused?: true } => {
    const refusal = recorded ?? pendingRequests.get(memberName)?.lastRefusal;
    return refusal
      ? { fallback: `[FAIL] ${refusal} Call ${toolName} again to retry.`, refused: true }
      : { fallback: cancelledMessage };
  };

  // Re-entrant case
  if (hasPendingAuth(memberName)) {
    const encPw = getPendingPassword(memberName);
    if (encPw) return { password: encPw };
    try {
      // Another process already launched the terminal, just wait for the result.
      return { password: await waitForPassword(memberName, waitTimeoutMs ?? OOB_TIMEOUT_MS) };
    } catch (err: any) {
      return err?.refusal ? cancelledResult(err.refusal) : { fallback: timeoutMessage };
    }
  }

  await ensureAuthSocket();
  createPendingAuth(memberName, { validator: _opts?.validator });

  // Tear-down for the local browser UI if it ends up being the active
  // collector; called on every exit path. A holder object (rather than a bare
  // let) so the assignment inside the Promise executor below stays visible to
  // the type checker at the call sites.
  const webUi: { close: (() => void) | null } = { close: null };

  try {
    const passwordPromise = waitForPassword(memberName, waitTimeoutMs);

    const cancellationPromise = new Promise<{ fallback: string } | null>((resolve, reject) => {
      const result = launch(memberName, extraArgs, (exitCode) => {
        if (exitCode !== 0) {
          reject(new Error('cancelled'));
        }
        // If exit is 0, passwordPromise will win the race.
        // We can resolve this with null to signal completion without a fallback.
        resolve(null);
      });

      if (result.startsWith('fallback:')) {
        // No terminal available. For credential entry, try the local browser UI
        // before giving up to a manual CLI instruction. Confirm prompts and
        // test-injected launchers stay on the original path.
        if (mode !== 'confirm' && !_opts?.launchFn) {
          const webPrompt = _opts?.prompt
            ?? (mode === 'api-key' ? `Enter API key for ${memberName}` : `Enter SSH password for ${memberName}`);
          const web = launchAuthWeb(memberName, mode, webPrompt, (value) => submitPassword(memberName, value));
          if (web.kind === 'launched') {
            webUi.close = web.close;
            // Leave this promise pending: passwordPromise resolves when the
            // browser POSTs the value, or rejects on timeout.
            return;
          }
        }
        const manualMsg = result.slice('fallback:'.length);
        resolve({
          fallback: mode === 'confirm'
            ? `${manualMsg}\n\nOnce the user has entered the ${inputType}, call ${toolName} again with the same parameters.`
            : `${manualMsg}\n\nThen call ${toolName} again with {{secret.NAME}} in place of the missing ${inputType}.`,
        });
      }
    });

    const raceResult = await Promise.race([passwordPromise, cancellationPromise]);

    if (raceResult === null) {
      // The terminal exited with code 0 (some terminal launchers exit 0 even
      // on user-close). Wait briefly for any in-flight socket message — if the user
      // genuinely submitted, the password arrives within milliseconds of process exit.
      // If nothing arrives in 500 ms, treat it as a user cancellation.
      try {
        const pw = await Promise.race([
          passwordPromise,
          new Promise<never>((_, reject) => setTimeout(() => reject(new Error('cancelled')), 500)),
        ]);
        const persist = pendingRequests.get(memberName)?.persist;
        pendingRequests.delete(memberName);
        webUi.close?.();
        return { password: pw, persist };
      } catch {
        const cancelled = cancelledResult();
        const waiter = passwordWaiters.get(memberName);
        if (waiter) { clearTimeout(waiter.timer); passwordWaiters.delete(memberName); }
        pendingRequests.delete(memberName);
        webUi.close?.();
        return cancelled;
      }
    }

    // Handle the fallback case from the cancellation promise
    if (typeof raceResult === 'object' && raceResult?.fallback) {
      // Clean up stale state so a retry can launch a fresh terminal.
      // Without this, hasPendingAuth() returns true on the next call,
      // the re-entrant path skips launchAuthTerminal, and the call hangs.
      const waiter = passwordWaiters.get(memberName);
      if (waiter) {
        clearTimeout(waiter.timer);
        passwordWaiters.delete(memberName);
      }
      pendingRequests.delete(memberName);
      webUi.close?.();
      return raceResult;
    }

    const persist = pendingRequests.get(memberName)?.persist;
    pendingRequests.delete(memberName);
    webUi.close?.();
    return { password: raceResult as string, persist };
  } catch (err: any) {
    const cancelled = cancelledResult();
    // Clean up the pending request if the user cancelled.
    const waiter = passwordWaiters.get(memberName);
    if (waiter) {
      clearTimeout(waiter.timer);
      passwordWaiters.delete(memberName);
    }
    pendingRequests.delete(memberName);
    webUi.close?.();

    if (err.message === 'cancelled') {
      return cancelled;
    }
    // It must be a timeout from waitForPassword; a refusal recorded before it
    // fired is the real reason.
    return err.refusal ? cancelledResult(err.refusal) : { fallback: timeoutMessage };
  }
}


/**
 * Collect a password out-of-band.
 * @see collectOobInput
 */
export async function collectOobPassword(
  memberName: string,
  toolName: string,
  _opts?: { waitTimeoutMs?: number; launchFn?: OobLaunchFn; prompt?: string },
): Promise<OobCollectResult> {
  return collectOobInput('password', memberName, toolName, _opts);
}

/**
 * Collect an API key out-of-band.
 * `validator` (optional) is checked on every delivery before the value is
 * accepted; a refusal is sent back to the delivering CLI/browser and the
 * request stays open (see submitPassword).
 * @see collectOobInput
 */
export async function collectOobApiKey(
  memberName: string,
  toolName: string,
  _opts?: { waitTimeoutMs?: number; launchFn?: OobLaunchFn; prompt?: string; askPersist?: boolean; validator?: OobSubmitValidator },
): Promise<OobCollectResult> {
  const additionalArgs = _opts?.askPersist ? ['--ask-persist'] : [];
  return collectOobInput('api-key', memberName, toolName, { ...(_opts ?? {}), additionalArgs });
}


/**
 * Prompt the user out-of-band to confirm a network-egress operation.
 * Returns true if the user confirmed, false if they cancelled or timed out.
 */
export async function collectOobConfirm(
  credentialName: string,
  _opts?: { waitTimeoutMs?: number; launchFn?: OobLaunchFn; command?: string; memberName?: string },
): Promise<{ confirmed: boolean; terminalUnavailable: boolean }> {
  const additionalArgs: string[] = [];
  if (_opts?.command) {
    additionalArgs.push('--context', _opts.command.slice(0, 200));
  }
  if (_opts?.memberName) {
    additionalArgs.push('--on', _opts.memberName);
  }
  const result = await collectOobInput('confirm', credentialName, 'execute_command', {
    ..._opts,
    additionalArgs: additionalArgs.length > 0 ? additionalArgs : undefined,
  });
  if (result.fallback) return { confirmed: false, terminalUnavailable: true };
  return { confirmed: Boolean(result.password), terminalUnavailable: false };
}

/**
 * Resolve dist/index.js (the CLI entry) from this module's file URL. Uses
 * fileURLToPath: `new URL(u).pathname` yields "/C:/..." on Windows, which
 * path.resolve turns into "C:\C:\...". `windows` forces Windows semantics so the
 * Windows case is testable on any host.
 */
export function resolveDevIndexJs(moduleUrl: string, windows: boolean = process.platform === 'win32'): string {
  const api = windows ? path.win32 : path.posix;
  let file: string;
  try {
    file = fileURLToPath(moduleUrl, { windows });
  } catch {
    // The URL shape does not match the requested OS semantics (e.g. a POSIX
    // module URL while process.platform is overridden). Never crash: use the
    // URL's own path with POSIX path semantics.
    const p = decodeURIComponent(new URL(moduleUrl).pathname);
    return path.posix.resolve(path.posix.dirname(p), '..', 'index.js');
  }
  return api.resolve(api.dirname(file), '..', 'index.js');
}

/**
 * Resolve the command to invoke this binary's `secret` subcommand.
 * Confirm mode uses `secret --confirm`; all credential collection uses `secret --set`.
 * Returns [command, ...args] suitable for spawn().
 */
function getAuthCommand(memberName: string, extraArgs?: string[]): { cmd: string; args: string[] } {
  const extra = extraArgs ?? [];
  const isConfirm = extra.includes('--confirm');

  let cmdArgs: string[];
  if (isConfirm) {
    cmdArgs = ['secret', '--confirm', memberName];
  } else {
    // All credential collection (password, API key) routes through `secret --set`
    cmdArgs = ['secret', '--set', memberName];
    const promptIdx = extra.indexOf('--prompt');
    if (promptIdx !== -1 && promptIdx + 1 < extra.length) {
      cmdArgs.push('--prompt', extra[promptIdx + 1]);
    }
    if (extra.includes('--ask-persist')) {
      cmdArgs.push('--ask-persist');
    }
    // Marks the CLI as server-launched: on a refusal it waits for Enter before
    // exiting so the operator can read the reason in the spawned window.
    cmdArgs.push(SERVER_LAUNCHED_FLAG);
  }

  // SEA binary: process.execPath is the binary itself
  try {
    const sea = require('node:sea');
    if (sea.isSea()) {
      return { cmd: process.execPath, args: cmdArgs };
    }
  } catch { /* not SEA */ }

  // Dev mode: node <path-to-index.js> <command>
  const indexJs = resolveDevIndexJs(import.meta.url);
  return { cmd: process.argv[0], args: [indexJs, ...cmdArgs] };
}

/**
 * The manual-entry instruction shown when no terminal (and no browser UI) can
 * collect a credential. ASCII only.
 *
 * Credential-collection modes name the credential by the caller's prompt
 * label (the `--prompt` value in `extraArgs`, e.g. a provider's
 * missingCredential.promptFor text) and tell the operator to store it under
 * a secret NAME of their choosing, then pass {{secret.NAME}}. The member name
 * is never offered as a secret name: `secret --set <member>` stored the value
 * under the member's name, which no credential field references.
 *
 * Confirm mode keeps `secret --confirm <name>`: there `memberName` IS the
 * credential name being confirmed (see collectOobConfirm).
 */
export function buildHeadlessFallback(memberName: string, reason: string, context?: { command?: string; onMember?: string }, extraArgs?: string[]): string {
  const isConfirm = extraArgs?.includes('--confirm') ?? false;
  let contextLines = '';
  if (context?.onMember && context?.command) {
    contextLines = `\n\n  This command on ${context.onMember} will send credential "${memberName}" over the network:\n  ${context.command}`;
  } else if (context?.command) {
    contextLines = `\n\n  Command: ${context.command}`;
  }
  if (isConfirm) {
    return `fallback:${reason}${contextLines}\n\nRun this in a separate terminal to confirm:\n  ! apra-fleet secret --confirm ${memberName}\n\nAlternatively, pre-store the value with credential_store_set and reference it as {{secret.NAME}} in the credential field.`;
  }
  const promptIdx = extraArgs?.indexOf('--prompt') ?? -1;
  const promptLabel = extraArgs && promptIdx !== -1 && promptIdx + 1 < extraArgs.length
    ? extraArgs[promptIdx + 1]
    : (extraArgs?.includes('--api-key') ? `Enter API key for ${memberName}` : `Enter password for ${memberName}`);
  return `fallback:${reason}${contextLines}\n\nNo terminal is available to ask for this credential: "${promptLabel}".`
    + `\nStore it as a named fleet secret (choose any NAME, e.g. one per credential) in a separate terminal:`
    + `\n  ! apra-fleet secret --set NAME --persist -y`
    + `\n(or use credential_store_set), then pass {{secret.NAME}} in the credential field when calling the tool again.`;
}

/**
 * Returns true when a graphical display is available on Linux/BSD.
 * Checks $DISPLAY (X11) and $WAYLAND_DISPLAY (Wayland).
 */
export function hasGraphicalDisplay(): boolean {
  return Boolean(process.env.DISPLAY || process.env.WAYLAND_DISPLAY);
}

/**
 * Returns true when the process is running inside an SSH session.
 * SSH_TTY is set by the SSH daemon on both Linux and macOS when stdin is a tty.
 */
export function isSSHSession(): boolean {
  return !!process.env.SSH_TTY;
}

/**
 * Returns true when running on an interactive Windows desktop session.
 * SSH and headless service sessions have SESSIONNAME !== 'Console'.
 */
export function hasInteractiveDesktop(): boolean {
  return process.env.SESSIONNAME === 'Console';
}

interface TerminalEntry {
  bin: string;
  execArgs: string[]; // arguments that precede the command to run
}

/**
 * Detect available terminal emulator on Linux/BSD.
 * Checks $TERM_PROGRAM first (set by kitty, WezTerm, Ghostty, etc.) then
 * probes a broad list ordered by popularity on modern distros.
 * Each entry includes the exec-flag convention for that terminal.
 */
function findLinuxTerminal(): TerminalEntry | null {
  // $TERM_PROGRAM is set by several terminals when they launch a shell
  const termProg = process.env.TERM_PROGRAM;
  const termProgramMap: Record<string, TerminalEntry> = {
    kitty:   { bin: 'kitty',    execArgs: [] },
    WezTerm: { bin: 'wezterm',  execArgs: ['start', '--'] },
    ghostty: { bin: 'ghostty',  execArgs: ['-e'] },
  };
  if (termProg && termProgramMap[termProg]) {
    const entry = termProgramMap[termProg];
    try {
      execSync(`which ${entry.bin}`, { stdio: 'ignore', windowsHide: true });
      return entry;
    } catch { /* not in PATH, fall through */ }
  }

  // Ordered probe list: most common on modern Linux first
  const candidates: TerminalEntry[] = [
    { bin: 'kitty',             execArgs: [] },
    { bin: 'alacritty',         execArgs: ['-e'] },
    { bin: 'foot',              execArgs: [] },
    { bin: 'wezterm',           execArgs: ['start', '--'] },
    { bin: 'ghostty',           execArgs: ['-e'] },
    // --wait is required: without it, gnome-terminal hands the window off to
    // gnome-terminal-server and the client process exits immediately (code 0).
    // That premature exit makes collectOobInput see raceResult===null and fall
    // through to the 500ms grace window, cancelling before the user can type.
    // With --wait the client stays alive until the secret CLI exits.
    { bin: 'gnome-terminal',    execArgs: ['--wait', '--'] },
    { bin: 'konsole',           execArgs: ['-e'] },
    { bin: 'xfce4-terminal',    execArgs: ['-x'] },
    { bin: 'mate-terminal',     execArgs: ['-x'] },
    { bin: 'x-terminal-emulator', execArgs: ['-e'] },
    { bin: 'urxvt',             execArgs: ['-e'] },
    { bin: 'xterm',             execArgs: ['-e'] },
    { bin: 'st',                execArgs: ['-e'] },
  ];

  for (const entry of candidates) {
    try {
      execSync(`which ${entry.bin}`, { stdio: 'ignore', windowsHide: true });
      return entry;
    } catch { /* not found */ }
  }
  return null;
}

/**
 * Build the AppleScript that opens a macOS Terminal window, runs the auth
 * command in it, and waits for it to finish. Terminal's `do script` hands the
 * string to the user's login shell, so every argv element is POSIX
 * single-quoted (member names and the --prompt text can carry spaces and
 * caller-supplied host/username values), and the whole command is then escaped
 * for the AppleScript string literal (backslash first, then double quote).
 * The command writes its own exit code to `tmpFile` so the caller can read it.
 * Exported for tests.
 */
export function buildMacTerminalAppleScript(fullArgs: string[], tmpFile: string): string {
  const command = [...fullArgs.map(escapeShellArg), `; echo $? > ${escapeShellArg(tmpFile)}`].join(' ');
  return `
            tell application "Terminal"
                activate
                set w to do script "${escapeAppleScriptString(command)}"
                delay 1
                repeat while busy of w
                    delay 0.5
                end repeat
            end tell
          `;
}

/** Title of the Windows credential-entry console window (set by the child). */
export const WINDOWS_AUTH_WINDOW_TITLE = 'Fleet Password Entry';

/** Env var the `secret` CLI reads to title its console window on Windows. */
export const OOB_WINDOW_TITLE_ENV = 'APRA_FLEET_OOB_WINDOW_TITLE';

// Fixed launcher script: the executable and its argument line arrive via env
// vars, so no caller-influenced text is ever parsed by cmd.exe or PowerShell.
// Start-Process passes the argument line verbatim to CreateProcess, where the
// child's CRT splits it (see quoteWindowsArgv).
const WINDOWS_AUTH_LAUNCHER_PS = [
  "$ErrorActionPreference = 'Stop'",
  '$exe = $env:APRA_FLEET_OOB_EXE',
  '$argLine = $env:APRA_FLEET_OOB_ARGS',
  'Remove-Item Env:APRA_FLEET_OOB_EXE, Env:APRA_FLEET_OOB_ARGS -ErrorAction SilentlyContinue',
  '$p = Start-Process -FilePath $exe -ArgumentList $argLine -Wait -PassThru',
  'exit $p.ExitCode',
].join('; ');

/**
 * Build the spawn() call that opens the Windows credential-entry console.
 * Returns the file/argv for a hidden PowerShell launcher plus the env vars it
 * reads. Exported for tests.
 */
export function buildWindowsAuthLaunch(fullArgs: string[]): { file: string; args: string[]; env: Record<string, string> } {
  const [exe, ...rest] = fullArgs;
  return {
    file: windowsExecutable('powershell.exe'),
    args: ['-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(WINDOWS_AUTH_LAUNCHER_PS, 'utf16le').toString('base64')],
    env: {
      APRA_FLEET_OOB_EXE: exe,
      APRA_FLEET_OOB_ARGS: rest.map(quoteWindowsArgv).join(' '),
      [OOB_WINDOW_TITLE_ENV]: WINDOWS_AUTH_WINDOW_TITLE,
    },
  };
}

/**
 * Launch a new terminal window running `apra-fleet secret --set <memberName>` or `apra-fleet auth <memberName>`.
 * Records the spawned PID in the pending request so it can be killed when credential is received.
 * Returns a user-facing message describing what happened and executes a
 * callback when the spawned terminal process exits.
 */
export function launchAuthTerminal(
  memberName: string,
  extraArgs: string[] | undefined,
  onExit: (code: number | null) => void,
): string {
  const { cmd, args } = getAuthCommand(memberName, extraArgs);
  const fullArgs = [cmd, ...args];
  let child: ChildProcess;

  // Extract context args for headless fallback messages
  const ctxIdx = extraArgs?.indexOf('--context') ?? -1;
  const onIdx = extraArgs?.indexOf('--on') ?? -1;
  const fallbackContext = {
    command: ctxIdx !== -1 && extraArgs && ctxIdx + 1 < extraArgs.length ? extraArgs[ctxIdx + 1] : undefined,
    onMember: onIdx !== -1 && extraArgs && onIdx + 1 < extraArgs.length ? extraArgs[onIdx + 1] : undefined,
  };

  try {
    const platform = process.platform;

    if (platform === 'win32' && !hasInteractiveDesktop()) {
      return buildHeadlessFallback(memberName, 'No interactive desktop session detected (SSH or service context).', fallbackContext, extraArgs);
    }

    if (platform === 'linux' && !hasGraphicalDisplay()) {
      return buildHeadlessFallback(memberName, 'No graphical display detected (SSH or headless session).', fallbackContext, extraArgs);
    }

    if (platform === 'darwin' && isSSHSession()) {
      return buildHeadlessFallback(memberName, 'SSH session detected -- no terminal emulator available (SSH_TTY is set).', fallbackContext, extraArgs);
    }

    if (platform === 'darwin') {
      // macOS: Use a complex AppleScript to wait for the window to close and get an exit code.
      // This is memory-hardened by writing the exit code to a temp file.
      (async () => {
        let exitCode = 1; // Default to cancellation
        const tmpFile = path.join(os.tmpdir(), `fleet-auth-exit-${Date.now()}`);
        try {
          const appleScript = buildMacTerminalAppleScript(fullArgs, tmpFile);

          const child = spawn('osascript', ['-']);
          child.stdin.write(appleScript);
          child.stdin.end();

          child.on('close', async (code) => {
            if (code !== 0) {
              // osascript itself failed.
              onExit(1);
              return;
            }
            try {
              const codeStr = await fsPromises.readFile(tmpFile, 'utf-8');
              exitCode = parseInt(codeStr.trim(), 10);
              if (isNaN(exitCode)) exitCode = 1;
            } catch {
              exitCode = 1; // Assume cancellation if file not found (e.g., window closed manually)
            } finally {
              await fsPromises.unlink(tmpFile).catch(() => {});
              onExit(exitCode);
            }
          });
          child.on('error', (err) => {
            logError('auth_socket', `Failed to launch osascript for auth: ${err.message}`);
            onExit(1);
          });
        } catch (e) {
          onExit(1); // Default to cancellation on any unexpected error.
        }
      })();
      return 'launched';
    } else if (platform === 'win32') {
      // Windows: a hidden PowerShell launcher opens the new console window with
      // Start-Process -Wait, so the exit event fires when that window closes.
      // cmd.exe is deliberately not involved (it expands % and treats & | ^ as
      // operators inside the --prompt text); see buildWindowsAuthLaunch.
      const launch = buildWindowsAuthLaunch(fullArgs);
      child = spawn(launch.file, launch.args, { stdio: 'ignore', windowsHide: true, env: { ...process.env, ...launch.env } });
      if (child.pid) {
        const pending = pendingRequests.get(memberName);
        if (pending) pending.spawned_child = child;
      }
    } else {
      // Linux: find available terminal emulator and use its exec-flag convention.
      const terminal = findLinuxTerminal();
      if (!terminal) {
        return `fallback:Could not find a terminal emulator. Ask the user to run manually:\n  ${[cmd, ...args].join(' ')}\nAlternatively, pre-store the value with credential_store_set and reference it as {{secret.NAME}} in the credential field.`;
      }
      child = spawn(terminal.bin, [...terminal.execArgs, ...fullArgs], { detached: true, stdio: 'ignore' });
      if (child.pid) {
        const pending = pendingRequests.get(memberName);
        if (pending) pending.spawned_child = child;
      }
    }

    child.on('close', onExit);
    child.on('error', (err) => {
      logError('auth_socket', `Failed to launch terminal for ${memberName}: ${err.message}`);
      onExit(1); // Treat spawn error as a non-zero exit.
    });
    child.unref();

    return 'launched';
  } catch (err: any) {
    return `fallback:Could not open a terminal window. Ask the user to run manually:\n  ${[cmd, ...args].join(' ')}\nError: ${err.message}\nAlternatively, pre-store the value with credential_store_set and reference it as {{secret.NAME}} in the credential field.`;
  }
}