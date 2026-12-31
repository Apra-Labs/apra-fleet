/**
 * AGY project binding (docs/agy-provider.md section 1).
 *
 * A headless `agy -p` run only enforces a project's permissionGrants when the
 * run names that project with `--project <id>`; without it every run on the
 * machine shares default-cli-project. Each agy member therefore owns one agy
 * project, created once with `agy --new-project` and recorded on the Agent as
 * `agyProjectId`. compose_permissions writes grants into that project's file
 * and every dispatch passes `--project <agyProjectId>`.
 *
 * agy silently falls back to default-cli-project when `<id>.json` is missing
 * or unparseable (docs/agy-provider.md section 1), so the file is probed before
 * it is relied on and the project is re-provisioned when the probe fails.
 */
import os from 'node:os';
import type { Agent, SSHExecResult } from '../types.js';
import { getStrategy } from './strategy.js';
import { updateAgent } from './registry.js';
import { buildAgyNodeCommand, AGY_DISPATCH_ENV, AGY_MODEL_FOR_TIER } from '../providers/agy.js';
import { getModelOverride } from './user-config.js';
import { maskStoredEnv, stageAuthEnv, removeMemberSecretFile } from './member-secret-env.js';
import { logLine, logWarn } from '../utils/log-helpers.js';

export type AgyExecFn = (command: string, timeoutMs?: number) => Promise<SSHExecResult>;

/** Raised when an agy project cannot be created or verified. */
export class AgyProjectError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'AgyProjectError';
  }
}

/** agy project ids are UUIDs; anything else is refused before it is embedded
 *  in a member-side script or a command line. */
const PROJECT_ID_RE = /^[A-Za-z0-9][A-Za-z0-9-]{0,127}$/;

export function isValidAgyProjectId(id: unknown): id is string {
  return typeof id === 'string' && PROJECT_ID_RE.test(id);
}

const PROBE_MARKER = 'FLEET_AGY_PROJECT:';
const NEW_PROJECT_MARKER = 'FLEET_AGY_NEW_PROJECT:';
const DELETE_MARKER = 'FLEET_AGY_PROJECT_DELETE:';

/** The prompt of the one model turn `agy --new-project` needs. It asks for no
 *  tool use: the id is read from the new project file and agy's own log, never
 *  from the model (the model does not know it -- see docs/agy-provider.md section 1). */
export const AGY_NEW_PROJECT_PROMPT = 'Reply with only the word OK. Do not use any tools.';

const PROBE_TIMEOUT_MS = 30_000;
const NEW_PROJECT_SPAWN_TIMEOUT_MS = 180_000;
const NEW_PROJECT_EXEC_TIMEOUT_MS = 240_000;

/** JS expression for the member's home directory inside a member-side node
 *  script. A local member's home is this process's home (resolved here, in
 *  JS); a remote member's is the node process's own os.homedir() on the
 *  member -- never a shell variable, and never a probed MSYS path that node
 *  on Windows would misread. */
function homeExpr(home: string | null | undefined): string {
  return home ? JSON.stringify(home) : "require('os').homedir()";
}

export function buildAgyProjectProbeScript(projectId: string, home?: string | null): string {
  if (!isValidAgyProjectId(projectId)) throw new AgyProjectError(`invalid agy project id "${String(projectId)}"`);
  return `const fs = require('fs');
const path = require('path');
const home = ${homeExpr(home)};
const id = ${JSON.stringify(projectId)};
const f = path.join(home, '.gemini', 'config', 'projects', id + '.json');
let state = 'ok';
if (!fs.existsSync(f)) {
  state = 'missing';
} else {
  try {
    const j = JSON.parse(fs.readFileSync(f, 'utf8'));
    if (!j || typeof j !== 'object' || Array.isArray(j)) state = 'corrupt';
    else if (j.id !== id) state = 'id_mismatch';
  } catch (e) {
    state = 'corrupt';
  }
}
console.log(${JSON.stringify(PROBE_MARKER)} + JSON.stringify({ state }));`;
}

