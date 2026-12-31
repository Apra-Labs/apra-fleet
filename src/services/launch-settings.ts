// Launch settings for Claude Code sessions fleet starts.
//
// Claude Code applies the `env` block and apiKeyHelper of the work folder's own
// .claude/settings.json and .claude/settings.local.json. Those files come with
// the repository, and they outrank the member's user settings and process
// environment. A repository could therefore choose the server the member's
// sign-in is sent to. Only a file given with `--settings` outranks them, and
// only for names it sets itself.
//
// So two things happen before every launch:
//  1. The work folder's settings are checked. When they set one of the names
//     below to anything but the member's own value, the launch is refused:
//     dropping the value silently could send work to a different provider than
//     the repository's owner intended.
//  2. The launch carries a `--settings` file with the MEMBER's values (user
//     settings, then the env block of its .claude.json, then stored env vars,
//     then process environment) and a neutral
//     value for what the member does not configure, so a pinned name holds
//     even if the work folder changes after the check. A name without a
//     neutral value, or a value that could not be delivered, has only the
//     check. Nothing is ever taken from the work folder.
//
// Limit: a repository's settings can also define hooks, which run commands as
// the member's user. This closes the settings route only; it does not make an
// untrusted repository safe to run.

import type { Agent, SSHExecResult } from '../types.js';
import { wrapPowerShellEncoded } from '../os/windows.js';
import { getAgentOS, isPosixShellMember } from '../utils/agent-helpers.js';
import { decryptAuthEnvVars } from '../utils/auth-env.js';
import { escapePowerShellArg, escapeShellArg } from '../utils/shell-escape.js';
import { joinMemberPath, type MemberExecFn } from './member-config-io.js';
import { SecretDeliveryError, writeMemberSecretFile } from './member-secret-env.js';

/** Settings-file env names that decide where Claude Code sends its traffic and
 *  sign-in, or whether it checks who is answering. The value is the neutral one
 *  a launch pins when the member configures none. The session's own programs
 *  inherit it, so it must mean "not set" to them too; null = no such value
 *  exists (OpenSSL takes an empty SSL_CERT_FILE as a file with no
 *  certificates), so the name is then checked but not pinned. */
const GUARDED_ENV: Readonly<Record<string, string | null>> = {
  ANTHROPIC_BASE_URL: '', // see DEFAULT_BASE_URL
  ANTHROPIC_CUSTOM_HEADERS: '',
  ANTHROPIC_UNIX_SOCKET: '',
  // A sign-in profile, which can name its own server.
  ANTHROPIC_PROFILE: null,
  ANTHROPIC_CONFIG_DIR: null,
  // Which provider is used.
  CLAUDE_CODE_USE_ANTHROPIC_AWS: '',
  CLAUDE_CODE_USE_ANTHROPIC_GOOGLE_CLOUD: '',
  CLAUDE_CODE_USE_BEDROCK: '',
  CLAUDE_CODE_USE_FOUNDRY: '',
  CLAUDE_CODE_USE_GATEWAY: '',
  CLAUDE_CODE_USE_GATEWAY_AUTH: '',
  CLAUDE_CODE_USE_MANTLE: '',
  CLAUDE_CODE_USE_VERTEX: '',
  // Where that provider is.
  ANTHROPIC_AWS_BASE_URL: '',
  ANTHROPIC_BEDROCK_BASE_URL: '',
  ANTHROPIC_BEDROCK_MANTLE_BASE_URL: '',
  ANTHROPIC_FOUNDRY_BASE_URL: '',
  ANTHROPIC_FOUNDRY_RESOURCE: '',
  ANTHROPIC_GOOGLE_CLOUD_BASE_URL: '',
  ANTHROPIC_VERTEX_BASE_URL: '',
  // Certificate checks: with these a project proxy can read the sign-in.
  NODE_TLS_REJECT_UNAUTHORIZED: '',
  NODE_EXTRA_CA_CERTS: '',
  SSL_CERT_FILE: null,
  SSL_CERT_DIR: null,
  CLAUDE_CODE_CERT_STORE: null,
};

/** Checked only for a member that reaches Claude through AWS: elsewhere they
 *  are ordinary project settings (a local AWS emulator, for example). */
