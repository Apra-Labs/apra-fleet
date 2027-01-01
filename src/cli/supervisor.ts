/**
 * `apra-fleet supervisor [args...]` -- runs the installed fleet-sprint
 * supervisor (serve.mjs) in the foreground.
 *
 * It starts serve.mjs as a child on a real Node, never inside this process: the
 * supervisor launches every sprint, and every bd that is an npm script, with
 * its own process.execPath, and in the single-executable binary that is
 * apra-fleet itself, which answers "unknown command". As a child on Node the
 * supervisor behaves exactly as `node serve.mjs` does, exit log included.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, type ChildProcess } from 'node:child_process';
import { SCHEMAS_DIR } from './config.js';
import { fleetCommand } from './install-guard.js';
import { SUPERVISOR_SERVE_SCRIPT } from '../services/service-manager/supervisor-identity.js';
import { resolveSupervisorNode } from '../services/service-manager/supervisor-toolchain.js';

export interface SupervisorDeps {
  env: Record<string, string | undefined>;
  /** <FLEET_BASE>/workflows/fleet-sprint/bin/serve.mjs */
  serveScript: string;
  /** <FLEET_BASE>/schemas -- the APRA_FLEET_SE_SCHEMAS_DIR default */
  schemasDir: string;
  error(msg: string): void;
}

export function defaultDeps(): SupervisorDeps {
  return { env: process.env, serveScript: SUPERVISOR_SERVE_SCRIPT, schemasDir: SCHEMAS_DIR, error: (m) => console.error(m) };
}

/** Actionable "you have not installed it yet" message -- never a raw module-not-found stack. */
export function missingInstallMessage(serveScript: string): string {
  return (
    `Error: the installed fleet-sprint supervisor was not found at ${serveScript}.\n` +
    `       Install the built-in workflows with: ${fleetCommand(['install'])}\n` +
    `       Then retry: ${fleetCommand(['supervisor'])}`
  );
}

/** The args serve.mjs gets: as typed, kept in the foreground unless they say otherwise. */
export function supervisorChildArgs(argv: string[]): string[] {
  return argv.some(a => ['--detach', '--foreground', '--help', '-h'].includes(a)) ? [...argv] : ['--foreground', ...argv];
}

/** Resolves with the child's exit code once it ends; termination signals are passed on to it. */
function waitForChild(child: ChildProcess): Promise<number> {
  return new Promise((resolve, reject) => {
    const signals: NodeJS.Signals[] = ['SIGINT', 'SIGTERM', 'SIGHUP'];
    const forward = (sig: NodeJS.Signals): void => {
      // Ctrl-C and a closed terminal reach the whole foreground group, the child included.
      if (sig !== 'SIGTERM' && process.stdin.isTTY) return;
      try { child.kill(sig); } catch { /* ended meanwhile */ }
    };
    for (const s of signals) process.on(s, forward);
    const cleanup = (): void => { for (const s of signals) process.removeListener(s, forward); };
    child.once('error', (err) => { cleanup(); reject(err); });
    child.once('exit', (code, signal) => { cleanup(); resolve(code ?? 128 + (signal ? os.constants.signals[signal] : 1)); });
  });
}

/**
 * @param argv everything typed after `supervisor`.
 * @returns process exit code (the caller owns process.exit).
 */
export async function runSupervisor(argv: string[], depsOverride?: Partial<SupervisorDeps>): Promise<number> {
  const deps: SupervisorDeps = { ...defaultDeps(), ...depsOverride };
  if (!fs.existsSync(deps.serveScript)) {
    deps.error(missingInstallMessage(deps.serveScript));
    return 1;
  }
  const env = { ...deps.env, APRA_FLEET_SE_SCHEMAS_DIR: deps.env.APRA_FLEET_SE_SCHEMAS_DIR || deps.schemasDir };
  try {
    const node = /^node(\.exe)?$/i.test(path.basename(process.execPath)) ? process.execPath : resolveSupervisorNode({ envPath: deps.env.PATH ?? deps.env.Path });
    return await waitForChild(spawn(node, [deps.serveScript, ...supervisorChildArgs(argv)], { stdio: 'inherit', env, windowsHide: true }));
  } catch (err) {
    deps.error(`Error: the supervisor could not be started: ${(err as Error).message}`);
    return 1;
  }
}