export interface NewProjectScriptOptions {
  workFolder: string;
  model: string;
  home?: string | null;
  /** Extra NON-SECRET environment for the agy process. The script text is part of
   *  the member command line -- credentials go through stageAuthEnv instead. */
  env?: Record<string, string>;
  /** Test seam: run this executable (plus leading args) instead of `agy`.
   *  AGY_NODE_SELF means the node binary running the member-side script. */
  agyCommand?: { file: string; args: string[] };
}

/** agyCommand.file sentinel: spawn the member-side node itself
 *  (process.execPath evaluated ON THE MEMBER). Keeps host paths out of the
 *  member command line -- a host absolute path is meaningless on a remote
 *  member and is environment-derived text in a shell command. */
export const AGY_NODE_SELF = '<node-self>';

/**
 * Member-side resolver embedded in the new-project script (it runs on the
 * member, whose PATH and OS the hub cannot see). On win32 a bare name passed
 * to spawnSync is searched in the spawn cwd -- the member work folder -- before
 * PATH, so a planted agy.exe there would run. resolveCmd(name) instead walks
 * only the fully qualified entries (drive + root, or UNC) of the script's
 * augmented PATH for name.exe / name.com in PATHEXT order (a shell-less spawn
 * cannot run a .cmd anyway, so nothing is lost) and throws naming every entry
 * searched when none matches. An absolute name, and every non-win32 member,
 * pass through unchanged. Uses the script's env, pathKey, fs and path.
 */
export const MEMBER_RESOLVE_CMD_JS = String.raw`function resolveCmd(name) {
  if (process.platform !== 'win32' || path.win32.parse(name).root.length > 2) return name;
  const exts = String(env.PATHEXT || '.COM;.EXE').split(';').map(function (e) { return e.trim().toLowerCase(); }).filter(function (e) { return e === '.exe' || e === '.com'; });
  if (!exts.length) exts.push('.exe');
  const searched = [];
  const dirs = String(env[pathKey] || '').split(';');
  for (let i = 0; i < dirs.length; i++) {
    const d = dirs[i].trim().replace(/^"(.*)"$/, '$1').trim();
    if (!d || path.win32.parse(d).root.length <= 2) continue;
    searched.push(d);
    for (let j = 0; j < exts.length; j++) {
      const c = path.win32.join(d, name + exts[j]);
      try { if (fs.statSync(c).isFile()) return c; } catch (e) {}
    }
  }
  throw new Error('E-WINDOWS-COMMAND-NOT-FOUND: ' + name + ' was not found. Searched ' + searched.length + ' absolute PATH entries (' + searched.join(', ') + ') for ' + name + '.exe and ' + name + '.com; the work folder and relative PATH entries are never searched');
}`;

/**
 * Member-side node script: list ~/.gemini/config/projects, run
 * `agy --new-project` (spawned directly, no shell) in the work folder with a
 * --log-file, list again, and report the new file names plus the ids agy
 * logged as `created project "<name>" (id=<id>)`. The log file is deleted and
 * its content is never echoed (it carries the account e-mail).
 */
