/**
 * Per-project fleet-sprint supervisor registration with the OS service
 * manager: one launchd LaunchAgent (macOS), systemd --user unit (Linux) or
 * logon scheduled task (Windows) per project, each running the installed
 * supervisor on a real Node, exactly as a hand start does:
 *
 *   <node> WORKFLOWS_DIR/fleet-sprint/bin/serve.mjs --foreground --beads-dir <project dir> --port <n>
 *
 * Node and bd are absolute paths resolved and recorded at registration
 * (supervisor-toolchain.ts). Each definition checks that both are still there
 * before it starts the supervisor and otherwise logs what to do.
 *
 * Names come from supervisor-names.ts (instance id = short hash of the
 * resolved project directory). Registrations are recorded in
 * supervisor-registry.ts.
 *
 * Lifecycle (the fleet-supervisor SKILL.md recipe): start at login, no respawn
 * on exit (launchd KeepAlive false, systemd Restart=no, a task with no revive
 * trigger), and a stop ends only the supervisor, never its running sprints
 * (systemd KillMode=process, launchd AbandonProcessGroup). PATH starts with the
 * folders of the recorded bd and node; on POSIX computeServicePath adds the rest.
 *
 * Trust boundary: the project directory is operator input that lands in a
 * plist, a unit file and a batch file. Every command is an argv array
 * (execFileSync), each definition format is escaped by its own rules, and a
 * path that cannot be represented safely is refused with
 * SupervisorAutostartError before anything is written or run.
 *
 * Loud failure: an absent or unusable service manager (no systemctl, no user
 * bus, no schtasks, no launchctl) throws SupervisorAutostartError naming the
 * cause and the fix; register never reports success it did not get. The one
 * soft outcome is macOS with nobody logged in at the screen (launchctl 125):
 * the plist is kept, launchd loads it at the next login, and register returns
 * status 'awaits-login'.
 */
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { BIN_DIR, SCHEMAS_DIR } from '../../cli/config.js';
import { fleetCommand } from '../../cli/install-guard.js';
import { FLEET_DIR } from '../../paths.js';
import { windowsExecutable } from '../../os/windows-executable.js';
import { processCommandLine } from '../../utils/process-utils.js';
import { computeServicePath, systemdEnvironmentLine } from './service-path.js';
import { SUPERVISOR_SERVE_SCRIPT, stopRegisteredSupervisor, supervisorServeArgs, type StopSupervisorOutcome, type SupervisorSlot } from './supervisor-identity.js';
import { resolveSupervisorToolchain, type SupervisorToolchain } from './supervisor-toolchain.js';
import { supervisorInstanceNames, supervisorPortMarker } from './supervisor-names.js';
import {
  readSupervisorRegistry, writeSupervisorRegistry, type SupervisorServiceRecord,
} from './supervisor-registry.js';
import {
  buildLauncherJs, defaultProbeWsh, encodeTaskXml, launcherArguments, resolveTaskUserId, wscriptPath,
} from './windows.js';

export const SUPERVISOR_AUTOSTART_ERROR_CODE = 'E-SUPERVISOR-AUTOSTART';

/** The supervisor's own default port (packages/apra-fleet-se supervisor DEFAULT_SERVICE_PORT). */
export const SUPERVISOR_DEFAULT_PORT = 8787;

export type SupervisorAutostartReason =
  | 'unsafe-path' | 'missing-dir' | 'port-in-use' | 'bad-port' | 'unsupported-platform'
  | 'not-installed' | 'toolchain' | 'no-service-manager' | 'no-user-bus' | 'register-failed' | 'unregister-failed';

/** The one error type every refusal and service-manager failure throws. */
export class SupervisorAutostartError extends Error {
  /** A changed registration was refused and the previous one put back. */
  previousRestored?: boolean;
  readonly code = SUPERVISOR_AUTOSTART_ERROR_CODE;
  constructor(readonly reason: SupervisorAutostartReason, message: string) {
    super(`${SUPERVISOR_AUTOSTART_ERROR_CODE}: ${message}`);
    this.name = 'SupervisorAutostartError';
  }
}

export type SupervisorPlatform = 'darwin' | 'linux' | 'win32';

export interface SupervisorServiceOptions {
  /** Target platform (default: process.platform). */
  platform?: NodeJS.Platform;
  /** User home (default: os.homedir()). */
  home?: string;
  /** Folder of the Windows wrapper files (default: BIN_DIR). */
  binDir?: string;
  /** The installed supervisor script (default: SUPERVISOR_SERVE_SCRIPT). */
  serveScript?: string;
  /** The installed role schemas the supervisor and its sprints read (default: SCHEMAS_DIR). */
  schemasDir?: string;
  /** Resolves the Node and bd to record (default: from PATH). */
  toolchain?: () => SupervisorToolchain;
  /** macOS: how long a stopped service may take to leave launchd. */
  unloadWaitMs?: number;
  /** Windows: stops the running supervisor before its definition is replaced. */
  stopRunning?: (slot: SupervisorSlot) => Promise<StopSupervisorOutcome>;
  /** Fleet data dir holding the recorded list and logs (default: FLEET_DIR). */
  dataDir?: string;
  /** PATH the POSIX definitions are computed from (default: process.env.PATH). */
  envPath?: string;
  /** Clock for createdAt. */
  now?: () => Date;
  /** Windows: DOMAIN\user of the current account (default: whoami). */
  whoami?: () => string;
  /** Linux: the command line of a process (default: processCommandLine). */
  commandLine?: (pid: number) => string | null;
  /** Windows: whether another process holds the service log, and how long to wait for it. */
  logHeld?: (logPath: string) => boolean;
  logWaitMs?: number;
  /** Windows: whether Windows Script Host runs (default: a probe script). */
  probeWsh?: (env: Record<string, string | undefined>, dir: string) => boolean;
  /** Windows: environment used for SystemRoot (default: process.env). */
  env?: Record<string, string | undefined>;
}

const QUIET = { stdio: 'pipe', windowsHide: true, timeout: 30_000 } as const;

