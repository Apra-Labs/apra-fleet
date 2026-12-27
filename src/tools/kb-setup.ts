import { z } from 'zod';
import { KB_REMOVED_SCOPE_KEYS_SHAPE } from '../services/knowledge/kb-removed-scope-keys.js';
import fs from 'node:fs';
import path from 'node:path';
import { installKbPostCommitHook } from './kb-invalidate.js';
import { installBibleMergeDriver } from '../cli/kb-merge-driver.js';
import { KB_CONFIG_PATH, MIN_REQUEST_TIMEOUT_MS, MAX_REQUEST_TIMEOUT_MS, readKbConfigForMerge, KbConfigUnreadableError, KB_CONFIG_HAND_FIX } from '../services/knowledge/kb-config.js';
import type { KbConfigFile } from '../services/knowledge/kb-config.js';
import { encryptPassword } from '../utils/crypto.js';
import { secretStored } from '../utils/secret-stored.js';
import { findSecretTokens, hasSecretToken, formatSecretToken, legacyTokenWarning } from '../services/secret-token.js';
import { lookupServerSecretMeta, lookupLiveSecret } from '../services/credential-store.js';
import { logWarn } from '../utils/log-helpers.js';
import { resolveKbAnchor, KbSelfError, type KbAnchor } from '../services/knowledge/kb-self.js';
import { KB_TOOL_PROFILE_NAMES, makeKbToolProfile, describeKbToolProfile, type KbToolProfile } from '../services/kb-tool-profile.js';
import {
  BUILTIN_EMBEDDING_PROFILES,
  resolveEmbeddingModel,
  type EmbeddingModelChoice,
} from '../services/knowledge/embedding/profiles.js';
import { switchEmbedder } from '../services/knowledge/embedding/embedder.js';

export const kbSetupSchema = z.object({
  provider: z.enum(['sqlite', 'http']).optional()
    .describe('KB provider type (default: sqlite)'),
  remote: z.string().optional()
    .describe('Remote KB server URL, http(s) only (required when provider=http). Use https for any non-loopback host: plain http sends the token in cleartext.'),
  token: z.string().optional()
    .describe('Authentication token for remote KB server. Either a literal token (stored encrypted, never logged) or exactly one named fleet secret placeholder of the form {{secret.NAME}} with nothing around it: then only the placeholder is stored and the server looks the secret up on each request, so rotating the secret needs no kb_setup re-run. For provider http the secret must already exist (apra-fleet secret --set NAME), or NAME must be a registered live secret (apra-fleet secret --live NAME ...) whose script the server runs to mint the token. Either way it must not have network_policy deny, which every KB call would refuse.'),
  request_timeout_ms: z.number().int().min(MIN_REQUEST_TIMEOUT_MS).max(MAX_REQUEST_TIMEOUT_MS).optional()
    .describe('Socket idle timeout in milliseconds for each request to the remote KB server, 1000-120000 (default 5000). Not a per-request deadline: a call can wait up to about twice this when it first reads the server capabilities.'),
  tool_profile: z.enum(['full', 'developer', 'custom']).optional()
    .describe('Install-wide KB tool profile for interactive (non-member) sessions: full (every kb_* tool, the default), developer (kb_session_prime, kb_query, kb_context, kb_capture, kb_feedback) or custom (the kb_* names in tool_profile_tools). Member sessions and sprint roles are unaffected. Takes effect when a session reconnects. A usability control, not a security boundary; developer hides kb_setup, so switch back with the CLI: apra-fleet kb profile full. Can be set alone, without provider/remote/token.'),
  tool_profile_tools: z.array(z.string()).optional()
    .describe('The registered kb_* tool names the custom tool_profile serves (required with tool_profile custom, not allowed otherwise). An unknown name is refused and nothing is written.'),
  embedding_model: z.union([z.string(), z.record(z.string(), z.unknown())]).optional()
    .describe('Embedding model for KB semantic search: "none" (semantic search off; keyword and anchor search keep serving), a built-in model name (' + Object.keys(BUILTIN_EMBEDDING_PROFILES).join(', ') + '), or a custom-model object ({id, revision} for a Hugging Face model pinned to a full commit sha, or {path} for a local folder; optional pooling, normalize, query_prefix, doc_prefix, dtype, dims, token_limit, semantic_floor). Semantic search is on by default with the default built-in model. Takes effect on the running server at once, no restart. A malformed value is refused and nothing is written. Can be set alone, without provider/remote/token. Applies to the local sqlite KB only: a remote http KB server ranks on its own.'),
  // Removed pre-redesign scope keys: declared only so a caller still passing one
  // is refused with E-SCOPE-KEY-REMOVED instead of silently re-scoped.
  ...KB_REMOVED_SCOPE_KEYS_SHAPE,
});