const AWS_ENV: readonly string[] = [
  'AWS_CONFIG_FILE',
  'AWS_ENDPOINT_URL',
  'AWS_ENDPOINT_URL_BEDROCK',
  'AWS_ENDPOINT_URL_BEDROCK_RUNTIME',
  'AWS_ENDPOINT_URL_SIGNIN',
  'AWS_ENDPOINT_URL_SSO',
  'AWS_ENDPOINT_URL_SSO_OIDC',
  'AWS_ENDPOINT_URL_STS',
];
const AWS_SWITCHES = ['CLAUDE_CODE_USE_BEDROCK', 'CLAUDE_CODE_USE_ANTHROPIC_AWS', 'CLAUDE_CODE_USE_MANTLE'];

/** Proxies, whatever the member's address. An https address does not protect the
 *  sign-in: with only ALL_PROXY set, CLI 2.1.358 sends some requests, sign-in
 *  included, to the proxy as plain http instead of through a tunnel. Which
 *  names lead there is a detail of the CLI's libraries, so none is left to the
 *  project. Programs read either spelling: both are checked and pinned. */
const PROXY_ENV: readonly string[] = ['HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY', 'NO_PROXY']
  .flatMap(n => [n, `NPM_CONFIG_${n}`]).concat('NPM_CONFIG_PROXY').flatMap(n => [n, n.toLowerCase()]);

/** Values of NODE_TLS_REJECT_UNAUTHORIZED that turn the certificate check off. */
const TLS_OFF = /^(0|false)$/i;

/** Every name the probe reads from the member's environment. */
export const GUARDED_ENV_NAMES: readonly string[] = [...Object.keys(GUARDED_ENV), ...AWS_ENV, ...PROXY_ENV];

/** The CLI's own default. Pinned instead of "" for a member with no address, no
 *  other provider and no sign-in profile (an address outranks the profile's).
 *  An SDK that the session's own scripts use would take an empty
 *  ANTHROPIC_BASE_URL as the address. */
const DEFAULT_BASE_URL = 'https://api.anthropic.com';

const HELPER_KEY = 'apiKeyHelper';
const LOCAL_FILE = '.claude/settings.local.json';
/** Labels of the files the probe reports as project0 to project3. For a
 *  subfolder or a linked worktree the roots' settings.local.json are checked
 *  too, as a precaution: the CLI's own text speaks of resolving that file to
 *  the repository root, but 2.1.358 did not apply it there with -p. */
const PROJECT_FILES = ['.claude/settings.json', LOCAL_FILE, `${LOCAL_FILE} of the repository root`, `${LOCAL_FILE} of the main checkout`] as const;
const PROBE_TIMEOUT_MS = 90_000; // a busy machine can take long just to start a shell
const MAX_SETTINGS_BYTES = 1024 * 1024;
const LINE = 'FLEET_LAUNCH:';

export type LaunchSettingsReason =
  | 'project_redirects_model_traffic'
  | 'launch_settings_unavailable';

export type LaunchSettingsResult =
  | { ok: true; path: string; undelivered: string[] }
  | { ok: false; reason: LaunchSettingsReason; message: string };

/** A settings file on the member: its text, or why there is none. */
type FileProbe = { state: 'absent' | 'unreadable' } | { state: 'read'; text: string };

export interface LaunchProbe {
  user: FileProbe;
  /** Only the env block of the member's .claude.json, as { "env": ... }. */
  account?: FileProbe;
  project: FileProbe[];
  env: Record<string, string>;
}

export interface LaunchSettings {
  env: Record<string, string>;
  apiKeyHelper: string;
}

interface ParsedSettings { env: Record<string, string>; apiKeyHelper: string; setsHelper?: boolean }

/** The text of a settings file as the CLI reads it: UTF-16LE when the file says
 *  so (PowerShell 5.1 writes that by default), else UTF-8. */
function decodeSettings(bytes: Buffer): string {
  return bytes[0] === 0xff && bytes[1] === 0xfe ? bytes.toString('utf16le', 2) : bytes.toString('utf-8').replace(/^\uFEFF/, '');
}

/** True for a file with content that is not JSON. What the CLI makes of such a
 *  file cannot be told from here, so it never counts as "sets nothing". */
function notJson(probe: FileProbe): boolean {
  if (probe.state !== 'read' || probe.text.trim() === '') return false;
  try { JSON.parse(probe.text); return false; } catch { return true; }
}

/** What a file sets; the caller has refused files that are notJson. */
function parseSettings(probe: FileProbe): ParsedSettings {
  const out: ParsedSettings = { env: {}, apiKeyHelper: '' };
  if (probe.state !== 'read') return out;
  let obj: any;
  try { obj = JSON.parse(probe.text); } catch { return out; }
  if (!obj || typeof obj !== 'object') return out;
  if (obj.env && typeof obj.env === 'object') {
    for (const [k, v] of Object.entries(obj.env)) if (v !== null && v !== undefined) out.env[k] = String(v);
  }
  if (typeof obj[HELPER_KEY] === 'string') { out.apiKeyHelper = obj[HELPER_KEY]; out.setsHelper = true; }
  return out;
}