function platformOf(opts: SupervisorServiceOptions): SupervisorPlatform {
  const p = opts.platform ?? process.platform;
  if (p === 'darwin' || p === 'linux' || p === 'win32') return p;
  throw new SupervisorAutostartError('unsupported-platform',
    `supervisor auto-start is not supported on platform '${p}' (supported: macOS launchd, Linux systemd --user, Windows Task Scheduler). Start the supervisor by hand instead.`);
}

function pathApi(platform: SupervisorPlatform): path.PlatformPath {
  return platform === 'win32' ? path.win32 : path.posix;
}

// ---------------------------------------------------------------------------
// Names and paths
// ---------------------------------------------------------------------------

/**
 * Refuse a path that a definition cannot carry safely: control characters
 * (newline included) anywhere; on Windows a double quote (it would end the
 * quoted batch argument) or a percent sign in a path the task XML carries
 * (Task Scheduler expands %VAR%); on Linux a backslash (systemd unescapes it)
 * or leading/trailing whitespace (systemd trims it).
 */
export function assertRepresentablePath(p: string, platform: SupervisorPlatform, what: string, opts: { inTaskXml?: boolean } = {}): void {
  const refuse = (why: string) => {
    throw new SupervisorAutostartError('unsafe-path', `the ${what} ${JSON.stringify(p)} ${why}, so it cannot be written into the service definition safely. Use a path without it.`);
  };
  if (/[\x00-\x1f\x7f]/.test(p)) refuse('contains a control character or newline');
  if (platform === 'win32') {
    if (p.includes('"')) refuse('contains a double quote (")');
    if (opts.inTaskXml && p.includes('%')) refuse('contains a percent sign (%)');
    if (/^\s|\s$/.test(p)) refuse('starts or ends with whitespace');
  }
  if (platform === 'linux') {
    if (p.includes('\\')) refuse('contains a backslash (\\)');
    if (/^\s|\s$/.test(p)) refuse('starts or ends with whitespace');
  }
}

/**
 * The project directory a beads dir argument names: absolute, a trailing
 * `.beads` component stripped (the project folder and its .beads are the same
 * project), and symlinks resolved when it exists. `mustExist` refuses a
 * missing directory (register); lookups accept one (a deleted project can
 * still be de-registered).
 */
export function resolveProjectDir(dir: string, platform: SupervisorPlatform, mustExist: boolean): string {
  const api = pathApi(platform);
  let abs = api.resolve(dir);
  if (api.basename(abs).toLowerCase() === '.beads') abs = api.dirname(abs);
  let real: string | undefined;
  try {
    const r = fs.realpathSync(abs);
    if (typeof r === 'string' && r) real = r;
  } catch { /* missing */ }
  if (real === undefined && mustExist) {
    throw new SupervisorAutostartError('missing-dir', `the project directory ${JSON.stringify(abs)} does not exist. Pass --beads-dir with an existing project folder (or its .beads directory).`);
  }
  return real ?? abs;
}

/** Stable per-project instance id: sha256 of the project dir (case-folded on win32/darwin), first 12 hex chars. */
export function supervisorInstanceId(projectDir: string, platform: SupervisorPlatform): string {
  let key = projectDir;
  if (platform === 'win32') key = key.replace(/\//g, '\\').toLowerCase();
  else if (platform === 'darwin') key = key.toLowerCase();
  return createHash('sha256').update(key, 'utf8').digest('hex').slice(0, 12);
}

interface InstancePaths {
  id: string;
  name: string;
  /** Plist / unit file, or the Windows wrapper .bat. */
  definitionPath: string;
  /** Windows only: the hidden launcher .js beside the wrapper. */
  launcherPath?: string;
  logPath: string;
}

function instancePaths(id: string, platform: SupervisorPlatform, opts: SupervisorServiceOptions): InstancePaths {
  const api = pathApi(platform);
  const home = opts.home ?? os.homedir();
  const binDir = opts.binDir ?? BIN_DIR;
  const dataDir = opts.dataDir ?? FLEET_DIR;
  const names = supervisorInstanceNames(id);
  const logPath = api.join(dataDir, 'logs', `supervisor-service-${id}.log`);
  if (platform === 'darwin') {
    return { id, name: names.macosLabel, definitionPath: api.join(home, 'Library', 'LaunchAgents', `${names.macosLabel}.plist`), logPath };
  }
  if (platform === 'linux') {
    return { id, name: names.linuxUnit, definitionPath: api.join(home, '.config', 'systemd', 'user', names.linuxUnit), logPath };
  }
  const wrapper = api.join(binDir, names.windowsWrapperFile);
  return { id, name: names.windowsTask, definitionPath: wrapper, launcherPath: wrapper.replace(/\.bat$/i, '.js'), logPath };
}

/** The argv of the supervisor process itself. */
export function supervisorServiceArgv(nodePath: string, serveScript: string, projectDir: string, port: number): string[] {
  return [nodePath, serveScript, ...supervisorServeArgs(projectDir, port)];
}

/** What a definition logs when a recorded tool has gone. */
function missingToolText(tool: string, repair: string): string {
  return `${SUPERVISOR_AUTOSTART_ERROR_CODE}: ${tool} is missing, so this supervisor cannot start. Install it again if needed, then run: ${repair}`;
}

function repairCommand(projectDir: string, port: number, platform: SupervisorPlatform): string {
  return fleetCommand(['install', '--supervisor-autostart', '--beads-dir', projectDir, '--supervisor-port', String(port)], platform);
}

/**
 * POSIX: the fixed sh script in front of the supervisor. Every path is a
 * positional parameter, never script text, and `exec` makes node the service's
 * own process. $1 node, $2 bd, $3 the repair command; the rest goes to node.
 */
const POSIX_PREFLIGHT = 'for t in "$1" "$2"; do if [ ! -x "$t" ]; then '
  + `printf '%s\\n' "${missingToolText('$t', '$3')}" >&2; exit 78; fi; done; n=$1; shift 3; exec "$n" "$@"`;

/** The argv a plist or unit runs. */
export function posixDefinitionArgv(tools: SupervisorToolchain, serveScript: string, projectDir: string, port: number): string[] {
  const [node, ...rest] = supervisorServiceArgv(tools.nodePath, serveScript, projectDir, port);
  return ['/bin/sh', '-c', POSIX_PREFLIGHT, 'apra-fleet-supervisor', node, tools.bdPath, repairCommand(projectDir, port, 'linux'), ...rest];
}

/** PATH of a POSIX definition: the recorded bd and node first, so bd is the recorded one. */
function posixServicePath(tools: SupervisorToolchain, platform: 'darwin' | 'linux', envPath: string | undefined): string {
  const first = [tools.bdPath, tools.nodePath].map(p => path.posix.dirname(p));
  return [...new Set([...first, ...computeServicePath({ platform, envPath }).split(':')])].join(':');
}

// ---------------------------------------------------------------------------
// Definition builders (pure; exported for tests)
// ---------------------------------------------------------------------------

/** Escape a value for an XML text node. */
function xmlEscape(s: string): string {
  return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;').replace(/'/g, '&apos;');
}