export type KbSetupInput = z.infer<typeof kbSetupSchema>;

const KB_CONFIG_FILE_MODE = 0o600;

// Hostnames (as URL.hostname normalizes them) that never leave this machine,
// so plain http to them cannot put the bearer token on the wire. 127.0.0.0/8
// is loopback in full; URL() already rewrites numeric forms like 2130706433
// or 127.1 to dotted quads. Exact matches only -- localhost.example.com is not
// loopback.
function isLoopbackHostname(hostname: string): boolean {
  const lower = hostname.toLowerCase();
  return lower === 'localhost' || lower === '[::1]' || /^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(lower);
}

/**
 * Parse the remote KB URL and return any transport warnings. Throws when the
 * value is not an http(s) URL. Messages name the field and at most the scheme
 * and host -- never the raw value, which may carry user:pass@ or a query token.
 *
 * my-beads-db-u00.6: plain http to a non-loopback host WARNS rather than being
 * refused. Refusing would break existing LAN deployments the next time they
 * re-run kb_setup, and configs already on disk are never re-validated, so a
 * refusal here would not close the hole for them anyway.
 */
function checkRemoteUrl(remote: string): string[] {
  let url: URL;
  try {
    url = new URL(remote);
  } catch {
    throw new Error('kb_setup: remote is not a valid URL; expected http(s)://host[:port]');
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new Error(`kb_setup: remote must use http or https, got scheme "${url.protocol}"`);
  }
  if (url.protocol === 'http:' && !isLoopbackHostname(url.hostname)) {
    return [
      `remote uses plain http to non-loopback host "${url.hostname}": any KB token is sent ` +
      'in cleartext on every KB call. Use an https:// remote.',
    ];
  }
  return [];
}

/**
 * Throws when request_timeout_ms is set but is not an integer in range. The
 * MCP layer parses input with kbSetupSchema already; this re-check covers
 * direct callers of kbSetup, which get no schema parse.
 */
function checkRequestTimeout(value: number | undefined): void {
  if (kbSetupSchema.shape.request_timeout_ms.safeParse(value).success) return;
  throw new Error(`kb_setup: request_timeout_ms must be an integer between ${MIN_REQUEST_TIMEOUT_MS} and ${MAX_REQUEST_TIMEOUT_MS}, got ${value}`);
}

/**
 * The tool profile the input asks for, validated before any side effect, or
 * null when the input does not set one. Throws a clear Error on an invalid
 * combination or an unknown custom tool name.
 */
function checkToolProfile(input: KbSetupInput): KbToolProfile | null {
  if (input.tool_profile === undefined) {
    if (input.tool_profile_tools !== undefined) {
      throw new Error('kb_setup: tool_profile_tools is only valid with tool_profile "custom"');
    }
    return null;
  }
  if (!KB_TOOL_PROFILE_NAMES.includes(input.tool_profile)) {
    throw new Error(`kb_setup: tool_profile must be one of ${KB_TOOL_PROFILE_NAMES.join(', ')}`);
  }
  if (input.tool_profile !== 'custom' && input.tool_profile_tools !== undefined) {
    throw new Error('kb_setup: tool_profile_tools is only valid with tool_profile "custom"');
  }
  try {
    return makeKbToolProfile(input.tool_profile, input.tool_profile_tools);
  } catch (err) {
    throw new Error(`kb_setup: ${(err as Error).message}`);
  }
}

/** Write a tool profile into a config object (only the tool_profile keys). */
function applyToolProfile(config: KbConfigFile, profile: KbToolProfile): void {
  config.tool_profile = profile.name;
  if (profile.name === 'custom') config.tool_profile_tools = [...profile.tools];
  else delete config.tool_profile_tools;
}

/** The step line reporting a profile change. */
function toolProfileStep(profile: KbToolProfile): string {
  return `Set KB tool profile to ${describeKbToolProfile(profile)}; takes effect when the session reconnects`;
}

/**
 * Set the install-wide KB tool profile in the KB config, leaving every other
 * key as it was (the `apra-fleet kb profile` CLI verb). Returns the steps.
 * Throws KbConfigUnreadableError, writing nothing, when the existing file
 * cannot be parsed: unlike kb_setup, this verb has no way to restore the remote
 * url and token a rewrite would lose.
 */