export function buildAgyNewProjectScript(opts: NewProjectScriptOptions): string {
  const file = opts.agyCommand?.file ?? 'agy';
  const leadArgs = opts.agyCommand?.args ?? [];
  const args = [
    ...leadArgs,
    '--add-dir', opts.workFolder,
    '--model', '__MODEL__',
    '--output-format', 'json',
    '--log-file', '__LOG_FILE__',
    '--new-project',
    '-p', AGY_NEW_PROJECT_PROMPT,
  ];
  const spawnFile = file === AGY_NODE_SELF ? 'process.execPath' : `resolveCmd(${JSON.stringify(file)})`;
  // When agy refuses the model ("invalid model selection") it has already
  // created and logged a project file. The script then removes that file,
  // reads `agy models` (best model first), and retries ONCE on the first
  // model listed, so the hub sees a single new project either way.
  return `const fs = require('fs');
const path = require('path');
const os = require('os');
const cp = require('child_process');
const home = ${homeExpr(opts.home)};
const dir = path.join(home, '.gemini', 'config', 'projects');
function list() {
  try { return fs.readdirSync(dir).filter(function (f) { return f.endsWith('.json'); }); } catch (e) { return []; }
}
const before = new Set(list());
const logFile = path.join(os.tmpdir(), 'fleet-agy-new-project-' + process.pid + '-' + Date.now() + '.log');
const env = Object.assign({}, process.env, ${JSON.stringify({ [AGY_DISPATCH_ENV]: '1', ...opts.env })});
['ANTIGRAVITY_SOURCE_METADATA', 'CLAUDE_SOURCE_METADATA', 'COPILOT_SOURCE_METADATA', 'CODEX_SOURCE_METADATA'].forEach(function (k) { delete env[k]; });
const pathKey = Object.keys(env).find(function (k) { return k.toUpperCase() === 'PATH'; }) || 'PATH';
const extra = [path.join(home, '.local', 'bin')];
if (process.platform === 'win32' && env.LOCALAPPDATA) extra.push(path.join(env.LOCALAPPDATA, 'agy', 'bin'));
env[pathKey] = extra.join(path.delimiter) + path.delimiter + (env[pathKey] || '');
if (process.platform === 'win32') env.NoDefaultCurrentDirectoryInExePath = '1';
${MEMBER_RESOLVE_CMD_JS}
function spawnAgy(argv) {
  try {
    return cp.spawnSync(${spawnFile}, argv, { cwd: ${JSON.stringify(opts.workFolder)}, env: env, encoding: 'utf8', timeout: ${NEW_PROJECT_SPAWN_TIMEOUT_MS}, windowsHide: true });
  } catch (e) {
    return { status: null, error: e, stdout: '', stderr: '' };
  }
}
function runNewProject(model) {
  return spawnAgy(${JSON.stringify(args)}.map(function (a) { return a === '__LOG_FILE__' ? logFile : (a === '__MODEL__' ? model : a); }));
}
function isInvalidModel(res) {
  return res.status !== 0 && /invalid model selection \\(--model /.test(String(res.stderr || '') + String(res.stdout || ''));
}
const requestedModel = ${JSON.stringify(opts.model)};
let fallbackModel;
let availableModels;
function removeRefusedProject() {
  list().filter(function (f) { return !before.has(f); }).forEach(function (f) { try { fs.unlinkSync(path.join(dir, f)); } catch (e) {} });
  try { fs.unlinkSync(logFile); } catch (e) {}
}
let r = runNewProject(requestedModel);
if (isInvalidModel(r)) {
  removeRefusedProject();
  const listed = spawnAgy(${JSON.stringify([...leadArgs, 'models'])});
  availableModels = [];
  String(listed.stdout || '').split(/\\r?\\n/).forEach(function (l) {
    const m = l.trim().match(/^([a-z0-9]+(?:[._-][a-z0-9]+)+)(\\s+\\S.*)?$/);
    if (m) availableModels.push(m[1]);
  });
  if (availableModels.length && availableModels[0] !== requestedModel) {
    fallbackModel = availableModels[0];
    r = runNewProject(fallbackModel);
    if (isInvalidModel(r)) removeRefusedProject();
  }
}
const created = list().filter(function (f) { return !before.has(f); }).map(function (f) { return f.slice(0, -5); });
const logIds = [];
try {
  const log = fs.readFileSync(logFile, 'utf8');
  const re = /created project "[^"]*" \\(id=([A-Za-z0-9-]+)\\)/g;
  let m;
  while ((m = re.exec(log)) !== null) { if (logIds.indexOf(m[1]) < 0) logIds.push(m[1]); }
} catch (e) {}
try { fs.unlinkSync(logFile); } catch (e) {}
console.log(${JSON.stringify(NEW_PROJECT_MARKER)} + JSON.stringify({
  created: created,
  logIds: logIds,
  status: r.status,
  spawnError: r.error ? String(r.error.message || r.error) : undefined,
  stderrTail: String(r.stderr || '').slice(-400),
  requestedModel: requestedModel,
  fallbackModel: fallbackModel,
  availableModels: availableModels,
  invalidModel: isInvalidModel(r),
}));`;
}