/** The installed fleet-sprint tree does not carry the role schemas: the definitions say where they are. */
export const SCHEMAS_ENV = 'APRA_FLEET_SE_SCHEMAS_DIR';

export interface PlistParams { label: string; argv: string[]; workingDir: string; servicePath: string; logPath: string; env?: Record<string, string> }

/** The launchd LaunchAgent plist: every string XML-escaped. */
export function buildSupervisorPlist(p: PlistParams): string {
  return [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">',
    '<plist version="1.0">',
    '<dict>',
    '    <key>Label</key>',
    `    <string>${xmlEscape(p.label)}</string>`,
    '    <key>ProgramArguments</key>',
    '    <array>',
    ...p.argv.map(a => `        <string>${xmlEscape(a)}</string>`),
    '    </array>',
    '    <key>WorkingDirectory</key>',
    `    <string>${xmlEscape(p.workingDir)}</string>`,
    '    <key>EnvironmentVariables</key>',
    '    <dict>',
    '        <key>PATH</key>',
    `        <string>${xmlEscape(p.servicePath)}</string>`,
    ...Object.entries(p.env ?? {}).flatMap(([k, v]) => [`        <key>${k}</key>`, `        <string>${xmlEscape(v)}</string>`]),
    '    </dict>',
    // Start at login; never respawn (an explicit shutdown stays down).
    '    <key>RunAtLoad</key>',
    '    <true/>',
    '    <key>KeepAlive</key>',
    '    <false/>',
    // A bootout ends the supervisor only, not the sprints it launched.
    '    <key>AbandonProcessGroup</key>',
    '    <true/>',
    '    <key>StandardOutPath</key>',
    `    <string>${xmlEscape(p.logPath)}</string>`,
    '    <key>StandardErrorPath</key>',
    `    <string>${xmlEscape(p.logPath)}</string>`,
    '</dict>',
    '</plist>',
    '',
  ].join('\n');
}

/**
 * One systemd ExecStart argument: always double-quoted, `\` and `"`
 * backslash-escaped, `%` doubled (unit specifier) and `$` doubled (variable
 * expansion), so it reaches the process as exactly one argv element.
 */
export function systemdQuoteArg(arg: string): string {
  return `"${arg.replace(/\\/g, '\\\\').replace(/"/g, '\\"').replace(/%/g, '%%').replace(/\$/g, '$$$$')}"`;
}

export interface UnitParams { argv: string[]; workingDir: string; servicePath: string; port: number; env?: Record<string, string> }

/** The systemd --user unit. */
export function buildSupervisorUnit(p: UnitParams): string {
  return [
    `# ${supervisorPortMarker(p.port)}`,
    '[Unit]',
    // Description is free text; keep it to the id-free summary (no operator input).
    'Description=Apra Fleet fleet-sprint supervisor (per project)',
    '',
    '[Service]',
    'Type=simple',
    `ExecStart=${p.argv.map(systemdQuoteArg).join(' ')}`,
    `WorkingDirectory=${p.workingDir.replace(/%/g, '%%')}`,
    // No respawn: an explicit shutdown stays down.
    'Restart=no',
    // A stop ends only the supervisor, never the sprints it launched.
    'KillMode=process',
    systemdEnvironmentLine('PATH', p.servicePath),
    ...Object.entries(p.env ?? {}).map(([k, v]) => systemdEnvironmentLine(k, v)),
    '',
    '[Install]',
    'WantedBy=default.target',
    '',
  ].join('\n');
}

/**
 * One cmd.exe / CRT command-line argument inside a .bat: double-quoted (so
 * `&`, `<`, `>`, `|`, `^` and spaces are literal), `%` doubled (a .bat expands
 * %VAR% even inside quotes), and trailing backslashes doubled so they do not
 * escape the closing quote. Double quotes are refused earlier.
 */
export function batchQuoteArg(arg: string): string {
  return `"${arg.replace(/%/g, '%%').replace(/(\\+)$/, '$1$1')}"`;
}

/** Text for `echo` in a .bat: `%` doubled, and the operators cmd acts on outside double quotes escaped. */
function batchEchoText(s: string): string {
  let quoted = false;
  return [...s].map((c) => {
    if (c === '"') quoted = !quoted;
    return c === '%' ? '%%' : !quoted && '&|<>^()'.includes(c) ? `^${c}` : c;
  }).join('');
}

function lockedLogText(log: string): string {
  return `${SUPERVISOR_AUTOSTART_ERROR_CODE}: ${log} is held by another process, most likely an earlier supervisor of this project that still runs, so this supervisor cannot start`;
}

/** Where the Windows wrapper writes when its log is held by another process; absent after a start that got the log. */
export function blockedLogPath(logPath: string): string {
  return logPath.replace(/\.log$/i, '') + '.blocked.log';
}

/** Windows: whether another process has the log open so that nobody else can write to it, as cmd.exe does for `>>`. */
function isLogHeld(logPath: string): boolean {
  try { fs.closeSync(fs.openSync(logPath, 'r+')); return false; } catch (err) { return (err as { code?: string })?.code === 'EBUSY'; }
}

/** Windows: the project's service log when a supervisor started by its wrapper still holds it, registered or not. */
export function heldSupervisorLog(projectDir: string, opts: SupervisorServiceOptions = {}): string | null {
  const platform = platformOf(opts);
  if (platform !== 'win32') return null;
  const { id } = findRecord(projectDir, platform, opts.dataDir ?? FLEET_DIR);
  const { logPath } = instancePaths(id, platform, opts);
  return (opts.logHeld ?? isLogHeld)(logPath) ? logPath : null;
}

