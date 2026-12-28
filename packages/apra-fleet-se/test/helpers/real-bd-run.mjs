// One command runner for the real-bd sandbox tests (setup steps and the
// engine's command seam). A failure names how the process ended -- exit code,
// signal, whether node killed it, how long it ran -- so an exit no output
// explains (e.g. a process terminated from outside) is told apart from a bd
// refusal. ASCII only.

import { exec } from 'node:child_process';

/**
 * Run `cmd` for real in `cwd`. Never rejects.
 *
 * @returns {Promise<{ ok: boolean, stdout: string, stderr: string, err: Error|null, code: number|string|null, signal: string|null, killed: boolean, ms: number }>}
 */
export function run(cmd, cwd, env) {
    const t0 = Date.now();
    return new Promise((resolve) => {
        exec(cmd, { cwd, env, windowsHide: true, maxBuffer: 64 * 1024 * 1024 }, (err, stdout, stderr) => {
            resolve({
                ok: !err,
                stdout: stdout || '',
                stderr: stderr || '',
                err,
                code: err ? (err.code ?? null) : 0,
                signal: err ? (err.signal ?? null) : null,
                killed: err ? Boolean(err.killed) : false,
                ms: Date.now() - t0,
            });
        });
    });
}

/** A quoted reference to environment variable `name`, for the shell run() uses (cmd.exe on Windows). */
export const envRef = (name) => (process.platform === 'win32' ? `"%${name}%"` : `"$${name}"`);

/**
 * Run a sandbox setup step; throw with the exit detail and both streams when it fails.
 * Paths and URLs go in `vars` and are named in `cmd` with envRef(), so the set-up steps put no path in shell text.
 */
export async function runOrThrow(sb, cmd, cwd, vars = {}) {
    const r = await run(cmd, cwd, { ...sb.env, ...vars });
    if (r.ok) return r.stdout.trim();
    throw new Error(`sandbox setup: '${cmd}' failed in ${cwd} (code=${r.code} signal=${r.signal} killed=${r.killed} after ${r.ms}ms, vars=${JSON.stringify(vars)}):
stdout: ${r.stdout.trim() || '(empty)'}
stderr: ${r.stderr.trim() || '(empty)'}`);
}