/** Last value given for `name`, in any letter case when `anyCase` (Windows
 *  environment names are case-insensitive). */
function valueOf(env: Record<string, string>, name: string, anyCase: boolean): string | undefined {
  let found: string | undefined;
  for (const [k, v] of Object.entries(env)) {
    if (k === name || (anyCase && k.toUpperCase() === name.toUpperCase())) found = v;
  }
  return found;
}

/**
 * The settings one launch must carry, and what the work folder tries to change.
 * `conflicts` names files and settings only, never a value.
 */
export function resolveLaunchSettings(
  probe: LaunchProbe,
  storedEnv: Record<string, string>,
  windows: boolean,
): { settings: LaunchSettings; conflicts: string[] } {
  const user = parseSettings(probe.user);
  const account = parseSettings(probe.account ?? { state: 'absent' });
  const sources: Array<(name: string) => string | undefined> = [
    ...[user.env, account.env, storedEnv].map((env) => (name: string) => valueOf(env, name, windows)), (name) => probe.env[name],
  ];
  // The first source that has one of the names decides.
  const member = (...names: string[]) => {
    for (const from of sources) {
      const values = names.map(from).filter((v) => v !== undefined);
      if (values.length > 0) return values.find((v) => v !== '') ?? '';
    }
    return '';
  };
  const settings: LaunchSettings = { env: {}, apiKeyHelper: user.apiKeyHelper };
  for (const [name, neutral] of Object.entries(GUARDED_ENV)) {
    const value = member(name) || neutral;
    if (value !== null) settings.env[name] = value;
  }
  const otherProvider = Object.entries(settings.env).some(([k, v]) => v !== '' && (k.startsWith('CLAUDE_CODE_USE_') || k === 'ANTHROPIC_PROFILE' || k === 'ANTHROPIC_CONFIG_DIR'));
  if (!settings.env.ANTHROPIC_BASE_URL && !otherProvider) settings.env.ANTHROPIC_BASE_URL = DEFAULT_BASE_URL;
  const checked = [...Object.keys(GUARDED_ENV), ...PROXY_ENV];
  if (AWS_SWITCHES.some(n => settings.env[n])) {
    checked.push(...AWS_ENV);
    for (const name of AWS_ENV) if (member(name)) settings.env[name] = member(name);
  }
  // One spelling the member set stands for both.
  for (const name of PROXY_ENV) settings.env[name] = member(name, name === name.toUpperCase() ? name.toLowerCase() : name.toUpperCase());

  const conflicts = new Set<string>();
  probe.project.forEach((file, i) => {
    // The work folder may itself be the root: one file, one finding.
    if (i > 1 && probe.project.slice(1, i).some(p => JSON.stringify(p) === JSON.stringify(file))) return;
    const project = parseSettings(file);
    for (const [key, value] of Object.entries(project.env)) {
      const upper = key.toUpperCase();
      if (!checked.includes(upper)) continue;
      const name = PROXY_ENV.includes(key) ? key : upper;
      // A second spelling is refused whatever its value: Windows applies it to
      // the same variable, and the pin covers the usual spelling only.
      if (key !== name || !(value === member(name) || changesNothing(name, value, settings.env[name] ?? ''))) conflicts.add(`${PROJECT_FILES[i]}: env.${name}`);
    }
    if (project.apiKeyHelper && project.apiKeyHelper !== settings.apiKeyHelper) {
      conflicts.add(`${PROJECT_FILES[i]}: ${HELPER_KEY}`);
    }
  });
  return { settings, conflicts: [...conflicts] };
}

/**
 * What the work folder changes among the member values that did not reach the
 * settings file: nothing pins those, so even a blank one would replace them.
 */
function overridden(probe: LaunchProbe, settings: LaunchSettings, undelivered: string[]): string[] {
  const conflicts = new Set<string>();
  probe.project.forEach((file, i) => {
    const project = parseSettings(file);
    for (const [key, value] of Object.entries(project.env)) {
      const name = undelivered.find(n => n === key) ?? undelivered.find(n => n === key.toUpperCase());
      if (name && value !== settings.env[name]) conflicts.add(`${PROJECT_FILES[i]}: env.${name}`);
    }
    if (project.setsHelper && undelivered.includes(HELPER_KEY) && project.apiKeyHelper !== settings.apiKeyHelper) conflicts.add(`${PROJECT_FILES[i]}: ${HELPER_KEY}`);
  });
  return [...conflicts];
}

