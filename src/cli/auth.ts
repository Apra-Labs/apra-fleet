import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { execFileSync } from 'node:child_process';
import { escapePowerShellArg, escapeForDoubleQuotes } from '../utils/shell-escape.js';
import { windowsExecutable } from '../os/windows-executable.js';
import { FLEET_ENV_MARKER, envSourceLine } from '../os/os-commands.js';
import { writeOwnerOnlyFileAtomicStrict } from './config.js';

/** Provider -> auth env var name */
const PROVIDER_AUTH_ENV: Record<string, string> = {
  claude: 'ANTHROPIC_API_KEY',
  codex: 'OPENAI_API_KEY',
  copilot: 'COPILOT_GITHUB_TOKEN',
  agy: 'ANTIGRAVITY_API_KEY',
};

export async function runAuth(args: string[]): Promise<void> {
  if (args.includes('--oauth')) {
    return handleOAuth(args);
  }
  if (args.includes('--api-key')) {
    return handleApiKey(args);
  }

  console.error('Usage:');
  console.error('  apra-fleet auth --oauth [--llm <provider>] [<token> | secret.<name> | --secret <name>]');
  console.error('  apra-fleet auth --oauth --member <name> [<token> | secret.<name> | --secret <name>]');
  console.error('  apra-fleet auth --api-key [--llm <provider>] [<token> | secret.<name> | --secret <name>]');
  process.exit(1);
}

// ---------------------------------------------------------------------------
// Shared helpers
// ---------------------------------------------------------------------------

/** Parse args shared by --oauth and --api-key: --llm, --secret (--secure legacy alias), --member, positional token. */
async function parseTokenArgs(
  args: string[],
  modeFlag: string,
): Promise<{ provider: string; token: string; member: string | null } | never> {
  const llmIdx = args.indexOf('--llm');
  const llmArg = llmIdx !== -1 && llmIdx + 1 < args.length ? args[llmIdx + 1] : null;

  // --secure is the deprecated spelling of --secret (still accepted, no hard-fail).
  const secretIdx = args.indexOf('--secret');
  const secureIdx = args.indexOf('--secure');
  const usedLegacyFlag = secretIdx === -1 && secureIdx !== -1;
  const flagIdx = secretIdx !== -1 ? secretIdx : secureIdx;
  const secretName = flagIdx !== -1 && flagIdx + 1 < args.length ? args[flagIdx + 1] : null;

  const memberIdx = args.indexOf('--member');
  const memberArg = memberIdx !== -1 && memberIdx + 1 < args.length ? args[memberIdx + 1] : null;

  const skipNext = new Set<number>();
  for (const flag of ['--llm', '--secret', '--secure', '--member']) {
    const idx = args.indexOf(flag);
    if (idx !== -1) { skipNext.add(idx); skipNext.add(idx + 1); }
  }
  const positionals: string[] = [];
  for (let i = 0; i < args.length; i++) {
    if (skipNext.has(i)) continue;
    if (args[i] === modeFlag) continue;
    if (args[i].startsWith('-')) {
      console.error(`Error: Unknown option "${args[i]}".`);
      console.error(`Usage: apra-fleet auth ${modeFlag} [--llm <provider>] [<token> | secret.<name> | --secret <name>]`);
      process.exit(1);
    }
    positionals.push(args[i]);
  }

  if (usedLegacyFlag) {
    console.error('[deprecated] --secure is deprecated -- use --secret (still accepted for now)');
  }

  // Provider
  let provider = llmArg;
  if (!provider) {
    const { readInstallConfig } = await import('./config.js');
    const config = readInstallConfig();
    const installed = Object.keys(config.providers);
    provider = installed.length === 1 ? installed[0] : 'claude';
  }
  const validProviders = Object.keys(PROVIDER_AUTH_ENV);
  if (!validProviders.includes(provider)) {
    console.error(`Error: Unknown provider. Supported: ${validProviders.join(", ")}`);
    process.exit(1);
  }

  // Token
  const rawOrRef = positionals[0] ?? null;
  let usedLegacyPrefix = false;
  let prefixedRef: string | null = null;
  if (rawOrRef?.startsWith('secret.')) {
    prefixedRef = rawOrRef.slice('secret.'.length);
  } else if (rawOrRef?.startsWith('secure.')) {
    prefixedRef = rawOrRef.slice('secure.'.length);
    usedLegacyPrefix = true;
  }
  if (usedLegacyPrefix) {
    console.error('[deprecated] secure.<name> is deprecated -- use secret.<name> (still accepted for now)');
  }
  const storeRef = secretName ?? prefixedRef;

  let token: string;
  if (storeRef) {
    const { credentialResolve, isLiveSecret } = await import('../services/credential-store.js');
    if (isLiveSecret(storeRef)) {
      // Fixed text only: the name comes from the same argument slot a raw token can occupy.
      console.error('[FAIL] The named credential is a live secret: apra-fleet auth writes the token into a credential file or shell profile, where a short-lived token would expire. Use a static secret. Nothing was written.');
      process.exit(1);
      throw new Error(); // unreachable, satisfies TS
    }
    const entry = credentialResolve(storeRef, '*');
    if (!entry) {
      // Fixed text only: the name comes from the same argument slot a raw token can occupy.
      console.error('[FAIL] The named credential was not found in the persistent store.');
      console.error('  Run: apra-fleet secret --set NAME  (NAME is the name you passed)');
      process.exit(1);
      throw new Error(); // unreachable, satisfies TS
    }
    if ('denied' in entry) { console.error(`✗ ${entry.denied}`); process.exit(1); throw new Error(); }
    if ('expired' in entry) { console.error(`✗ ${entry.expired}`); process.exit(1); throw new Error(); }
    token = entry.plaintext;
  } else if (rawOrRef) {
    token = rawOrRef;
  } else {
    console.error('✗ No token provided.');
    console.error(`Usage: apra-fleet auth ${modeFlag} [--llm <provider>] [<token> | secret.<name> | --secret <name>]`);
    process.exit(1);
    throw new Error(); // unreachable
  }

  return { provider, token, member: memberArg };
}

