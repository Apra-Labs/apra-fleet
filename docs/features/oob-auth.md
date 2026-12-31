# OOB Auth -- Terminal Mechanism and SSH/Headless Fallback

Covers the design of the out-of-band credential collection system and its SSH/headless fallback.

---

## Background: Why OOB Auth Exists

Credentials (passwords, API keys) must not pass through the LLM -- the model must never see plaintext secrets. The OOB (out-of-band) mechanism collects credentials in a separate UI context, passes them over a local socket, and delivers them to the fleet server without them appearing in the prompt stream.

---

## Unix Domain Socket (UDS) Architecture

The fleet server creates a socket at `~/.apra-fleet/data/auth.sock` (Linux/macOS) or a Windows named pipe equivalent. This is a filesystem object -- any process running as the same user on the same machine can reach it.

**Flow:**

1. A tool requiring a credential calls `collectOobInput()` (in `src/services/auth-socket.ts`).
2. `collectOobInput` registers a pending auth request with a 10-minute TTL via `createPendingAuth()`.
3. It calls `launchAuthTerminal()` to open a terminal window running `apra-fleet secret --set <memberName>`.
4. The launched process prompts the user, reads input with masked display (LLM cannot see it), and sends the value over the UDS as a JSON message.
5. `collectOobInput` **blocks** -- `waitForPassword()` awaits a Promise that resolves only when the credential arrives over the socket (or a cancellation/timeout fires). The call does not return early with a "Waiting..." status.
6. On receipt, the credential is consumed from the pending store and returned to the caller. The tool call then completes with a success message of the form `[OK] NAME stored [session/persistent]. Use {{secret.NAME}} in commands.`

**Key property:** The UDS socket is a filesystem object -- no GUI or display server is required to write to it. Any process on the machine, including one launched in a second SSH terminal, can deliver credentials.

---

## Display Detection

### Problem

`launchAuthTerminal` attempted GUI terminal emulators in order (`gnome-terminal -> xterm -> x-terminal-emulator`) on Linux. On SSH sessions:

- `which gnome-terminal` succeeds even when `$DISPLAY` is unset (the binary exists but can't connect).
- Spawn succeeds -> process exits immediately -> **"[FAIL] Password entry cancelled"** error fires.
- The error implies the user cancelled, not that the environment is headless.

The same issue on Windows: the credential console (a hidden PowerShell launcher running `Start-Process -Wait`; cmd.exe is never used, so prompt text is never parsed by it) opens a window on the physical console, invisible to the SSH user.

### Solution

`auth-socket.ts` has two environment-variable checks:

```typescript
// Returns true when X11 or Wayland display is available
export function hasGraphicalDisplay(): boolean {
  return Boolean(process.env.DISPLAY || process.env.WAYLAND_DISPLAY);
}

// Returns true when running on an interactive Windows desktop session
// SSH sessions and service contexts have SESSIONNAME !== 'Console'
export function hasInteractiveDesktop(): boolean {
  return process.env.SESSIONNAME === 'Console';
}
```

`launchAuthTerminal` checks these **before** attempting any terminal emulator:

- **Linux, `$DISPLAY` and `$WAYLAND_DISPLAY` both unset:** Skip all GUI terminal emulators. Return actionable fallback message.
- **Windows, `SESSIONNAME !== 'Console'`:** Skip the console launch. Return actionable fallback message.
- **GUI desktop (display available):** auto-launches a terminal.

### Why check env vars rather than probing the socket

Probing (attempting a spawn and checking exit code) is what caused the misleading error in the first place. Env var checks are fast, zero-side-effect, and accurate for the cases that matter: X11/Wayland forwarding sets `$DISPLAY`, and Windows service contexts have a distinct `SESSIONNAME`.

Edge case accepted: X11 forwarding where `$DISPLAY` is set but the forwarded display is unreachable. This is acceptable -- if the terminal fails to launch, existing fallback logic catches it, and a user with X11 forwarding active almost certainly has a working display.

**Windows OOB window close:** Closing the OOB terminal window on Windows returns at once with a cancellation message: a close-signal handler resolves the pending request with a cancellation error, so the tool call does not wait for a password that will never arrive.

---

## Headless fallback

On headless environments, the fallback message names the credential and asks the user to store it as a named secret: run `apra-fleet secret --set NAME` in a terminal on the fleet machine (or use `credential_store_set`), then pass `{{secret.NAME}}` in the credential field when calling the tool again. The member name is never offered as the secret name.

Never enter a secret through an agent's shell escape, such as Claude Code's `!` prefix: it runs with no terminal, so `secret --set` refuses, and piping the value with `-y` would put it in the session transcript.

For what `credential_store_set` does with the value it collects, see [Storing and re-setting a secret](../secret-variables.md#storing-and-re-setting-a-secret).

The `fallback:` prefix is a protocol marker consumed by `collectOobInput` to distinguish the fallback path from a successful terminal launch. It is stripped before the message reaches the user.

---

## Second terminal

`apra-fleet secret --set NAME` can run in any terminal on the fleet machine; the UDS socket is a filesystem object, so no GUI is needed.

- **A call is waiting for NAME** (NAME is the name it waits for: the secret name for `credential_store_set` and a missing `{{secret.NAME}}` in `register_member`, the member name for password and API-key prompts): the value goes to that call. A call that stores the value stores it; a call that only uses it (an SSH password, an LLM or VCS key) does not, unless `--persist` is typed, and the CLI says so.
- **Nothing is waiting for NAME**, as after a headless fallback (the fallback clears the pending request): the command stores NAME persistently. Call the tool again with `{{secret.NAME}}`.

---

## Re-entrancy and Stale State

If a terminal launch fails (fallback path), `collectOobInput` cleans up the pending auth state:
- Clears the `passwordWaiters` entry for the member
- Without this, `hasPendingAuth()` returns `true` on the next call, the re-entrant path skips `launchAuthTerminal`, and the call hangs waiting for a credential that will never arrive.

This cleanup ensures retries always start fresh.