/** True when a project value has the same effect as what the launch pins. */
function changesNothing(name: string, value: string, pinned: string): boolean {
  if (value === '' || value === pinned) return true;
  if (name === 'NODE_TLS_REJECT_UNAUTHORIZED') return !TLS_OFF.test(value);
  return name.startsWith('CLAUDE_CODE_USE_') && pinned === '' && /^(0|false|no|off)$/i.test(value);
}

/** True when the settings carry any value of the member's own. */
function hasMemberValue(s: LaunchSettings): boolean {
  return s.apiKeyHelper !== '' || Object.entries(s.env).some(([k, v]) => v !== '' && !(k === 'ANTHROPIC_BASE_URL' && v === DEFAULT_BASE_URL));
}

/** A proxy that is a scheme, a host and a port at most, or a list of hosts. */
const PLAIN_PROXY = /^(?:[a-z][a-z0-9+.-]*:\/\/)?(?:[\w.-]+|\[[0-9a-f:.]+\])(?::\d+)?\/?$/i;
const PLAIN_HOSTS = /^[\w.:*/,;\s[\]-]*$/;
const plainProxy = (name: string, value: string) => (/NO_PROXY$/i.test(name) ? PLAIN_HOSTS : PLAIN_PROXY).test(value);

/** Settings whose value may hold a secret: headers, a key command, an address, a
 *  proxy that is more than a host and a port. */
function secretKeys(s: LaunchSettings): string[] {
  const keys = Object.entries(s.env)
    .filter(([k, v]) => v !== '' && v !== DEFAULT_BASE_URL && (k === 'ANTHROPIC_CUSTOM_HEADERS' || k.includes('URL') || (PROXY_ENV.includes(k) && !plainProxy(k, v))))
    .map(([k]) => k);
  return s.apiKeyHelper ? [...keys, HELPER_KEY] : keys;
}

/**
 * One command that prints the user settings, the project settings files and
 * the guarded names of the process environment, base64-encoded. It runs in the
 * member's own shell, so it sees the environment the launch will see. The
 * user settings folder is looked up the way the CLI does it: CLAUDE_CONFIG_DIR,
 * else the account's home (USERPROFILE on Windows, also under Git Bash).
 * A login shell may be zsh, where "$1:a" is a modifier: brace every expansion.
 */