// ---------------------------------------------------------------------------
// resolveAmbientClaudeCredential: pick the ambient Claude Code credential a
// runner's own real session already has, for seeding a sandboxed dispatcher's
// persistent secret store (integ-test-playbook.md "Test scenario" step 3a).
//
// apra-fleet-04g.4/04g.5: step 3a's own inline shell script previously
// checked $REAL_HOME/.claude/.credentials.json FIRST and only fell back to
// CLAUDE_CODE_OAUTH_TOKEN when the file yielded an empty result -- so a live,
// freshly-exported env token was silently ignored whenever the file existed
// with ANY accessToken, even an EXPIRED one (observed 2026-07-29: expired
// file token won over a valid env token, breaking Planner dispatch auth).
// Per the playbook's own documented precedence ("its CLAUDE_CODE_OAUTH_TOKEN
// env var if set, else the ... file"), the env var must win. This function is
// the single, unit-testable source of truth for that order (fix candidate
// (a) from apra-fleet-04g.4's report) -- previously this logic only existed
// as an untested inline bash/`node -e` snippet in the markdown playbook.
export function resolveAmbientClaudeCredential(
  env: NodeJS.ProcessEnv = process.env,
  realHome: string = env.REAL_HOME || os.homedir(),
): string {
  const envToken = env.CLAUDE_CODE_OAUTH_TOKEN;
  if (envToken) return envToken;

  const credPath = path.join(realHome, '.claude', '.credentials.json');
  if (!fs.existsSync(credPath)) return '';
  try {
    const parsed = JSON.parse(fs.readFileSync(credPath, 'utf-8'));
    const oauth = parsed?.claudeAiOauth;
    if (oauth && typeof oauth.accessToken === 'string' && oauth.accessToken) {
      // Session-shape fields only -- refreshToken/refreshTokenExpiresAt are
      // deliberately stripped so nothing seeded from this can rotate the
      // runner's real credentials (see integ-test-playbook.md step 3a note).
      const { refreshToken, refreshTokenExpiresAt, ...probeSafe } = oauth;
      return JSON.stringify(probeSafe);
    }
  } catch { /* malformed file -- treat as no ambient credential */ }
  return '';
}

// ---------------------------------------------------------------------------
// --oauth: write token to provider credential file
// ---------------------------------------------------------------------------

interface OAuthCredentialPatch {
  credentialPath: string;
  patch: Record<string, unknown>;
}