/** The service manager's command that stops the project's supervisor, whatever its port. */
export function serviceStopCommand(projectDir: string, opts: SupervisorServiceOptions = {}): string {
  const platform = platformOf(opts);
  const { name } = instancePaths(findRecord(projectDir, platform, opts.dataDir ?? FLEET_DIR).id, platform, opts);
  return platform === 'linux' ? `systemctl --user stop ${name}`
    : platform === 'darwin' ? `launchctl bootout gui/${uid()}/${name}` : `schtasks /End /TN ${name}`;
}

export interface WrapperParams { tools: SupervisorToolchain; serveScript: string; projectDir: string; port: number; logPath: string; env?: Record<string, string> }

/** The Windows wrapper .bat: cd to the project, run the supervisor with output appended to its log. */
export function buildSupervisorWrapperBat(p: WrapperParams): string {
  const logDir = path.win32.dirname(p.logPath);
  const pct = (s: string) => s.replace(/%/g, '%%');
  const log = `>> "${pct(p.logPath)}"`;
  const blocked = `"${pct(blockedLogPath(p.logPath))}"`;
  const argv = supervisorServiceArgv(p.tools.nodePath, p.serveScript, p.projectDir, p.port);
  return [
    '@echo off',
    // UTF-8 file: read the following lines as UTF-8 (non-ASCII profile paths).
    'chcp 65001>nul',
    `if not exist "${pct(logDir)}\\" mkdir "${pct(logDir)}"`,
    `cd /d "${pct(p.projectDir)}"`,
    // cmd runs nothing on a line whose log it cannot open, and says so only on the
    // hidden console. A supervisor that just stopped gives the log free in a moment.
    'set "APRA_FLEET_LOG_FREE="',
    `for /L %%i in (1,1,5) do if not defined APRA_FLEET_LOG_FREE ((call )${log} && set "APRA_FLEET_LOG_FREE=1" || "%SystemRoot%\\System32\\ping.exe" -n 2 127.0.0.1 >nul) 2>nul`,
    `if not defined APRA_FLEET_LOG_FREE echo ${batchEchoText(`${lockedLogText(`"${p.logPath}"`)}. Stop it, then run: ${repairCommand(p.projectDir, p.port, 'win32')}`)} > ${blocked}`,
    'if not defined APRA_FLEET_LOG_FREE exit /b 79',
    `if exist ${blocked} del ${blocked}`,
    ...[p.tools.nodePath, p.tools.bdPath].flatMap(t => [
      // Quoted paths, so & < > | and parentheses in them are literal here too.
      `if not exist "${pct(t)}" echo ${batchEchoText(missingToolText(`"${t}"`, repairCommand(p.projectDir, p.port, 'win32')))} ${log}`,
      `if not exist "${pct(t)}" exit /b 78`,
    ]),
    `set "PATH=${[p.tools.bdPath, p.tools.nodePath].map(t => pct(path.win32.dirname(t))).join(';')};%PATH%"`,
    ...Object.entries(p.env ?? {}).map(([k, v]) => `set "${k}=${pct(v)}"`),
    `${argv.map(batchQuoteArg).join(' ')} ${log} 2>&1`,
    '',
  ].join('\r\n');
}

export interface SupervisorTaskXmlParams { command: string; arguments?: string; userId: string; port: number; projectDir: string }

/**
 * The per-project task: a logon trigger scoped to the current user only (no
 * revive trigger: no respawn), run as that user, never elevated, no time
 * limit. The Description carries the port marker member replace-full uses.
 */
export function buildSupervisorTaskXml(p: SupervisorTaskXmlParams): string {
  const user = xmlEscape(p.userId);
  return [
    '<?xml version="1.0" encoding="UTF-16"?>',
    '<Task version="1.2" xmlns="http://schemas.microsoft.com/windows/2004/02/mit/task">',
    '  <RegistrationInfo>',
    `    <Description>${xmlEscape(`Apra Fleet fleet-sprint supervisor for ${p.projectDir}. ${supervisorPortMarker(p.port)}`)}</Description>`,
    '  </RegistrationInfo>',
    '  <Triggers>',
    '    <LogonTrigger>',
    '      <Enabled>true</Enabled>',
    `      <UserId>${user}</UserId>`,
    '    </LogonTrigger>',
    '  </Triggers>',
    '  <Principals>',
    '    <Principal id="Author">',
    `      <UserId>${user}</UserId>`,
    '      <LogonType>InteractiveToken</LogonType>',
    '      <RunLevel>LeastPrivilege</RunLevel>',
    '    </Principal>',
    '  </Principals>',
    '  <Settings>',
    '    <MultipleInstancesPolicy>IgnoreNew</MultipleInstancesPolicy>',
    '    <DisallowStartIfOnBatteries>false</DisallowStartIfOnBatteries>',
    '    <StopIfGoingOnBatteries>false</StopIfGoingOnBatteries>',
    '    <AllowHardTerminate>true</AllowHardTerminate>',
    '    <StartWhenAvailable>false</StartWhenAvailable>',
    '    <RunOnlyIfNetworkAvailable>false</RunOnlyIfNetworkAvailable>',
    '    <AllowStartOnDemand>true</AllowStartOnDemand>',
    '    <Enabled>true</Enabled>',
    '    <Hidden>false</Hidden>',
    '    <RunOnlyIfIdle>false</RunOnlyIfIdle>',
    '    <WakeToRun>false</WakeToRun>',
    '    <ExecutionTimeLimit>PT0S</ExecutionTimeLimit>',
    '    <Priority>7</Priority>',
    '  </Settings>',
    '  <Actions Context="Author">',
    '    <Exec>',
    `      <Command>${xmlEscape(p.command)}</Command>`,
    ...(p.arguments ? [`      <Arguments>${xmlEscape(p.arguments)}</Arguments>`] : []),
    '    </Exec>',
    '  </Actions>',
    '</Task>',
    '',
  ].join('\r\n');
}

// ---------------------------------------------------------------------------
// Service-manager plumbing
// ---------------------------------------------------------------------------