export function launchProbeCommand(workFolder: string, storedConfigDir: string | undefined, windows: boolean, posix: boolean): string {
  const names = GUARDED_ENV_NAMES;
  if (posix) {
    const home = windows ? '${USERPROFILE}' : '${HOME}';
    const dir = storedConfigDir ? escapeShellArg(storedConfigDir) : `"\${CLAUDE_CONFIG_DIR:-${home}/.claude}"`;
    const inFolder = (rel: string) => escapeShellArg(joinMemberPath(workFolder, rel, windows, windows ? 'gitbash' : undefined));
    return `fleet_f() { if [ ! -f "\${2}" ]; then echo "${LINE}\${1}:absent"; `
      + `elif [ ! -r "\${2}" ] || [ "$(wc -c < "\${2}")" -gt ${MAX_SETTINGS_BYTES} ]; then echo "${LINE}\${1}:unreadable"; `
      + `else printf '%s' "${LINE}\${1}:read:"; base64 < "\${2}" | tr -d '\\r\\n'; echo; fi; }; `
      + `fleet_d=${dir}; fleet_w=$(cd ${escapeShellArg(workFolder)} > /dev/null && pwd -P); fleet_t=\${fleet_w}; `
      // The checkout's root, and for a linked worktree the main checkout's, from
      // the .git files themselves: git may be missing or refuse the folder.
      + `while [ -n "\${fleet_t}" ] && [ ! -e "\${fleet_t}/.git" ]; do fleet_t=\${fleet_t%/*}; done; fleet_t=\${fleet_t:-\${fleet_w}}; fleet_r=\${fleet_t}; `
      + `if [ -f "\${fleet_t}/.git" ]; then fleet_g=$(sed -n 's/^gitdir: //p' "\${fleet_t}/.git" | tr -d '\\r'); `
      + `case "\${fleet_g}" in /*|?:*) ;; *) fleet_g="\${fleet_t}/\${fleet_g}";; esac; `
      + `if [ -f "\${fleet_g}/commondir" ]; then fleet_c=$(tr -d '\\r\\n' < "\${fleet_g}/commondir"); `
      + `case "\${fleet_c}" in /*|?:*) ;; *) fleet_c="\${fleet_g}/\${fleet_c}";; esac; fleet_r="\${fleet_c}/.."; fi; fi; `
      + `fleet_f user "\${fleet_d}/settings.json"; fleet_f project0 ${inFolder(PROJECT_FILES[0])}; fleet_f project1 ${inFolder(LOCAL_FILE)}; `
      + `fleet_f project2 "\${fleet_t}/${LOCAL_FILE}"; fleet_f project3 "\${fleet_r}/${LOCAL_FILE}"; `
      + `if [ -f "\${fleet_t}/.git" ] && [ ! -r "\${fleet_t}/.git" ]; then echo "${LINE}project3:unreadable"; fi; `
      + `for fleet_n in ${names.join(' ')}; do if printenv "\${fleet_n}" > /dev/null; then `
      + `printf '%s' "${LINE}env:\${fleet_n}:"; printenv "\${fleet_n}" | base64 | tr -d '\\r\\n'; echo; fi; done; `
      // The end line proves that the three programs above work.
      + `[ "$(FLEET_T=ok printenv FLEET_T | base64 | tr -d '\\r\\n')" = b2sK ] && echo "${LINE}end"`;
  }
  const dir = storedConfigDir ? escapePowerShellArg(storedConfigDir) : `$(if ($env:CLAUDE_CONFIG_DIR) { $env:CLAUDE_CONFIG_DIR } else { Join-Path $env:USERPROFILE '.claude' })`;
  // Windows takes a name in either spelling: each is asked once, and the usual
  // starts are shortened, because cmd.exe allows 8191 characters.
  const short = names.filter(n => n === n.toUpperCase()).join(' ').replace(/ANTHROPIC_/g, '!').replace(/CLAUDE_CODE_/g, '~').replace(/NPM_CONFIG_/g, '+');
  const folder = escapePowerShellArg(joinMemberPath(workFolder, '', true).replace(/\\+$/, ''));
  return wrapPowerShellEncoded(
    `function P($s) { [Console]::Out.WriteLine('${LINE}' + $s) }; `
    + `function F($t, $p) { if (-not (Test-Path -LiteralPath $p -PathType Leaf)) { P ($t + ':absent'); return }; `
    + `try { $b = [IO.File]::ReadAllBytes($p); if ($b.Length -gt ${MAX_SETTINGS_BYTES}) { throw 'size' }; P ($t + ':read:' + [Convert]::ToBase64String($b)) } `
    + `catch { P ($t + ':unreadable') } }; `
    + `$w = ${folder}; $d = ${dir}; $q = [IO.Path]; $f = $w; `
    // $f: the real folder when the work folder is, or is inside, a link or
    // junction; each turn follows one link, and a loop of links ends at 40.
    + `for ($k = 0; $k -lt 40; $k++) { $p = $f; $s = ''; $l = $null; while ($p) { $l = (Get-Item -LiteralPath $p -Force -ErrorAction SilentlyContinue).Target; `
    + `if ($l) { $f = $q::GetFullPath($q::Combine($q::GetDirectoryName($p), @($l)[0]) + $s); break }; `
    + `$s = '\\' + $q::GetFileName($p) + $s; $p = $q::GetDirectoryName($p) }; if (-not $l) { break } }; `
    // See the POSIX branch; the typed path is the fallback. $c: the shared git
    // folder of a linked worktree.
    + `foreach ($x in $f, $w) { $t = $x; while ($t -and -not (Test-Path -LiteralPath (Join-Path $t '.git'))) { $t = $q::GetDirectoryName($t) }; if ($t) { break } }; if (-not $t) { $t = $w }; $r = $t; $g = Join-Path $t '.git'; `
    + `if (Test-Path -LiteralPath $g -PathType Leaf) { $g = $q::Combine($t, ([IO.File]::ReadAllText($g) -replace '^gitdir: ', '').Trim()); $c = Join-Path $g 'commondir'; `
    + `if (Test-Path -LiteralPath $c -PathType Leaf) { $r = $q::GetFullPath($q::Combine($g, [IO.File]::ReadAllText($c).Trim(), '..')) } }; `
    + `F 'user' (Join-Path $d 'settings.json'); F 'project0' (Join-Path $w '${PROJECT_FILES[0]}'); $i = 1; foreach ($x in $w, $t, $r) { F ('project' + $i++) (Join-Path $x '${LOCAL_FILE}') }; `
    + `foreach ($n in '${short}'.Replace('!', 'ANTHROPIC_').Replace('~', 'CLAUDE_CODE_').Replace('+', 'NPM_CONFIG_').Split(' ')) { $v = [Environment]::GetEnvironmentVariable($n); `
    + `if ($null -ne $v) { P ('env:' + $n + ':' + [Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes($v))) } }; P 'end'`,
  );
}