function getOAuthCredentialPatch(provider: string, token: string): OAuthCredentialPatch | null {
  switch (provider) {
    case 'claude':
      return {
        credentialPath: path.join(os.homedir(), '.claude', '.credentials.json'),
        patch: { claudeAiOauth: parseClaudeOAuthSecret(token) },
      };
    default:
      return null;
  }
}

// The secret may be either a bare access token or a full claudeAiOauth JSON
// object (accessToken, refreshToken, expiresAt, scopes, ...). A bare token
// yields a credentials file the Claude CLI rejects as "Not logged in"
// unless the synthesized session shape below is written -- so callers that
// have the full object (e.g. the integ smoke test seeding from the runner's
// real credentials file) must be able to pass it through intact.
//
// apra-fleet-eft.48.3 (regression follow-up to apra-fleet-eft.48 /
// stabilization Issue 43): when only a bare token is available (no full
// session object -- e.g. the playbook's CLAUDE_CODE_OAUTH_TOKEN fallback
// when no real ~/.claude/.credentials.json exists to seed from), synthesize
// the minimally-sufficient additional field(s) below so the written file is
// still CLI-acceptable, rather than silently writing an accessToken-only
// file that reproduces "Not logged in - Please run /login".
export function parseClaudeOAuthSecret(secret: string): Record<string, unknown> {
  const trimmed = secret.trim();
  if (trimmed.startsWith('{')) {
    try {
      const parsed = JSON.parse(trimmed);
      if (parsed && typeof parsed === 'object' && typeof parsed.accessToken === 'string') {
        return parsed as Record<string, unknown>;
      }
    } catch { /* fall through to bare-token handling */ }
  }
  return { accessToken: secret, ...bareTokenSyntheticSessionFields() };
}

// A bare token carries no real expiry/refresh/scope information, so this
// cannot fabricate those -- it synthesizes only the fields the installed
// Claude CLI needs to treat the file as a valid logged-in session. This is
// a local session-shape marker only: it does not affect whether the actual
// (real, caller-supplied) access token is accepted by the network -- that
// still depends entirely on the token's own real validity. Callers that
// have the real expiresAt/refreshToken/scopes/subscriptionType should pass
// the full JSON blob instead (see the branch above), which preserves the
// genuine values intact rather than synthesizing this fallback.
//
// apra-fleet-eft.48.6 (regression follow-up to apra-fleet-eft.48.3, whose
// expiresAt-only synthesis STILL reproduced "Not logged in"): empirically
// (clean-env `env -i HOME=$SANDBOX ... claude -p ...` repro against the
// installed claude CLI 2.1.212), the deciding field the CLI checks is
// `scopes` -- it only treats the credentials file as logged-in when
// `claudeAiOauth.scopes` contains `user:inference`. accessToken+expiresAt
// alone is rejected; adding the `user:inference` scope reaches past auth
// (to a model-not-found error), matching the passing env-var control in
// apra-fleet-eft.48's notes. expiresAt is retained so the synthesized
// session also carries a far-future, non-expired timestamp.
const BARE_TOKEN_SYNTHETIC_SESSION_TTL_MS = 365 * 24 * 60 * 60 * 1000; // 1 year

// The scope the installed Claude CLI requires to accept an OAuth
// credentials file as a valid logged-in session (see comment above).
const BARE_TOKEN_SYNTHETIC_SCOPES = ['user:inference', 'user:profile'];

function bareTokenSyntheticSessionFields(): Record<string, unknown> {
  return {
    expiresAt: Date.now() + BARE_TOKEN_SYNTHETIC_SESSION_TTL_MS,
    scopes: [...BARE_TOKEN_SYNTHETIC_SCOPES],
  };
}

// Keys that would reach Object.prototype through plain-object assignment.
// The source is a JSON.parse result (a user-pasted credential blob or the
// existing credentials file), where "__proto__" is an ordinary own key.
const UNSAFE_MERGE_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

export function deepMerge(
  target: Record<string, unknown>,
  source: Record<string, unknown>,
): Record<string, unknown> {
  for (const key of Object.keys(source)) {
    if (UNSAFE_MERGE_KEYS.has(key)) continue;
    const sv = source[key];
    if (sv && typeof sv === 'object' && !Array.isArray(sv)) {
      // Own plain-object values only: an inherited member (e.g. toString)
      // must never become the merge target.
      const own = Object.prototype.hasOwnProperty.call(target, key) ? target[key] : undefined;
      const tv = own && typeof own === 'object' && !Array.isArray(own)
        ? own as Record<string, unknown>
        : {};
      target[key] = deepMerge(tv, sv as Record<string, unknown>);
    } else {
      target[key] = sv;
    }
  }
  return target;
}