function errText(err: unknown): string {
  const e = err as { stderr?: Buffer | string; message?: string };
  const stderr = e?.stderr ? String(e.stderr).trim() : '';
  return (stderr || e?.message || String(err)).trim();
}

function isEnoent(err: unknown): boolean {
  return (err as { code?: string } | undefined)?.code === 'ENOENT';
}

function readOrNull(p: string): string | null {
  try {
    const raw = fs.readFileSync(p, 'utf8');
    return typeof raw === 'string' ? raw : null;
  } catch {
    return null;
  }
}

function unlinkQuiet(p: string | undefined): void {
  if (!p) return;
  try { fs.unlinkSync(p); } catch { /* absent */ }
}

function uid(): string {
  return typeof process.getuid === 'function' ? String(process.getuid()) : '501';
}

/** Linux: systemctl present and the user manager reachable, else the typed error. */
function assertSystemdUser(): void {
  try {
    execFileSync('systemctl', ['--user', 'show-environment'], QUIET);
  } catch (err) {
    if (isEnoent(err)) {
      throw new SupervisorAutostartError('no-service-manager',
        'systemctl was not found: supervisor auto-start on Linux needs systemd (systemd --user). On a machine without systemd (e.g. a container), start the supervisor by hand instead.');
    }
    throw new SupervisorAutostartError('no-user-bus',
      `the systemd user manager is not reachable (systemctl --user failed: ${errText(err)}). This happens with no user session bus, e.g. in a container or an SSH session without lingering; log in to a session with systemd --user (or run loginctl enable-linger), or start the supervisor by hand.`);
  }
}

/** Windows: the absolute schtasks.exe, else the typed error. */
function schtasksExe(): string {
  try {
    return windowsExecutable('schtasks');
  } catch (err) {
    throw new SupervisorAutostartError('no-service-manager',
      `schtasks.exe was not found (${errText(err)}): supervisor auto-start on Windows needs Task Scheduler. Check that %SystemRoot%\\System32 is on PATH, or start the supervisor by hand.`);
  }
}

function runSchtasks(exe: string, args: string[]): Buffer | string {
  try {
    return execFileSync(exe, args, QUIET);
  } catch (err) {
    if (isEnoent(err)) {
      throw new SupervisorAutostartError('no-service-manager',
        `schtasks.exe could not be run (${errText(err)}): supervisor auto-start on Windows needs Task Scheduler, or start the supervisor by hand.`);
    }
    throw err;
  }
}

function decodeSchtasks(raw: Buffer | string | undefined | null): string {
  if (raw == null) return '';
  if (typeof raw === 'string') return raw.replace(/\u0000/g, '');
  return raw.toString(raw[0] === 0xff && raw[1] === 0xfe ? 'utf16le' : 'utf8').replace(/\u0000/g, '');
}

function launchctl(args: string[]): void {
  try {
    execFileSync('launchctl', args, QUIET);
  } catch (err) {
    if (isEnoent(err)) {
      throw new SupervisorAutostartError('no-service-manager',
        'launchctl was not found: supervisor auto-start on macOS needs launchd. Start the supervisor by hand instead.');
    }
    throw err;
  }
}

function isNoGuiDomainError(err: unknown): boolean {
  const e = err as { stderr?: unknown; message?: unknown } | undefined;
  return /\b125: Domain does not support specified action/i.test(`${e?.stderr ?? ''}\n${e?.message ?? ''}`);
}

// ---------------------------------------------------------------------------
// Public API
// ---------------------------------------------------------------------------

export type SupervisorRegisterStatus =
  /** Definition written and started (or loaded). */
  | 'created'
  /** Already registered with the same definition: nothing was changed. */
  | 'unchanged'
  /** macOS, nobody logged in at the screen: plist kept, launchd loads it at the next login. */
  | 'awaits-login';

export interface SupervisorRegisterResult {
  status: SupervisorRegisterStatus;
  instance: string;
  /** launchd label / unit file name / task name. */
  name: string;
  port: number;
  projectDir: string;
  definitionPath: string;
  /** This project's supervisor was running and was replaced, because its registration changed. */
  restarted?: boolean;
  /** The supervisor's argv and PATH, for a direct start. */
  argv: string[];
  servicePath: string;
  schemasDir: string;
  logPath: string;
}

function validPort(port: number | undefined): number {
  const p = port ?? SUPERVISOR_DEFAULT_PORT;
  if (!Number.isInteger(p) || p < 1 || p > 65535) {
    throw new SupervisorAutostartError('bad-port', `port ${JSON.stringify(port)} is not a TCP port (1-65535).`);
  }
  return p;
}

/**
 * Register (and start) the supervisor for the project at `beadsDir`.
 * Idempotent for the same project: an identical existing registration is left
 * as is ('unchanged') while it runs and started again when it does not. Without
 * a port the recorded one is kept. A port another recorded project already uses
 * is refused. Throws SupervisorAutostartError on every refusal and failure.
 */