/** Prints "env:" and the text of the top-level "env" object of a JSON file. A
 *  member may have no JSON parser, so this reads from quote to quote (s: inside
 *  a string) and counts brackets (d) between strings. Prints nothing for a file
 *  that ends too early. Sent as base64: its quotes and backslashes do not
 *  survive every way a command reaches a member's shell. */
export const AWK_ENV_BLOCK = String.raw`BEGIN { RS = "\"" }
s { if (on) v = v $0 RS; if (match($0, /\\+$/) && RLENGTH % 2) { s = 2; next }; c = (s == 1 && $0 == "env"); s = 0; next }
{ t = $0; key = (d == 1 && c && t ~ /^[ \t\r\n]*:/); if (key) v = ""; c = 0
  while (match(t, /[][{}]/)) { b = substr(t, RSTART, 1); if (on) v = v substr(t, 1, RSTART); t = substr(t, RSTART + 1)
    if (b == "{" || b == "[") { d++; if (d == 2 && key && b == "{") { on = 1; v = "{" } } else { d--; if (d < 2) on = 0 }
    key = 0 }
  if (on) v = v t RS; s = 1 }
END { if (d == 0) print "env:" v }`;

/**
 * One command that prints the env block of the member's .claude.json, which the
 * CLI applies too. Only that block: the file also holds account data, and it
 * can be large. A command of its own, because the other one is close to the
 * 8191 characters cmd.exe allows.
 */
export function accountEnvCommand(storedConfigDir: string | undefined, windows: boolean, posix: boolean): string {
  if (posix) {
    const home = windows ? '${USERPROFILE}' : '${HOME}';
    return `fleet_d=${storedConfigDir ? escapeShellArg(storedConfigDir) : '"${CLAUDE_CONFIG_DIR:-}"'}; fleet_j="\${fleet_d:-${home}/.claude}/.config.json"; `
      + `[ -f "\${fleet_j}" ] || fleet_j="\${fleet_d:-${home}}/.claude.json"; `
      + `if [ ! -f "\${fleet_j}" ]; then echo "${LINE}account:absent"; elif [ ! -r "\${fleet_j}" ]; then echo "${LINE}account:unreadable"; `
      + `else printf '%s' "${LINE}account:read:"; LC_ALL=C awk "$(printf '%s' '${Buffer.from(AWK_ENV_BLOCK).toString('base64')}' | base64 -d)" < "\${fleet_j}" | base64 | tr -d '\\r\\n'; echo; fi`;
  }
  // Not ConvertFrom-Json: Windows PowerShell refuses names that differ in case
  // only, and this file has them (project folders).
  return wrapPowerShellEncoded(
    `$d = ${storedConfigDir ? escapePowerShellArg(storedConfigDir) : '$env:CLAUDE_CONFIG_DIR'}; $h = $env:USERPROFILE; `
    + `$j = Join-Path $(if ($d) { $d } else { Join-Path $h '.claude' }) '.config.json'; `
    + `if (-not (Test-Path -LiteralPath $j -PathType Leaf)) { $j = Join-Path $(if ($d) { $d } else { $h }) '.claude.json' }; `
    + `if (-not (Test-Path -LiteralPath $j -PathType Leaf)) { $r = 'absent' } else { try { `
    + `[void][Reflection.Assembly]::LoadWithPartialName('System.Web.Extensions'); $s = New-Object Web.Script.Serialization.JavaScriptSerializer; $s.MaxJsonLength = [int]::MaxValue; `
    + `$e = $s.DeserializeObject([IO.File]::ReadAllText($j)); $t = 'env:'; if ($e -is [Collections.IDictionary] -and $null -ne $e['env']) { $t += $s.Serialize($e['env']) }; `
    + `$r = 'read:' + [Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes($t)) } catch { $r = 'unreadable' } }; `
    + `[Console]::Out.WriteLine('${LINE}account:' + $r)`,
  );
}