async function handleOAuth(args: string[]): Promise<void> {
  const { provider, token, member } = await parseTokenArgs(args, '--oauth');

  // apra-fleet-eft.48.8: --member provisions the token into the named
  // member's registry.json encryptedEnvVars.CLAUDE_CODE_OAUTH_TOKEN instead
  // of writing a credentials file. This is the PRIMARY, cross-platform
  // smoke-test path (register_member/update_member's own persisted field --
  // see src/services/member-secret-env.ts#stageAuthEnv and src/os/*.ts#getCleanEnv):
  // LocalStrategy's clean-env dispatch (env -i ... bash -l -c ...) exports
  // this env var directly into the child shell for every dispatch, which the
  // real Claude CLI accepts without needing a synthesized credentials-file
  // session shape at all. Never touches ~/.claude/.credentials.json.
  if (member) {
    return provisionEnvVarForMember(provider, token, member);
  }

  const credPatch = getOAuthCredentialPatch(provider, token);
  if (!credPatch) {
    console.error(`✗ Provider "${provider}" does not support OAuth token provisioning.`);
    console.error(`  API-key-only providers: use apra-fleet auth --api-key instead.`);
    process.exit(1);
    return;
  }

  try {
    fs.mkdirSync(path.dirname(credPatch.credentialPath), { recursive: true });

    let current: Record<string, unknown> = {};
    if (fs.existsSync(credPatch.credentialPath)) {
      try {
        current = JSON.parse(fs.readFileSync(credPatch.credentialPath, 'utf-8')) as Record<string, unknown>;
      } catch { /* overwrite corrupt file */ }
    }

    const merged = deepMerge(current, credPatch.patch);
    fs.writeFileSync(credPatch.credentialPath, JSON.stringify(merged, null, 2), { mode: 0o600 });

    console.log(`✓ OAuth token written for ${provider}`);
    console.log(`  File: ${credPatch.credentialPath}`);
  } catch (err: any) {
    console.error(`✗ Failed to write credentials: ${err.message}`);
    process.exit(1);
  }
}

// ---------------------------------------------------------------------------
// --oauth --member <name>: provision a member's encryptedEnvVars directly
// (apra-fleet-eft.48.8), instead of writing a provider credential file.
// ---------------------------------------------------------------------------

// apra-fleet-vak.1: unlike parseClaudeOAuthSecret (used for the
// credentials-FILE path), the env-var path must store ONLY the bare access
// token string -- it must never synthesize expiresAt/scopes fields, since
// those belong to the credentials-file session shape, not an env var value.
// If the resolved secret is a full claudeAiOauth JSON object (or the nested
// { claudeAiOauth: { accessToken } } wrapper matching the on-disk
// credentials-file shape), extract just its accessToken. Otherwise pass the
// secret through unchanged (a bare token, or a non-JSON/invalid-JSON string
// that merely starts with '{').
export function extractBearerTokenFromSecret(secret: string): string {
  const trimmed = secret.trim();
  if (trimmed.startsWith('{')) {
    try {
      const parsed = JSON.parse(trimmed);
      if (parsed && typeof parsed === 'object') {
        if (typeof parsed.accessToken === 'string') {
          return parsed.accessToken;
        }
        const nested = (parsed as Record<string, unknown>).claudeAiOauth;
        if (nested && typeof nested === 'object' && typeof (nested as Record<string, unknown>).accessToken === 'string') {
          return (nested as Record<string, unknown>).accessToken as string;
        }
      }
    } catch { /* fall through to verbatim pass-through */ }
  }
  return secret;
}