export async function registerSupervisorService(
  beadsDir: string, params: { port?: number; /** This project's supervisor is known to be up. */ running?: boolean } = {}, opts: SupervisorServiceOptions = {},
): Promise<SupervisorRegisterResult> {
  const platform = platformOf(opts);
  const dataDir = opts.dataDir ?? FLEET_DIR;
  validPort(params.port);
  // Refuse an unsafe argument before resolving it: realpath can only add safe
  // components, and nothing must be touched for a refused path.
  assertRepresentablePath(beadsDir, platform, 'project directory');
  const projectDir = resolveProjectDir(beadsDir, platform, true);
  assertRepresentablePath(projectDir, platform, 'project directory');
  const id = supervisorInstanceId(projectDir, platform);
  const ip = instancePaths(id, platform, opts);
  assertRepresentablePath(ip.definitionPath, platform, 'service definition path', { inTaskXml: true });
  assertRepresentablePath(ip.logPath, platform, 'log path');

  const records = readSupervisorRegistry(dataDir);
  const existing = records.find(r => r.instance === id);
  const port = validPort(params.port ?? existing?.port);
  const clash = records.find(r => r.port === port && r.instance !== id);
  if (clash) {
    throw new SupervisorAutostartError('port-in-use',
      `port ${port} is already registered for the supervisor of ${clash.beadsDir}. Pass a different --supervisor-port, or de-register that project first.`);
  }
  const serveScript = opts.serveScript ?? SUPERVISOR_SERVE_SCRIPT;
  if (!fs.existsSync(serveScript)) {
    throw new SupervisorAutostartError('not-installed', `the fleet-sprint supervisor is not installed (${serveScript} does not exist). Run this first: ${fleetCommand(['install'])}`);
  }
  const schemasDir = opts.schemasDir ?? SCHEMAS_DIR;
  // A service starts without the user's environment: with a custom data folder the
  // supervisor would look for the fleet server in the default one.
  const customData = (opts.env ?? process.env).APRA_FLEET_DATA_DIR;
  const customDataDir = customData ? (platform === 'win32' ? path.win32 : path.posix).resolve(customData) : undefined;
  if (customDataDir) assertRepresentablePath(customDataDir, platform, 'APRA_FLEET_DATA_DIR');
  const env = { [SCHEMAS_ENV]: schemasDir, ...(customDataDir ? { APRA_FLEET_DATA_DIR: customDataDir } : {}) };
  let tools: SupervisorToolchain;
  try { tools = (opts.toolchain ?? (() => resolveSupervisorToolchain({ envPath: opts.envPath, binDir: opts.binDir })))(); } catch (err) {
    throw new SupervisorAutostartError('toolchain', (err as Error).message);
  }
  for (const [p, what] of [[serveScript, 'supervisor script path'], [schemasDir, 'schemas path'], [tools.nodePath, 'Node.js path'], [tools.bdPath, 'bd path']]) assertRepresentablePath(p, platform, what);
  const servicePath = platform === 'win32'
    ? [tools.bdPath, tools.nodePath].map(p => path.win32.dirname(p)).concat(opts.envPath ?? process.env.PATH ?? '').join(';')
    : posixServicePath(tools, platform, opts.envPath);
  const base = {
    instance: id, name: ip.name, port, projectDir, definitionPath: ip.definitionPath,
    argv: supervisorServiceArgv(tools.nodePath, serveScript, projectDir, port), servicePath, schemasDir, logPath: ip.logPath,
  };
  // Not recorded, it can still run after a de-registration: launchd and systemd keep its job.
  const running = (!!existing || platform !== 'win32') && (params.running || (await querySupervisorService(projectDir, opts)).running);
  const job: RegisterJob = { ip, tools, serveScript, projectDir, port, servicePath, env, existing, running };

  let status: SupervisorRegisterStatus;
  if (platform === 'darwin') status = await registerMacos(job, opts);
  else if (platform === 'linux') status = registerLinux(job);
  else status = await registerWindows(job, opts);

  const record: SupervisorServiceRecord = {
    beadsDir: projectDir, instance: id, port,
    createdAt: existing?.createdAt ?? (opts.now ?? (() => new Date()))().toISOString(),
    nodePath: tools.nodePath, bdPath: tools.bdPath,
  };
  if (JSON.stringify(existing) !== JSON.stringify(record)) {
    writeSupervisorRegistry([...records.filter(r => r.instance !== id), record], dataDir);
  }
  return { status, restarted: running && status !== 'unchanged', ...base };
}

interface RegisterJob {
  ip: InstancePaths; tools: SupervisorToolchain; serveScript: string; projectDir: string; port: number; servicePath: string; env: Record<string, string>;
  existing?: SupervisorServiceRecord;
  /** The registered supervisor is up, so an identical definition needs nothing. */
  running: boolean;
}

async function registerMacos({ ip, tools, serveScript, projectDir, port, servicePath, env, running }: RegisterJob, opts: SupervisorServiceOptions): Promise<SupervisorRegisterStatus> {
  const plist = buildSupervisorPlist({
    label: ip.name, argv: posixDefinitionArgv(tools, serveScript, projectDir, port), workingDir: projectDir, logPath: ip.logPath, servicePath, env,
  });
  const previous = readOrNull(ip.definitionPath);
  if (running && previous === plist) return 'unchanged';
  fs.mkdirSync(path.posix.dirname(ip.definitionPath), { recursive: true });
  fs.mkdirSync(path.posix.dirname(ip.logPath), { recursive: true });
  const domain = `gui/${uid()}`;
  const service = `${domain}/${ip.name}`;
  // Unload before the definition is touched (AbandonProcessGroup keeps running sprints
  // alive). bootout returns while the old process still shuts down, and launchd refuses
  // to load the same label again until it is gone.
  // Its result says nothing: it also fails while the process is stopping (36, "Operation
  // now in progress"). When nothing is loaded, print fails and the wait ends at once.
  launchctlOk(['bootout', service]);
  const end = Date.now() + (opts.unloadWaitMs ?? 45_000);
  while (launchctlOk(['print', service])) {
    if (Date.now() >= end) {
      throw new SupervisorAutostartError('register-failed', `the running supervisor did not stop in time, so its registration was not changed; launchd loads it again at the next login. Run the command again to change it now.`);
    }
    await new Promise(r => setTimeout(r, 200));
  }
  fs.writeFileSync(ip.definitionPath, plist, 'utf8');
  try {
    launchctl(['bootstrap', domain, ip.definitionPath]);
    return 'created';
  } catch (err) {
    if (isNoGuiDomainError(err)) return 'awaits-login';
    let kept = '';
    if (previous === null) unlinkQuiet(ip.definitionPath);
    else {
      fs.writeFileSync(ip.definitionPath, previous, 'utf8');
      kept = launchctlOk(['bootstrap', domain, ip.definitionPath])
        ? '. The previous registration is back in place and was started again'
        : '. The previous registration is back in place; launchd loads it at the next login';
    }
    const why = err instanceof SupervisorAutostartError ? err.message : `launchctl bootstrap ${domain} ${ip.definitionPath} failed: ${errText(err)}`;
    if (err instanceof SupervisorAutostartError && !kept) throw err;
    const failure = new SupervisorAutostartError('register-failed', `${why}${kept}`);
    failure.previousRestored = kept !== '';
    throw failure;
  }
}

/** Runs launchctl; false when it reports a failure. A missing launchctl still throws. */
function launchctlOk(args: string[]): boolean {
  try { launchctl(args); return true; } catch (err) {
    if (err instanceof SupervisorAutostartError) throw err;
    return false;
  }
}