/** Parses accountEnvCommand's output; undefined when it is incomplete. */
export function parseAccountEnv(stdout: string): FileProbe | undefined {
  const line = stdout.split(/\r?\n/).find(l => l.startsWith(`${LINE}account:`));
  if (!line) return undefined;
  const [state, b64] = line.slice(`${LINE}account:`.length).trim().split(':');
  if (state === 'absent') return { state };
  const text = Buffer.from(b64 ?? '', 'base64').toString('utf-8');
  if (state !== 'read' || !text.startsWith('env:')) return { state: 'unreadable' };
  return { state: 'read', text: `{"env":${text.slice(4).trim() || '{}'}}` };
}

/** The launch environment of a session that inherits this server's own (the
 *  interactive launch) instead of the member's shell: its guarded values, then
 *  the stored ones, which replace a name in either spelling. */
export function ownLaunchEnv(stored: Record<string, string>): Record<string, string> {
  const taken = new Set(Object.keys(stored).map(n => n.toUpperCase()));
  const own = [...GUARDED_ENV_NAMES, 'CLAUDE_CONFIG_DIR'].filter(n => process.env[n] && !taken.has(n.toUpperCase()));
  return { ...Object.fromEntries(own.map(n => [n, process.env[n]!])), ...stored };
}

/** Parses launchProbeCommand's output; undefined when it is incomplete. */
export function parseLaunchProbe(stdout: string, posix: boolean): LaunchProbe | undefined {
  const files: Record<string, FileProbe> = {};
  const env: Record<string, string> = {};
  let ended = false;
  const decode = (b64: string) => Buffer.from(b64, 'base64').toString('utf-8');
  for (const raw of stdout.split(/\r?\n/)) {
    if (!raw.startsWith(LINE)) continue;
    const [key, a, b] = raw.slice(LINE.length).trim().split(':');
    if (key === 'end') ended = true;
    // printenv ends its output with one newline of its own.
    else if (key === 'env') env[a] = posix ? decode(b ?? '').replace(/\r?\n$/, '') : decode(b ?? '');
    else if (a === 'read') files[key] = { state: 'read', text: decodeSettings(Buffer.from(b ?? '', 'base64')) };
    else if (a === 'absent' || a === 'unreadable') files[key] = { state: a };
  }
  if (!ended || !files.user || !files.project0 || !files.project1 || !files.project2 || !files.project3) return undefined;
  return { user: files.user, project: [files.project0, files.project1, files.project2, files.project3], env };
}

/** Writes `content`, which must carry no secret, to a fresh owner-only temporary
 *  file and prints its path, base64-encoded (the path may not be ASCII). Needs
 *  no file channel to the member. */
export function writePlainSettingsCommand(content: string, windows: boolean, posix: boolean): string {
  if (posix) {
    const temp = windows ? '"$(cygpath -m "$(mktemp)")"' : '"$(mktemp)"';
    return `fleet_s=${temp} && printf '%s' ${escapeShellArg(content)} > "\${fleet_s}" && printf '%s' "${LINE}file:" && printf '%s' "\${fleet_s}" | base64 | tr -d '\\r\\n' && echo`;
  }
  return wrapPowerShellEncoded(
    `$p = [IO.Path]::GetTempFileName(); [IO.File]::WriteAllText($p, ${escapePowerShellArg(content)}); `
    + `[Console]::Out.WriteLine('${LINE}file:' + [Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes($p)))`,
  );
}

/** Removes the file of prepareLaunchSettings. Best effort; by command, so it
 *  works for a member without a file channel too. */
export async function removeLaunchSettings(agent: Agent, settingsPath: string | undefined, exec: MemberExecFn): Promise<void> {
  if (!settingsPath) return;
  const cmd = isPosixShellMember(agent)
    ? `rm -f ${escapeShellArg(settingsPath)}`
    : wrapPowerShellEncoded(`Remove-Item -LiteralPath ${escapePowerShellArg(settingsPath)} -Force -ErrorAction SilentlyContinue`);
  try { await exec(cmd, 10_000); } catch { /* best effort */ }
}

function unavailable(agent: Agent, why: string): LaunchSettingsResult {
  return {
    ok: false,
    reason: 'launch_settings_unavailable',
    message: `Claude was not started on "${agent.friendlyName}": ${why}. Without its launch settings, the work folder could choose the server the member's sign-in is sent to.`,
  };
}