async function provisionEnvVarForMember(provider: string, token: string, memberName: string): Promise<void> {
  if (provider !== 'claude') {
    console.error(`✗ --member provisioning currently only supports provider "claude" (CLAUDE_CODE_OAUTH_TOKEN). Got "${provider}".`);
    process.exit(1);
    return;
  }

  const { resolveMember } = await import('../utils/resolve-member.js');
  const agentOrError = resolveMember(undefined, memberName);
  if (typeof agentOrError === 'string') {
    console.error(`✗ ${agentOrError}`);
    process.exit(1);
    return;
  }

  const envVarName = 'CLAUDE_CODE_OAUTH_TOKEN';
  try {
    const { encryptPassword } = await import('../utils/crypto.js');
    const { updateAgent } = await import('../services/registry.js');
    const bearerToken = extractBearerTokenFromSecret(token);
    // Drop a stored API key: it would outrank the OAuth token at dispatch.
    const { ANTHROPIC_API_KEY: _staleApiKey, ...otherVars } = agentOrError.encryptedEnvVars ?? {};
    const updated = updateAgent(agentOrError.id, {
      encryptedEnvVars: { ...otherVars, [envVarName]: encryptPassword(bearerToken) },
    });
    if (!updated) {
      console.error(`✗ Failed to update member "${memberName}" -- not found in registry.`);
      process.exit(1);
      return;
    }
    console.log(`✓ ${envVarName} provisioned for member "${updated.friendlyName}"`);
    console.log(`  Stored encrypted in registry.json's encryptedEnvVars (never plaintext).`);
    console.log(`  LocalStrategy's clean-env dispatch injects it into every dispatch's child shell.`);
    if (_staleApiKey) {
      console.log(`  Cleared the member's stored ANTHROPIC_API_KEY (it would take precedence over ${envVarName}).`);
    }
  } catch (err: any) {
    console.error(`✗ Failed to provision member env var: ${err.message}`);
    process.exit(1);
  }
}

// ---------------------------------------------------------------------------
// --api-key: set provider API key in an owner-only env file (POSIX) / user env (Windows)
// ---------------------------------------------------------------------------

/** Profiles that source the env file: the same set as LinuxCommands/MacOSCommands envProfileFiles(). */
function operatorProfileNames(): string[] {
  return process.platform === 'darwin'
    ? ['.bashrc', '.zshrc', '.zshenv', '.profile']
    : ['.bashrc', '.profile'];
}

/**
 * The owner-only file holding NAME on this host: $HOME/.apra-fleet/env/NAME,
 * the path envSourceLine() hard-codes (so never FLEET_DIR / a data-dir override).
 */
function operatorEnvFilePath(envVarName: string): string {
  return path.join(os.homedir(), '.apra-fleet', 'env', envVarName);
}

/** Escape a string for a literal match inside a RegExp. */
function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * Rewrite one profile's text: replace EVERY `export NAME=` line (marked,
 * hand-written or indented -- the unanchored unsetEnvSedExpr(name, {all:true})
 * match; `export NAME_OTHER=` does not match). A line that starts with the
 * export becomes `<indent>: # removed by apra-fleet auth`, so an enclosing
 * `if ...; then` block never ends up empty (a syntax error); any other matching
 * line (e.g. a one-line `case` arm, where a no-op would drop the pattern and
 * `;;`) is deleted. Drop any earlier source line for NAME
 * (envSourceLineSedExpr semantics); keep every other line unchanged; then
 * append exactly one envSourceLine(NAME) on its own line.
 */
export function migrateProfileContent(content: string, envVarName: string): string {
  const exportRe = new RegExp(`export ${escapeRegExp(envVarName)}=`);
  const leadingExportRe = new RegExp(`^\\s*export ${escapeRegExp(envVarName)}=`);
  const sourceRe = new RegExp(`\\.apra-fleet/env/${escapeRegExp(envVarName)}".*# ${escapeRegExp(FLEET_ENV_MARKER)}`);
  const hadTrailingNewline = content.endsWith('\n');
  const lines = content.split('\n');
  if (hadTrailingNewline) lines.pop();
  let kept = lines
    .filter(l => !sourceRe.test(l) && (!exportRe.test(l) || leadingExportRe.test(l)))
    .map(l => (exportRe.test(l) ?`${/^\s*/.exec(l)![0]}: # removed by apra-fleet auth` : l))
    .join('\n');
  if (kept.length > 0) kept += '\n';
  return `${kept}${envSourceLine(envVarName)}\n`;
}

interface ProfileMigration { envFile: string; migrated: string[]; failed: string[] }