function registerLinux({ ip, tools, serveScript, projectDir, port, servicePath, env, existing, running }: RegisterJob): SupervisorRegisterStatus {
  assertSystemdUser();
  const unit = buildSupervisorUnit({
    argv: posixDefinitionArgv(tools, serveScript, projectDir, port), workingDir: projectDir, port, servicePath, env,
  });
  if (running && readOrNull(ip.definitionPath) === unit) return 'unchanged';
  fs.mkdirSync(path.posix.dirname(ip.definitionPath), { recursive: true });
  fs.writeFileSync(ip.definitionPath, unit, 'utf8');
  try {
    execFileSync('systemctl', ['--user', 'daemon-reload'], QUIET);
    execFileSync('systemctl', ['--user', 'enable', ip.name], QUIET);
    // A changed definition restarts; KillMode=process keeps running sprints alive.
    execFileSync('systemctl', ['--user', existing || running ? 'restart' : 'start', ip.name], QUIET);
  } catch (err) {
    try { execFileSync('systemctl', ['--user', 'disable', ip.name], QUIET); } catch { /* best-effort */ }
    unlinkQuiet(ip.definitionPath);
    try { execFileSync('systemctl', ['--user', 'daemon-reload'], QUIET); } catch { /* best-effort */ }
    throw new SupervisorAutostartError('register-failed', `registering ${ip.name} with systemd --user failed: ${errText(err)}`);
  }
  return 'created';
}

async function registerWindows({ ip, tools, serveScript, projectDir, port, env: definitionEnv, existing, running }: RegisterJob, opts: SupervisorServiceOptions): Promise<SupervisorRegisterStatus> {
  const exe = schtasksExe();
  const env = opts.env ?? process.env;
  const wrapper = ip.definitionPath;
  const launcher = ip.launcherPath!;
  const bat = buildSupervisorWrapperBat({ tools, serveScript, projectDir, port, env: definitionEnv, logPath: ip.logPath });
  const taskExists = (): boolean => {
    try { runSchtasks(exe, ['/Query', '/TN', ip.name]); return true; } catch (err) {
      if (err instanceof SupervisorAutostartError) throw err;
      return false;
    }
  };
  if (running && readOrNull(wrapper) === bat && taskExists()) return 'unchanged';
  // Task Scheduler starts no second instance of a running task, so a changed
  // definition takes effect only once the old supervisor is down. Its sprints keep running.
  const stopped = existing ? await (opts.stopRunning ?? stopRegisteredSupervisor)({ projectDir, port: existing.port }) : 'not-running';
  // The wrapper ends right after its node; until then the task still counts as running.
  if (stopped === 'stopped') await new Promise(res => setTimeout(res, 1500));
  if (stopped === 'failed') {
    throw new SupervisorAutostartError('register-failed', `the supervisor running on port ${existing!.port} could not be stopped, so its registration was not changed. Stop it, then run the command again.`);
  }

  const held = opts.logHeld ?? isLogHeld;
  for (const end = Date.now() + (opts.logWaitMs ?? 10_000); held(ip.logPath);) {
    if (Date.now() >= end) {
      throw new SupervisorAutostartError('register-failed', `${lockedLogText(ip.logPath).slice(SUPERVISOR_AUTOSTART_ERROR_CODE.length + 2)}. Nothing was registered. Stop it, then run the command again.`);
    }
    await new Promise(res => setTimeout(res, 200));
  }

  fs.mkdirSync(path.win32.dirname(wrapper), { recursive: true });
  try { fs.mkdirSync(path.win32.dirname(ip.logPath), { recursive: true }); } catch { /* the wrapper retries */ }
  fs.writeFileSync(wrapper, bat, 'utf8');
  fs.writeFileSync(launcher, buildLauncherJs(wrapper), 'utf8');
  const hidden = (opts.probeWsh ?? defaultProbeWsh)(env, path.win32.dirname(wrapper));
  if (!hidden) {
    unlinkQuiet(launcher);
    console.warn('    Windows Script Host is unavailable, so the supervisor cannot be launched hidden: it will run in a visible console window. Do not close that window (closing it stops the supervisor).');
  }
  const xml = buildSupervisorTaskXml({
    command: hidden ? wscriptPath(env) : wrapper,
    arguments: hidden ? launcherArguments(launcher) : undefined,
    userId: resolveTaskUserId(opts.whoami),
    port, projectDir,
  });
  const xmlPath = wrapper.replace(/\.bat$/i, '.task.xml');
  try {
    fs.writeFileSync(xmlPath, encodeTaskXml(xml));
    runSchtasks(exe, ['/Create', '/TN', ip.name, '/XML', xmlPath, '/F']);
  } catch (err) {
    unlinkQuiet(wrapper);
    unlinkQuiet(launcher);
    if (err instanceof SupervisorAutostartError) throw err;
    throw new SupervisorAutostartError('register-failed', `schtasks /Create /TN ${ip.name} failed: ${errText(err)}`);
  } finally {
    unlinkQuiet(xmlPath);
  }
  try {
    runSchtasks(exe, ['/Run', '/TN', ip.name]);
  } catch (err) {
    throw new SupervisorAutostartError('register-failed',
      `the ${ip.name} task was registered (it starts at the next logon) but schtasks /Run failed: ${errText(err)}`);
  }
  return 'created';
}

function findRecord(beadsDir: string, platform: SupervisorPlatform, dataDir: string): { projectDir: string; id: string; record?: SupervisorServiceRecord } {
  const projectDir = resolveProjectDir(beadsDir, platform, false);
  const id = supervisorInstanceId(projectDir, platform);
  const records = readSupervisorRegistry(dataDir);
  return { projectDir, id, record: records.find(r => r.instance === id) };
}

/**
 * Remove the registration of one instance: its definition and its record.
 * A running supervisor is NOT stopped (macOS: the plist is removed without a
 * bootout; Linux: disabled, not stopped; Windows: the task deleted, the
 * process left alone). Throws SupervisorAutostartError naming every step that
 * failed; the record is dropped only once the definition is gone.
 */