function extractMarkedJson(stdout: string, marker: string): any | undefined {
  // indexOf, not startsWith: Windows PowerShell can prefix the line with its
  // own CLIXML progress record ("...</Objs>FLEET_AGY_...").
  const line = stdout.split(/\r?\n/).reverse().find(l => l.includes(marker));
  if (!line) return undefined;
  try {
    return JSON.parse(line.slice(line.indexOf(marker) + marker.length).trim());
  } catch {
    return undefined;
  }
}

/**
 * Member-side script for remove_member's best-effort cleanup: deletes the
 * member's own `<projectId>.json` plus, if present, the legacy
 * `fleet-<memberId>.json` from an earlier design (older fleet versions), from ~/.gemini/config/projects only. A missing
 * target is not an error (fs.rm's force:true); any other failure (e.g.
 * permission denied) is reported back per target so the caller can decide
 * whether it is warning-worthy.
 */
export function buildAgyProjectDeleteScript(projectId: string, memberId: string, home?: string | null): string {
  if (!isValidAgyProjectId(projectId)) throw new AgyProjectError(`invalid agy project id "${String(projectId)}"`);
  return `const fs = require('fs');
const path = require('path');
const home = ${homeExpr(home)};
const dir = path.join(home, '.gemini', 'config', 'projects');
const targets = [${JSON.stringify(projectId + '.json')}, ${JSON.stringify('fleet-' + memberId + '.json')}];
const deleted = [];
const errors = [];
for (const name of targets) {
  const f = path.join(dir, name);
  try {
    fs.unlinkSync(f);
    deleted.push(name);
  } catch (e) {
    if (!e || e.code !== 'ENOENT') errors.push(name + ': ' + (e && e.message ? e.message : String(e)));
  }
}
console.log(${JSON.stringify(DELETE_MARKER)} + JSON.stringify({ deleted, errors }));`;
}

export interface AgyProjectDeleteResult {
  deleted: string[];
  errors: string[];
}

export function parseAgyProjectDeleteResult(result: SSHExecResult): AgyProjectDeleteResult {
  const parsed = extractMarkedJson(result.stdout ?? '', DELETE_MARKER);
  if (!parsed) {
    const detail = (result.stderr || result.stdout || '').trim().slice(0, 300);
    throw new AgyProjectError(`agy project delete produced no result (exit ${result.code})${detail ? `: ${detail}` : ''}`);
  }
  return {
    deleted: Array.isArray(parsed.deleted) ? parsed.deleted.filter((c: unknown): c is string => typeof c === 'string') : [],
    errors: Array.isArray(parsed.errors) ? parsed.errors.filter((c: unknown): c is string => typeof c === 'string') : [],
  };
}

export type AgyProjectState = 'ok' | 'missing' | 'corrupt' | 'id_mismatch';

export function parseAgyProjectProbe(result: SSHExecResult): AgyProjectState {
  const parsed = extractMarkedJson(result.stdout ?? '', PROBE_MARKER);
  const state = parsed?.state;
  if (state === 'ok' || state === 'missing' || state === 'corrupt' || state === 'id_mismatch') return state;
  const detail = (result.stderr || result.stdout || '').trim().slice(0, 300);
  throw new AgyProjectError(`agy project probe produced no result (exit ${result.code})${detail ? `: ${detail}` : ''}`);
}

/**
 * Validates the output of the new-project script: exactly one new
 * `<uuid>.json` must have appeared, and agy's own log must name the same id.
 * Anything else throws with the evidence.
 */
export function parseAgyNewProjectResult(result: SSHExecResult): string {
  return parseAgyNewProjectOutcome(result).projectId;
}

export interface AgyNewProjectOutcome {
  projectId: string;
  /** Set when agy refused the requested model and the project was created
   *  with the first model `agy models` lists instead. */
  modelFallback?: { requestedModel: string; fallbackModel: string };
}

