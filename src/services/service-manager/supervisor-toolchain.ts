/**
 * The Node and bd an auto-started supervisor runs with, as absolute paths
 * resolved and recorded when the supervisor is registered.
 *
 * The supervisor starts every sprint, and every bd that is an npm script, with
 * its own process.execPath. So it has to run on a real Node: inside the
 * single-executable binary those children would be `apra-fleet <script>`.
 */
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { BIN_DIR } from '../../cli/config.js';
import { fleetCommand } from '../../cli/install-guard.js';
import { findExecutableOnPath } from '../../utils/find-on-path.js';

/** The oldest Node fleet-sprint runs on. */
export const FLEET_SE_MIN_NODE: [number, number, number] = [22, 16, 0];

export function nodeVersionSatisfies(raw: string): boolean {
  const m = raw.trim().replace(/^v/, '').match(/^(\d+)\.(\d+)\.(\d+)/);
  if (!m) return false;
  const v = [Number(m[1]), Number(m[2]), Number(m[3])];
  for (let i = 0; i < 3; i++) {
    if (v[i] !== FLEET_SE_MIN_NODE[i]) return v[i] > FLEET_SE_MIN_NODE[i];
  }
  return true;
}

export interface SupervisorToolchain { nodePath: string; bdPath: string }

export interface ToolchainDeps {
  platform?: NodeJS.Platform;
  /** PATH searched for node and bd (default: process.env.PATH). */
  envPath?: string;
  /** Where the installer puts bd when npm's global folder is not writable. */
  binDir?: string;
}

const NEEDS_NODE = `Install Node.js ${FLEET_SE_MIN_NODE.join('.')}+ so that 'node' is on PATH`;

function realOr(p: string): string {
  try { return fs.realpathSync.native(p) || p; } catch { return p; }
}

/**
 * The real Node behind `node` on PATH: a version manager's shim or per-shell
 * link is followed to the interpreter it runs. A Homebrew Cellar path names one
 * version and goes away with the next upgrade, so its stable opt/ path is used.
 */
export function resolveSupervisorNode(deps: ToolchainDeps = {}): string {
  const found = findExecutableOnPath('node', { platform: deps.platform, envPath: deps.envPath });
  if (!found) throw new Error(`Node.js was not found on PATH, and the supervisor needs it. ${NEEDS_NODE}, then run the command again.`);
  let version: string, execPath: string;
  try {
    const out = execFileSync(found, ['-p', 'process.version + "\\n" + process.execPath'], { encoding: 'utf8', stdio: 'pipe', windowsHide: true, timeout: 30_000 });
    [version = '', execPath = ''] = String(out).split(/\r?\n/).map(l => l.trim());
  } catch (err) {
    throw new Error(`${found} could not be run (${(err as Error).message.split('\n')[0]}), and the supervisor needs Node.js. ${NEEDS_NODE}, then run the command again.`);
  }
  if (!nodeVersionSatisfies(version)) {
    throw new Error(`${found} is Node.js ${version || '(unknown version)'}, too old for the supervisor. ${NEEDS_NODE}, then run the command again.`);
  }
  const real = realOr(execPath || found);
  const brew = /^(.*)\/Cellar\/([^/]+)\/[^/]+\/bin\/node$/.exec(real);
  const stable = brew && `${brew[1]}/opt/${brew[2]}/bin/node`;
  return stable && fs.existsSync(stable) ? stable : real;
}

/** Both tools, or an Error that says what is missing and what to do. */
export function resolveSupervisorToolchain(deps: ToolchainDeps = {}): SupervisorToolchain {
  const nodePath = resolveSupervisorNode(deps);
  const bd = findExecutableOnPath('bd', { platform: deps.platform, envPath: deps.envPath })
    ?? findExecutableOnPath('bd', { platform: deps.platform, envPath: deps.binDir ?? BIN_DIR });
  if (!bd) throw new Error(`bd was not found on PATH, and the supervisor needs it. Install it with: ${fleetCommand(['install'])}   Then run the command again.`);
  // The folder's real path (it may be a per-shell link); never the file's, which can be a script somewhere else.
  return { nodePath, bdPath: path.join(realOr(path.dirname(bd)), path.basename(bd)) };
}

/** The recorded tools that are no longer there (none recorded: none missing). */
export function missingSupervisorTools(t: Partial<SupervisorToolchain>): string[] {
  return [t.nodePath, t.bdPath].filter((p): p is string => !!p && !fs.existsSync(p));
}