export function writeKbToolProfile(profile: KbToolProfile): { steps: string[] } {
  const config = readKbConfigForMerge();
  applyToolProfile(config, profile);
  writeConfig(config);
  return { steps: [toolProfileStep(profile), 'Wrote KB config to ' + KB_CONFIG_PATH] };
}

/**
 * Validate an embedding.model value (the kb_setup embedding_model input or the
 * `apra-fleet kb embedding` argument) and resolve it, or throw an Error saying
 * what is wrong. Uses the same resolver the server reads the config with, but
 * strictly: where that resolver warns and falls back to the default model,
 * this refuses, so a malformed value is never written.
 */
export function checkEmbeddingModel(raw: unknown): EmbeddingModelChoice {
  if (raw === undefined) throw new Error('embedding_model needs a value: "none", a built-in model name or a custom-model object');
  const problems: string[] = [];
  const choice = resolveEmbeddingModel(raw, (m) => problems.push(m));
  if (problems.length > 0) {
    const reason = problems[0].replace(/; using the default [^;]*$/, '');
    throw new Error(`embedding_model is not valid: ${reason}`);
  }
  return choice;
}

/** A short human description of a resolved embedding choice. */
export function describeEmbeddingChoice(choice: EmbeddingModelChoice): string {
  if (choice.kind === 'disabled') return 'none (semantic search off; keyword and anchor search serve)';
  const p = choice.profile;
  return p.builtin ? p.name : `custom model ${p.modelId}@${p.revision}`;
}

/** Write an embedding.model value into a config object, keeping other embedding.* keys. */
function applyEmbeddingModel(config: KbConfigFile, raw: unknown): void {
  const prev = config.embedding;
  const keep = prev !== null && typeof prev === 'object' && !Array.isArray(prev) ? prev : {};
  config.embedding = { ...keep, model: raw };
}

/** The step line reporting an embedding model change. */
function embeddingModelStep(choice: EmbeddingModelChoice, switched: boolean): string {
  return `Set KB embedding model to ${describeEmbeddingChoice(choice)}; ` +
    (switched ? 'the running server switched to it now' : 'takes effect on the next KB search, no restart needed');
}

/**
 * Set embedding.model in the KB config, leaving every other key as it was,
 * then switch this process's embedder to it (no restart). Shared by the
 * `apra-fleet kb embedding` CLI verb. Validates first: a malformed value
 * throws and nothing is written. Throws KbConfigUnreadableError, writing
 * nothing, when the existing file cannot be parsed (a rewrite would lose the
 * url and token it holds).
 */
export async function writeKbEmbeddingModel(raw: unknown): Promise<{ steps: string[]; choice: EmbeddingModelChoice }> {
  const choice = checkEmbeddingModel(raw);
  const config = readKbConfigForMerge();
  applyEmbeddingModel(config, raw);
  writeConfig(config);
  const switched = await switchEmbedder(choice);
  return { steps: [embeddingModelStep(choice, switched), 'Wrote KB config to ' + KB_CONFIG_PATH], choice };
}

interface TokenRef {
  name: string;
  legacy: boolean;
}

/**
 * The provider the config will select once input is applied: the same rule
 * as applySetupInput, so a token-only call against an existing http config
 * counts as http.
 */
function effectiveProvider(input: KbSetupInput, existing: KbConfigFile): 'sqlite' | 'http' {
  if (input.provider || input.remote) return input.provider || 'http';
  return existing.provider === 'http' ? 'http' : 'sqlite';
}

/**
 * Classify input.token. A literal returns null. A value containing a secret
 * placeholder must be exactly one placeholder with nothing around it, else it
 * is refused (naming the field, never echoing the value). When the resulting
 * config is http the named secret must exist, be unexpired, and not have
 * network_policy deny.
 */