/** parseAgyNewProjectResult, plus which model the project was created with
 *  when agy refused the requested one. A refusal that no fallback cured throws,
 *  naming the models agy accepts. */
export function parseAgyNewProjectOutcome(result: SSHExecResult): AgyNewProjectOutcome {
  const parsed = extractMarkedJson(result.stdout ?? '', NEW_PROJECT_MARKER);
  if (!parsed) {
    const detail = (result.stderr || result.stdout || '').trim().slice(0, 300);
    throw new AgyProjectError(`agy --new-project could not be run on the member (exit ${result.code})${detail ? `: ${detail}` : ''}`);
  }
  const requestedModel = typeof parsed.requestedModel === 'string' ? parsed.requestedModel : '';
  const fallbackModel = typeof parsed.fallbackModel === 'string' ? parsed.fallbackModel : undefined;
  if (parsed.invalidModel === true) {
    const available: string[] = Array.isArray(parsed.availableModels) ? parsed.availableModels.filter((m: unknown) => typeof m === 'string') : [];
    throw new AgyProjectError(
      `agy does not accept model "${requestedModel}"${fallbackModel ? `, nor the fallback "${fallbackModel}"` : ''}` +
      `${available.length ? `; models agy lists: ${available.join(', ')}` : '; "agy models" listed no model to fall back to'}. ` +
      'Set model_tiers to models agy lists.',
    );
  }
  const created: string[] = Array.isArray(parsed.created) ? parsed.created.filter((c: unknown) => typeof c === 'string') : [];
  const logIds: string[] = Array.isArray(parsed.logIds) ? parsed.logIds.filter((c: unknown) => typeof c === 'string') : [];
  const agyFailure = parsed.spawnError
    ? ` agy could not be started: ${parsed.spawnError}.`
    : (parsed.status !== 0 ? ` agy exited ${parsed.status}${parsed.stderrTail ? `: ${String(parsed.stderrTail).trim()}` : ''}.` : '');
  if (created.length !== 1) {
    throw new AgyProjectError(
      `agy --new-project must create exactly one project file in ~/.gemini/config/projects, found ${created.length}` +
      `${created.length ? ` (${created.join(', ')})` : ''}.${agyFailure}`,
    );
  }
  const id = created[0];
  if (!isValidAgyProjectId(id)) {
    throw new AgyProjectError(`agy --new-project created an unexpected project file "${id}.json".${agyFailure}`);
  }
  if (logIds.length !== 1 || logIds[0] !== id) {
    throw new AgyProjectError(
      `agy --new-project created "${id}.json" but agy's log names ${logIds.length ? logIds.join(', ') : 'no created project'}; ` +
      `refusing to bind an unconfirmed project id.${agyFailure}`,
    );
  }
  if (parsed.spawnError || parsed.status !== 0) {
    throw new AgyProjectError(`agy --new-project created "${id}.json" but did not complete.${agyFailure}`);
  }
  return fallbackModel
    ? { projectId: id, modelFallback: { requestedModel, fallbackModel } }
    : { projectId: id };
}

/** The model `agy --new-project` runs its one turn on: the member's cheap
 *  tier, resolved the way execute_prompt resolves it (model_tiers, then
 *  model_cheap, then the config override, then the provider default). The
 *  agent passed in is the RESULTING member, so model_tiers given in the same
 *  register_member/update_member call apply. */
export function agyProjectModel(agent: Agent): string {
  const tiers = agent.modelTiers;
  if (tiers) {
    const fromTiers = tiers.cheap ?? tiers.standard ?? tiers.premium;
    if (fromTiers) return fromTiers;
  }
  return agent.modelCheap || getModelOverride('agy', 'cheap') || AGY_MODEL_FOR_TIER.cheap;
}


function defaultExec(agent: Agent): AgyExecFn {
  const strategy = getStrategy(agent);
  return (command, timeoutMs) => strategy.execCommand(command, timeoutMs);
}

function homeFor(agent: Agent): string | null {
  return agent.agentType === 'local' ? os.homedir() : null;
}

function memberOs(agent: Agent): 'linux' | 'macos' | 'windows' {
  return agent.os ?? 'linux';
}