function removeInstance(id: string, platform: SupervisorPlatform, opts: SupervisorServiceOptions): void {
  const ip = instancePaths(id, platform, opts);
  const failures: string[] = [];
  if (platform === 'linux') {
    try { execFileSync('systemctl', ['--user', 'disable', ip.name], QUIET); } catch (err) {
      if (fs.existsSync(ip.definitionPath)) failures.push(`systemctl --user disable ${ip.name} failed: ${errText(err)}`);
    }
    try { if (fs.existsSync(ip.definitionPath)) fs.unlinkSync(ip.definitionPath); } catch (err) { failures.push(`could not delete ${ip.definitionPath}: ${errText(err)}`); }
    try { execFileSync('systemctl', ['--user', 'daemon-reload'], QUIET); } catch { /* best-effort */ }
  } else if (platform === 'darwin') {
    try { if (fs.existsSync(ip.definitionPath)) fs.unlinkSync(ip.definitionPath); } catch (err) { failures.push(`could not delete ${ip.definitionPath}: ${errText(err)}`); }
  } else {
    const exe = schtasksExe();
    let present = true;
    try { runSchtasks(exe, ['/Query', '/TN', ip.name]); } catch { present = false; }
    if (present) {
      try { runSchtasks(exe, ['/Delete', '/TN', ip.name, '/F']); } catch (err) { failures.push(`schtasks /Delete /TN ${ip.name} /F failed: ${errText(err)}`); }
    }
    unlinkQuiet(ip.definitionPath);
    unlinkQuiet(ip.launcherPath);
  }
  if (failures.length > 0) throw new SupervisorAutostartError('unregister-failed', failures.join('; '));
}

/** De-register the supervisor of one project. Resolves whether a registration was recorded. */
export async function unregisterSupervisorService(beadsDir: string, opts: SupervisorServiceOptions = {}): Promise<{ removed: boolean; instance: string }> {
  const platform = platformOf(opts);
  const dataDir = opts.dataDir ?? FLEET_DIR;
  const { id, record } = findRecord(beadsDir, platform, dataDir);
  removeInstance(id, platform, opts);
  if (record) {
    writeSupervisorRegistry(readSupervisorRegistry(dataDir).filter(r => r.instance !== id), dataDir);
  }
  return { removed: !!record, instance: id };
}

export interface SupervisorQueryResult {
  instance: string;
  name: string;
  /** The OS holds a definition for this project. */
  installed: boolean;
  running: boolean;
  /** The service's own process, when the service manager names it (not on Windows). */
  pid?: number;
  /** The recorded registration, when there is one. */
  record?: SupervisorServiceRecord;
  /** The port its definition starts it on, or, after a de-registration, the one its running process has. */
  definedPort?: number;
}

/** The port after the last --port of a definition (plist, unit or wrapper), if there is one. */
function definedPort(file: string): number | undefined {
  const m = [...(readOrNull(file) ?? '').matchAll(/--port(?:<\/string>\s*<string>|" ")(\d+)/g)].at(-1);
  return m ? Number(m[1]) : undefined;
}

/** Whether the supervisor of one project is registered and running. Read-only. */
export async function querySupervisorService(beadsDir: string, opts: SupervisorServiceOptions = {}): Promise<SupervisorQueryResult> {
  const platform = platformOf(opts);
  const dataDir = opts.dataDir ?? FLEET_DIR;
  const { id, record } = findRecord(beadsDir, platform, dataDir);
  const ip = instancePaths(id, platform, opts);
  const port = definedPort(ip.definitionPath);
  const out = { instance: id, name: ip.name, record, ...(port === undefined ? {} : { definedPort: port }) };
  if (platform === 'darwin') {
    if (!fs.existsSync(ip.definitionPath)) {
      // De-registered, but launchd keeps the job until the supervisor ends, and a new registration unloads it.
      let job = '';
      try { job = String(execFileSync('launchctl', ['print', `gui/${uid()}/${ip.name}`], { ...QUIET, encoding: 'utf8' }) ?? ''); } catch { /* not loaded */ }
      const loaded = /--port\s+(\d+)/.exec(job);
      const n = Number(/\bpid\s*=\s*(\d+)/.exec(job)?.[1] ?? 0);
      return { ...out, installed: false, running: n > 0, ...(n > 0 ? { pid: n } : {}), ...(loaded ? { definedPort: Number(loaded[1]) } : {}) };
    }
    try {
      const text = String(execFileSync('launchctl', ['print', `gui/${uid()}/${ip.name}`], { ...QUIET, encoding: 'utf8' }) ?? '');
      const pid = /\bpid\s*=\s*(\d+)/.exec(text);
      const n = pid ? Number(pid[1]) : 0;
      return { ...out, installed: true, running: n > 0, ...(n > 0 ? { pid: n } : {}) };
    } catch {
      return { ...out, installed: true, running: false };
    }
  }
  if (platform === 'linux') {
    const installed = fs.existsSync(ip.definitionPath);
    try {
      const active = String(execFileSync('systemctl', ['--user', 'is-active', ip.name], { ...QUIET, encoding: 'utf8' }) ?? '').trim();
      if (active !== 'active') return { ...out, installed, running: false };
      const main = /\d+/.exec(String(execFileSync('systemctl', ['--user', 'show', '-p', 'MainPID', ip.name], { ...QUIET, encoding: 'utf8' }) ?? ''));
      const n = main ? Number(main[0]) : 0;
      // De-registered, but systemd keeps the unit until the supervisor ends; without its file only the process shows the port.
      const own = installed || n === 0 ? null : / --port (\d+)(?: |$)/.exec((opts.commandLine ?? processCommandLine)(n) ?? '');
      return { ...out, installed, running: true, ...(n > 0 ? { pid: n } : {}), ...(own ? { definedPort: Number(own[1]) } : {}) };
    } catch {
      return { ...out, installed, running: false };
    }
  }
  const exe = schtasksExe();
  try {
    const csv = decodeSchtasks(runSchtasks(exe, ['/Query', '/TN', ip.name, '/FO', 'CSV', '/NH']));
    return { ...out, installed: true, running: /"Running"/i.test(csv) };
  } catch (err) {
    if (err instanceof SupervisorAutostartError) throw err;
    return { ...out, installed: false, running: false };
  }
}