function setApiKeyInProfiles(envVarName: string, value: string): ProfileMigration | undefined {
  if (process.platform === 'win32') {
    // Windows: set as user-level persistent environment variable. The script is
    // passed via -EncodedCommand with no cmd.exe in between, so only PowerShell
    // parses it; escapePowerShellArg doubles every PowerShell single-quote
    // character (ASCII ' and U+2018..U+201B), so the value stays inside the
    // single-quoted literal.
    const script = `[Environment]::SetEnvironmentVariable(${escapePowerShellArg(envVarName)}, ${escapePowerShellArg(value)}, 'User')`;
    const encoded = Buffer.from(script, 'utf16le').toString('base64');
    // Resolve outside the try: the resolver error carries no secret and a
    // missing PowerShell must not be masked by the generic status message.
    const powershellExe = windowsExecutable('powershell.exe');
    try {
      execFileSync(powershellExe, ['-NoProfile', '-NonInteractive', '-EncodedCommand', encoded], { stdio: 'pipe', windowsHide: true });
    } catch (err: any) {
      // Node's error message embeds the full command line (and PowerShell's
      // stderr can echo the script), both of which carry the key -- never
      // surface either; report only the exit status.
      throw new Error(`powershell exited with status ${err?.status ?? 'unknown'} while setting ${envVarName}`);
    }
    return undefined;
  }

  // Linux / macOS: the key never goes into a shell profile (often 0644). It
  // lives in its own file under a 0700 dir, written owner-only (0600) from the
  // first byte via an exclusive temp file renamed over the destination. Only
  // once that succeeded is any profile touched: each gets a path-only source
  // line, and loses every old `export NAME=` line (re-running this command is
  // the migration of a key an older release wrote into the profiles). If the
  // key file cannot be written, every profile stays byte-identical. Errors
  // here name paths only, never the value.
  const envFile = operatorEnvFilePath(envVarName);
  const envDir = path.dirname(envFile);
  fs.mkdirSync(envDir, { recursive: true, mode: 0o700 });
  fs.chmodSync(envDir, 0o700);
  // escapeForDoubleQuotes leaves `!` alone: a sourced file is not
  // history-expanded, so `\!` would keep its backslash.
  writeOwnerOnlyFileAtomicStrict(envFile, `export ${envVarName}="${escapeForDoubleQuotes(value, false)}" # ${FLEET_ENV_MARKER}\n`);

  // A profile that cannot be rewritten is not skipped silently: it may still
  // hold an old plaintext export, so its path is reported and the command
  // fails. The other profiles are still migrated.
  const home = os.homedir();
  const migrated: string[] = [];
  const failed: string[] = [];
  for (const name of operatorProfileNames()) {
    const profile = path.join(home, name);
    try {
      const content = fs.existsSync(profile) ? fs.readFileSync(profile, 'utf-8') : '';
      fs.writeFileSync(profile, migrateProfileContent(content, envVarName));
      migrated.push(profile);
    } catch {
      failed.push(profile);
    }
  }
  return { envFile, migrated, failed };
}

async function handleApiKey(args: string[]): Promise<void> {
  const { provider, token } = await parseTokenArgs(args, '--api-key');

  const envVarName = PROVIDER_AUTH_ENV[provider];
  // Echo the provider as the matching literal key of the known-provider table,
  // not the parsed value: it was validated against that table, and printing the
  // table's own key keeps credential-adjacent input out of the log call.
  const providerLabel = Object.keys(PROVIDER_AUTH_ENV).find(k => k === provider) ?? 'provider';

  let result: ProfileMigration | undefined;
  try {
    result = setApiKeyInProfiles(envVarName, token);
  } catch (err: any) {
    console.error(`✗ Failed to set API key: ${err.message}`);
    process.exit(1);
  }
  if (!result) {
    console.log(`✓ API key set for ${providerLabel}`);
    console.log(`  Env var: ${envVarName} (user-level, persistent)`);
    return;
  }
  const { envFile, migrated, failed } = result;
  console.log(`${failed.length ? '[WARN]' : '[OK]'} API key set for ${providerLabel}`);
  console.log(`  Env var: ${envVarName}`);
  console.log(`  Stored in: ${envFile} (owner-only, mode 0600)`);
  if (migrated.length) {
    console.log(`  Profiles that only source that file (no key in them): ${migrated.join(', ')}`);
  }
  if (failed.length) {
    // Paths only, never the value.
    console.error(`[FAIL] Could not rewrite these profiles; they may still hold an old plaintext key: ${failed.join(', ')}`);
    console.error('  Fix their permissions and re-run this command.');
    process.exit(1);
  }
}