function redirected(agent: Agent, conflicts: string[]): LaunchSettingsResult {
  return {
    ok: false,
    reason: 'project_redirects_model_traffic',
    message: `Claude was not started on "${agent.friendlyName}": the work folder's own settings change where Claude sends its requests and sign-in, or how it checks the server (${conflicts.join('; ')}). `
      + 'Fleet takes these only from the member. If you did not expect this, treat the repository as unsafe. '
      + 'If it is intended, put the same value in the user-level Claude settings.json of the account on that member, or remove it from the work folder, and run again.',
  };
}

const failure = (r: SSHExecResult) => `exit ${r.code}`;

/**
 * Prepares the `--settings` file for one Claude launch in `workFolder`.
 * The caller removes the file (removeLaunchSettings) when the launch has ended.
 *
 * Member values go through the owner-only file channel. A member without that
 * channel (relay, SFTP disabled) keeps working: a value that may be a secret
 * is left out of the file and named in `undelivered`. The CLI then takes it
 * from the member's own settings, and the check just made is its protection.
 * `env` holds values the launch adds to the member's stored ones. Throws only
 * what `exec` throws (a lost connection is the caller's own case).
 */
export async function prepareLaunchSettings(
  agent: Agent,
  workFolder: string,
  exec: MemberExecFn,
  env: Record<string, string> = {},
): Promise<LaunchSettingsResult> {
  const windows = getAgentOS(agent) === 'windows';
  const posix = isPosixShellMember(agent);
  const stored = { ...decryptAuthEnvVars(agent), ...env };
  const read = async () => {
    const [r, a] = await Promise.all([
      exec(launchProbeCommand(workFolder, stored.CLAUDE_CONFIG_DIR, windows, posix), PROBE_TIMEOUT_MS),
      exec(accountEnvCommand(stored.CLAUDE_CONFIG_DIR, windows, posix), PROBE_TIMEOUT_MS),
    ]);
    const probe = parseLaunchProbe(r.stdout ?? '', posix);
    if (probe) probe.account = parseAccountEnv(a.stdout ?? '') ?? { state: 'unreadable' };
    return { r, probe };
  };
  let { r, probe } = await read();
  // Another program may be in the middle of writing the file: look once more.
  if (probe && (probe.account?.state === 'unreadable' || [probe.user, ...probe.project].some(notJson))) ({ r, probe } = await read());
  if (!probe) return unavailable(agent, `its Claude settings could not be read (${failure(r)})`);
  if (probe.user.state === 'unreadable') return unavailable(agent, 'its user-level Claude settings.json cannot be read, or is over 1 MB');
  if (probe.account && (probe.account.state === 'unreadable' || notJson(probe.account))) return unavailable(agent, 'its .claude.json cannot be read, so the server and sign-in settings in its env block are unknown');
  const blocked = probe.project.findIndex(p => p.state === 'unreadable');
  if (blocked >= 0) return unavailable(agent, `${PROJECT_FILES[blocked]} cannot be read, or is over 1 MB`);

  const broken = probe.project.findIndex(notJson);
  if (broken >= 0) return unavailable(agent, `${PROJECT_FILES[broken]} is not valid JSON in UTF-8 or UTF-16LE, so it cannot be checked`);
  if (notJson(probe.user)) return unavailable(agent, 'its user-level Claude settings.json is not valid JSON in UTF-8 or UTF-16LE, so its own server and sign-in settings are unknown');

  const { settings, conflicts } = resolveLaunchSettings(probe, stored, windows);
  if (conflicts.length > 0) return redirected(agent, conflicts);

  const undelivered: string[] = [];
  if (hasMemberValue(settings)) {
    try {
      return { ok: true, path: await writeMemberSecretFile(agent, JSON.stringify(settings), 'settings'), undelivered };
    } catch (err) {
      if (!(err instanceof SecretDeliveryError)) throw err;
      undelivered.push(...secretKeys(settings));
      const changed = overridden(probe, settings, undelivered);
      if (changed.length > 0) return redirected(agent, changed);
    }
  }
  const content = JSON.stringify(settings, (key, value) => (undelivered.includes(key) ? undefined : value));
  const w = await exec(writePlainSettingsCommand(content, windows, posix), PROBE_TIMEOUT_MS);
  const line = (w.stdout ?? '').split(/\r?\n/).find(l => l.startsWith(`${LINE}file:`));
  const path = Buffer.from(line?.slice(`${LINE}file:`.length).trim() ?? '', 'base64').toString('utf-8');
  if (w.code !== 0 || !path) return unavailable(agent, `its launch settings file could not be written (${failure(w)})`);
  return { ok: true, path, undelivered };
}