function checkTokenRef(input: KbSetupInput, provider: 'sqlite' | 'http'): TokenRef | null {
  const token = input.token;
  if (!token || !hasSecretToken(token)) return null;
  const matches = findSecretTokens(token);
  if (matches.length !== 1 || matches[0].raw !== token) {
    throw new Error(
      'kb_setup: token must be either a literal token or exactly one secret placeholder ' +
      '({{secret.NAME}}) with no surrounding text, quotes or whitespace',
    );
  }
  const { name, legacy } = matches[0];
  if (provider === 'http') {
    let found: ReturnType<typeof lookupServerSecretMeta>;
    const refuseDeny = (policy: string): void => {
      if (policy === 'deny') {
        throw new Error(`kb_setup: token refers to secret "${name}", which has network_policy=deny, so every KB call would be refused. Allow it first: apra-fleet secret --update ${name} --allow`);
      }
    };
    let livePolicy: string | undefined;
    try {
      // A registered live secret is a valid token source: it mints the token on demand.
      livePolicy = lookupLiveSecret(name)?.network_policy;
      found = lookupServerSecretMeta(name);
    } catch {
      // The parser's message can quote part of credentials.json, so it is not repeated.
      throw new Error(`kb_setup: token refers to secret "${name}", but the fleet credential store could not be read.`);
    }
    if (livePolicy !== undefined) {
      refuseDeny(livePolicy);
      return { name, legacy };
    }
    const fix = `Set it with: apra-fleet secret --set ${name}`;
    if (found.status === 'missing' && found.why) {
      throw new Error(`kb_setup: token refers to secret "${name}". ${found.why}`);
    }
    if (found.status === 'missing') {
      throw new Error(`kb_setup: token refers to secret "${name}", which does not exist. ${fix}`);
    }
    refuseDeny(found.meta.network_policy);
    if (found.status === 'expired') {
      throw new Error(`kb_setup: token refers to secret "${name}", which has expired. Re-set it with: apra-fleet secret --set ${name}`);
    }
  }
  return { name, legacy };
}

/**
 * Throws, as kb_setup does, unless secret `name` can be an http KB token here: it
 * exists (or is a live secret), has not expired, and is not deny. For the
 * `apra-fleet kb-setup` CLI verb, which checks it before deciding whether to write.
 */
export function assertKbTokenSecretUsable(name: string): void {
  checkTokenRef({ token: formatSecretToken(name) }, 'http');
}

/**
 * The config kb_setup merges into. Absent -> empty. A file that exists but
 * cannot be read, is not valid JSON or is not a JSON object is never replaced:
 * a rewrite would lose its remote url and token. kb_setup refuses, naming the
 * file and the problem (never quoting it), before any side effect.
 */
function readExistingConfig(): KbConfigFile {
  try {
    return readKbConfigForMerge();
  } catch (err) {
    if (!(err instanceof KbConfigUnreadableError)) throw err;
    throw new Error(`kb_setup: ${err.message}; nothing was written. ${KB_CONFIG_HAND_FIX}`);
  }
}

/**
 * True when the input only sets machine-wide settings that touch no repo (tool
 * profile and/or embedding model: the documented "set alone" form).
 */
function isToolProfileOnly(input: KbSetupInput): boolean {
  return (input.tool_profile !== undefined || input.embedding_model !== undefined) && !input.provider && !input.remote &&
    input.token === undefined && input.request_timeout_ms === undefined;
}

/**
 * Merge the keys kb_setup owns over the existing config; every other key is
 * left as it was.
 *
 * - provider is written only when provider or remote is passed, so a bare
 *   kb_setup run to install the hook in another repo does not flip an
 *   install already pointed at a remote back to sqlite. A fresh file still
 *   gets provider "sqlite", as before.
 * - token_encrypted is kept while the url is unchanged, so a re-run that only
 *   installs a hook or switches provider keeps working. When remote moves the
 *   url to a different server and no token is passed, the old token is
 *   dropped with a warning: sending one server's bearer token to another
 *   leaks the credential.
 */
function applySetupInput(config: KbConfigFile, input: KbSetupInput, ref: TokenRef | null, steps: string[], warnings: string[]): void {
  if (input.provider || input.remote) {
    config.provider = input.provider || 'http';
  } else if (!config.provider && !isToolProfileOnly(input)) {
    config.provider = 'sqlite';
  }

  if (input.remote) {
    const urlChanged = config.url !== input.remote;
    config.url = input.remote;
    if (urlChanged && !input.token && (config.token_encrypted || config.token_ref)) {
      delete config.token_encrypted;
      delete config.token_ref;
      const warning = 'remote changed and no token was given: the token stored for the previous ' +
        'remote was removed rather than sent to the new one. Re-run kb_setup with a token.';
      logWarn('kb_setup', warning);
      warnings.push(warning);
    }
  }

  if (input.request_timeout_ms !== undefined) {
    config.request_timeout_ms = input.request_timeout_ms;
    steps.push('Stored request timeout');
  }

  if (input.token && ref) {
    config.token_ref = formatSecretToken(ref.name);
    delete config.token_encrypted;
    steps.push(`Stored remote token as a reference to secret ${ref.name} (value is looked up per request, not stored)`);
    if (ref.legacy) warnings.push(legacyTokenWarning([ref.name]));
  } else if (input.token) {
    delete config.token_ref;
    config.token_encrypted = encryptPassword(input.token);
    steps.push('Stored remote token encrypted (AES-256-GCM)');
  }
}