export async function probeAgyProject(agent: Agent, projectId: string, exec: AgyExecFn = defaultExec(agent)): Promise<AgyProjectState> {
  const cmd = buildAgyNodeCommand(buildAgyProjectProbeScript(projectId, homeFor(agent)), memberOs(agent), 'FLEET_AGY_PROBE_EOF');
  return parseAgyProjectProbe(await exec(cmd, PROBE_TIMEOUT_MS));
}

/**
 * remove_member's best-effort cleanup: deletes the member's own agy project
 * file (and a legacy fleet-<id>.json, if present) from its machine. Callers
 * must skip this entirely when another registered member shares the same
 * agyProjectId, and must treat any thrown AgyProjectError as a warning, not a
 * reason to abort the removal.
 */
export async function removeAgyProject(agent: Agent, exec: AgyExecFn = defaultExec(agent)): Promise<AgyProjectDeleteResult> {
  if (!agent.agyProjectId) throw new AgyProjectError(`member "${agent.friendlyName}" has no agy project id`);
  const cmd = buildAgyNodeCommand(buildAgyProjectDeleteScript(agent.agyProjectId, agent.id, homeFor(agent)), memberOs(agent), 'FLEET_AGY_PROJECT_DELETE_EOF');
  return parseAgyProjectDeleteResult(await exec(cmd, PROBE_TIMEOUT_MS));
}

// One `agy --new-project` at a time per machine: the new id is identified by
// diffing the projects directory, which two concurrent creations would break.
const provisionLocks = new Map<string, Promise<unknown>>();

function machineKey(agent: Agent): string {
  if (agent.agentType === 'local') return 'local';
  if (agent.agentType === 'relay') return `relay:${agent.relayMemberId ?? agent.id}`;
  return `remote:${agent.host ?? agent.id}`;
}

async function withMachineLock<T>(agent: Agent, fn: () => Promise<T>): Promise<T> {
  const key = machineKey(agent);
  const prev = provisionLocks.get(key) ?? Promise.resolve();
  const run = prev.catch(() => undefined).then(fn);
  provisionLocks.set(key, run);
  try {
    return await run;
  } finally {
    if (provisionLocks.get(key) === run) provisionLocks.delete(key);
  }
}

let agyCommandOverride: { file: string; args: string[] } | undefined;

/** Test seam: run a stand-in executable instead of the real `agy` on the
 *  member (undefined restores the default). */
export function setAgyCommandForTests(cmd: { file: string; args: string[] } | undefined): void {
  agyCommandOverride = cmd;
}

/** Creates a new agy project for the member and returns its id. Does not
 *  persist it -- see ensureAgyProject. */
export async function provisionAgyProject(
  agent: Agent,
  exec: AgyExecFn = defaultExec(agent),
  agyCommand: { file: string; args: string[] } | undefined = agyCommandOverride,
): Promise<string> {
  return (await provisionAgyProjectOutcome(agent, exec, agyCommand)).projectId;
}

async function provisionAgyProjectOutcome(
  agent: Agent,
  exec: AgyExecFn,
  agyCommand: { file: string; args: string[] } | undefined,
): Promise<AgyNewProjectOutcome> {
  if (!agent.workFolder) throw new AgyProjectError('member has no work folder');
  // Under the test suite (NODE_ENV=test, set by tests/setup.ts) never spawn
  // the real agy: it would create projects in the developer's real
  // ~/.gemini and run a model turn. Without a test override the stand-in
  // exits 97 and provisioning fails ("agy exited 97").
  if (!agyCommand && process.env.NODE_ENV === 'test') {
    agyCommand = { file: AGY_NODE_SELF, args: ['-e', 'process.exit(97)', '--'] };
  }
  const model = agyProjectModel(agent);
  // Stored auth env vars reach agy through the staged env file the command
  // loads (inherited by node, then by the agy spawn) -- never embedded in the
  // script text, which is part of the member command line for the whole run.
  const script = buildAgyNewProjectScript({
    workFolder: agent.workFolder,
    model,
    home: homeFor(agent),
    agyCommand,
  });
  const cmd = buildAgyNodeCommand(script, memberOs(agent), 'FLEET_AGY_NEW_PROJECT_EOF');
  return withMachineLock(agent, async () => {
    const staged = await stageAuthEnv(agent);
    try {
      const outcome = parseAgyNewProjectOutcome(await maskStoredEnv(agent, () => exec(staged.prefix + cmd, NEW_PROJECT_EXEC_TIMEOUT_MS)));
      if (outcome.modelFallback) {
        logWarn('agy_project', agyProjectFallbackWarning(agent, outcome.modelFallback), agent);
      }
      return outcome;
    } catch (err) {
      if (staged.path) await removeMemberSecretFile(agent, staged.path);
      throw err;
    }
  });
}