// writeFileSync's mode applies only when it CREATES the file, and a merge
// usually rewrites an existing one, so the mode is set explicitly as well.
function writeConfig(config: KbConfigFile): void {
  fs.mkdirSync(path.dirname(KB_CONFIG_PATH), { recursive: true });
  fs.writeFileSync(KB_CONFIG_PATH, JSON.stringify(config, null, 2), { mode: KB_CONFIG_FILE_MODE });
  secretStored();
  fs.chmodSync(KB_CONFIG_PATH, KB_CONFIG_FILE_MODE);
}

/** `hook: false` writes the config only, for a caller with no repository of its own (the kb-setup CLI verb). */
export async function kbSetup(input: KbSetupInput, anchor?: KbAnchor, opts: { hook?: boolean } = {}): Promise<string> {
  const steps: string[] = [];
  // Validate before any side effect, so a bad remote or timeout installs no
  // hook and leaves any existing config untouched.
  checkRequestTimeout(input.request_timeout_ms);
  const toolProfile = checkToolProfile(input);
  let embeddingChoice: EmbeddingModelChoice | null = null;
  if (input.embedding_model !== undefined) {
    try {
      embeddingChoice = checkEmbeddingModel(input.embedding_model);
    } catch (err) {
      throw new Error(`kb_setup: ${(err as Error).message}`);
    }
  }
  const warnings = input.remote ? checkRemoteUrl(input.remote) : [];
  for (const warning of warnings) {
    logWarn('kb_setup', warning);
  }
  // Read (not write) the existing config first: whether the named secret must
  // exist depends on the provider the merged config ends up with.
  const config = readExistingConfig();
  const ref = checkTokenRef(input, effectiveProvider(input, config));

  // Install git post-commit hook into the calling session's own repo (kb-self.ts).
  // A folder that cannot carry a KB identity skips the hook with the typed
  // reason; the provider config below is machine-wide and is still written.
  // A profile-only call is a pure config edit (like `apra-fleet kb profile`):
  // it touches no repo and does not pick a provider.
  let repoPath: string | null = null;
  if (opts.hook === false) {
    steps.push('Skipped git hook: not requested');
  } else if (!isToolProfileOnly(input)) {
    try {
      repoPath = resolveKbAnchor(anchor).folder;
    } catch (err) {
      if (!(err instanceof KbSelfError)) throw err;
      steps.push('Skipped git hook: ' + err.message);
    }
  }
  if (repoPath !== null) {
    if (fs.existsSync(path.join(repoPath, '.git'))) {
      const hook = installKbPostCommitHook(repoPath);
      steps.push(hook.installed
        ? 'Installed git post-commit hook for KB invalidation'
        : 'Skipped git hook: ' + hook.reason);
      // The id-keyed, tombstone-aware merge driver for .fleet/kb-canonical.json,
      // so a local merge/rebase of two bible-changing branches resolves itself.
      const driver = installBibleMergeDriver(repoPath);
      if (!driver.installed) steps.push('Skipped bible merge driver: ' + driver.reason);
      else if (driver.repairedFrom !== undefined) {
        steps.push('Repaired the knowledge bible merge driver: re-registered with the current apra-fleet paths (git config and '
          + driver.attributesPath + '); previous driver command: ' + driver.repairedFrom);
      } else steps.push('Registered the knowledge bible merge driver (git config and ' + driver.attributesPath + ')');
    } else {
      steps.push('Skipped git hook: no .git directory found at ' + repoPath);
    }
  }

  applySetupInput(config, input, ref, steps, warnings);
  if (toolProfile) {
    applyToolProfile(config, toolProfile);
    steps.push(toolProfileStep(toolProfile));
  }
  if (embeddingChoice) applyEmbeddingModel(config, input.embedding_model);
  writeConfig(config);
  if (embeddingChoice) {
    // After the write, so a server that has not built its embedder yet reads
    // the new value; a built one is swapped here, without a restart.
    steps.push(embeddingModelStep(embeddingChoice, await switchEmbedder(embeddingChoice)));
  }
  steps.push('Wrote KB config to ' + KB_CONFIG_PATH);

  return JSON.stringify({ success: true, steps, warnings });
}