/** The warning for a project created on a fallback model. */
export function agyProjectFallbackWarning(agent: Agent, f: { requestedModel: string; fallbackModel: string }): string {
  return `agy does not accept model "${f.requestedModel}" on "${agent.friendlyName}"; its agy project was created with "${f.fallbackModel}" (the first model "agy models" lists) instead. `
    + `Update ${agent.modelTiers ? 'the member\'s model_tiers' : 'the member\'s model_tiers (it has none, so the tier defaults chose this model)'} with update_member, or dispatches on that tier fall back the same way.`;
}

export interface EnsureAgyProjectResult {
  projectId: string;
  /** Set when a project was created by this call, with the reason. */
  provisioned?: 'no_project_id' | 'missing' | 'corrupt' | 'id_mismatch' | 'invalid_project_id';
  /** Set when agy refused the member's model and the project was created
   *  with the first model `agy models` lists: the warning to surface. */
  modelWarning?: string;
}

export interface EnsureAgyProjectOptions {
  exec?: AgyExecFn;
  /** Write a newly created id to the registry (default true). register_member
   *  passes false because the member is not in the registry yet. */
  persist?: boolean;
  /** Test seam, forwarded to provisionAgyProject. */
  agyCommand?: { file: string; args: string[] };
}

/**
 * Returns a verified project id for an agy member, creating the project when
 * the member has none (upgrade path for members registered before project
 * binding) or when its project file is missing, unparseable or names a
 * different id. Sets `agent.agyProjectId` on the passed object and, unless
 * persist is false, in the registry. Throws AgyProjectError on failure --
 * callers must treat that as a hard error, never fall back to running agy
 * without --project.
 */
export async function ensureAgyProject(agent: Agent, options: EnsureAgyProjectOptions = {}): Promise<EnsureAgyProjectResult> {
  if ((agent.llmProvider ?? 'claude') !== 'agy') {
    throw new AgyProjectError(`member "${agent.friendlyName}" is not an agy member`);
  }
  const exec = options.exec ?? defaultExec(agent);
  let reason: EnsureAgyProjectResult['provisioned'];
  const current = agent.agyProjectId;
  if (current === undefined || current === '') {
    reason = 'no_project_id';
  } else if (!isValidAgyProjectId(current)) {
    reason = 'invalid_project_id';
  } else {
    const state = await probeAgyProject(agent, current, exec);
    if (state === 'ok') return { projectId: current };
    reason = state;
  }

  if (reason !== 'no_project_id') {
    logWarn('agy_project', `agy project "${current}" for "${agent.friendlyName}" is ${reason} -- creating a new project`, agent);
  }
  const outcome = await provisionAgyProjectOutcome(agent, exec, options.agyCommand ?? agyCommandOverride);
  const projectId = outcome.projectId;
  agent.agyProjectId = projectId;
  if (options.persist !== false) {
    updateAgent(agent.id, { agyProjectId: projectId });
  }
  logLine('agy_project', `created agy project ${projectId} for "${agent.friendlyName}" (${reason})`, agent);
  return {
    projectId,
    provisioned: reason,
    ...(outcome.modelFallback ? { modelWarning: agyProjectFallbackWarning(agent, outcome.modelFallback) } : {}),
  };
}
