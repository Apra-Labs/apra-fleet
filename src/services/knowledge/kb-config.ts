import fs from 'node:fs';
import path from 'node:path';
import { FLEET_DIR } from '../../paths.js';
import { decryptPassword } from '../../utils/crypto.js';
import { logWarn } from '../../utils/log-helpers.js';
import { findSecretTokens } from '../secret-token.js';
import { FULL_KB_TOOL_PROFILE, makeKbToolProfile, type KbToolProfile } from '../kb-tool-profile.js';

/** Bounds and default for request_timeout_ms, shared by kb_setup (write) and the reader. */
export const MIN_REQUEST_TIMEOUT_MS = 1000;
export const MAX_REQUEST_TIMEOUT_MS = 120000;
export const DEFAULT_REQUEST_TIMEOUT_MS = 5000;

/**
 * Result of reading FLEET_DIR/knowledge/config.json (the file src/tools/kb-setup.ts
 * writes). Deliberately a standalone shape, NOT ProviderConfig from ./types.js --
 * kb-providers.ts (owned by another lane) decides how/whether to consume this.
 */
export interface KbConfigResult {
  provider: 'sqlite' | 'http';
  url?: string;
  /** Literal token (decrypted token_encrypted). Absent when tokenSecretName is set. */
  token?: string;
  /**
   * Name of the fleet secret the token is read from on each request (from the
   * token_ref placeholder). Absent for a literal-token config.
   */
  tokenSecretName?: string;
  /** Socket idle timeout per request for the http provider; absent means the provider default. */
  requestTimeoutMs?: number;
}

/**
 * On-disk shape of FLEET_DIR/knowledge/config.json. One file, several owners:
 * kb_setup writes provider/url/token_encrypted, kb_export reads bible.autoCommit.
 * The index signature keeps keys this build does not know about, so a writer
 * that merges into the file never drops another owner's settings.
 */
export interface KbConfigFile {
  provider?: 'sqlite' | 'http';
  url?: string;
  token_encrypted?: string;
  /** Canonical {{secret.NAME}} placeholder written by kb_setup instead of token_encrypted. */
  token_ref?: string;
  request_timeout_ms?: number;
  bible?: { autoCommit?: boolean };
  /** embedding.model: a built-in profile name, a custom-model object, or 'none' (see embedding/profiles.ts). */
  embedding?: { model?: unknown };
  /**
   * Install-wide KB tool profile for FULL sessions (src/services/kb-tool-profile.ts):
   * "full" (default when absent), "developer", or "custom" with the kb_* names
   * in tool_profile_tools. Read by readKbToolProfileFromDisk.
   */
  tool_profile?: 'full' | 'developer' | 'custom';
  /** The kb_* tool names a "custom" tool_profile serves; ignored otherwise. */
  tool_profile_tools?: string[];
  [key: string]: unknown;
}

export const KB_CONFIG_PATH = path.join(FLEET_DIR, 'knowledge', 'config.json');

/**
 * True when this install has a KB config (kb_setup, `apra-fleet kb profile` or
 * `apra-fleet kb embedding` wrote one). The file is not read: an unreadable one
 * still means the user set up the KB, and the kb_* tools report what is wrong
 * with it.
 */
export function kbConfigPresent(): boolean {
  return fs.existsSync(KB_CONFIG_PATH);
}

/** While this file exists, the server sends no KB usage rules, to any client. Its content is not read. */
export const KB_USAGE_RULES_OFF_PATH = path.join(FLEET_DIR, 'knowledge', 'usage-rules-off');

/** Whether sessions get the KB usage rules: this install has a KB config and nobody turned the rules off. */
export function kbUsageRulesWanted(): boolean {
  return kbConfigPresent() && !fs.existsSync(KB_USAGE_RULES_OFF_PATH);
}

/** Turn the KB usage rules off. Returns false when they already were. Throws when the file cannot be written. */
export function turnKbUsageRulesOff(): boolean {
  if (fs.existsSync(KB_USAGE_RULES_OFF_PATH)) return false;
  fs.mkdirSync(path.dirname(KB_USAGE_RULES_OFF_PATH), { recursive: true });
  fs.writeFileSync(KB_USAGE_RULES_OFF_PATH, 'The apra-fleet server sends no KB usage rules while this file exists. To get them again, first remove the setting that turned them off (FLEET_KB_HOOK, APRA_FLEET_KB_RULES or a disabled fleet-kb@apra), then delete this file; otherwise the next install writes it again.\n');
  return true;
}

/**
 * Write an empty KB config ({}, mode 0600) when there is none; never touches an
 * existing one. It sets nothing, so every reader answers as for no config (the
 * local sqlite KB; kbConfigMatch: 'missing'); it only marks this install as
 * using the KB, which kbUsageRulesWanted() needs before the rules are sent.
 * Returns false when a config was already there. Throws when
 * the file cannot be written.
 */
export function writeEmptyKbConfigIfAbsent(): boolean {
  fs.mkdirSync(path.dirname(KB_CONFIG_PATH), { recursive: true });
  try {
    fs.writeFileSync(KB_CONFIG_PATH, '{}\n', { mode: 0o600, flag: 'wx' });
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'EEXIST') return false;
    throw err;
  }
  return true;
}

/**
 * The raw embedding.model value from the KB config, resolved to a profile or
 * the disabled state by resolveEmbeddingModel (embedding/profiles.ts). Kept
 * apart from readKbConfigFromDisk (which throws on a broken http config) so a
 * bad file can never break embedding resolution, and a bad embedding key can
 * never break the provider path. Never throws: an absent file or key returns
 * undefined (the default profile); an unreadable file or a non-object
 * "embedding" logs a warning and also returns undefined. The warning never
 * quotes the file (a JSON parser's message can repeat part of it, including
 * the encrypted token).
 */
export function readEmbeddingModelSetting(): unknown {
  const checked = readEmbeddingModelSettingChecked();
  if (checked.ok) return checked.raw;
  logWarn('kb_config', `${checked.reason}; using the default embedding model`);
  return undefined;
}

/**
 * Like readEmbeddingModelSetting, but tells an unusable file apart from an
 * absent value: { ok: true, raw } for an absent file or key (raw undefined:
 * the default model) or a present value; { ok: false, reason } when the file
 * cannot be read or parsed, is not a JSON object, or "embedding" is not an
 * object. A re-read on a config change can use it to keep the current model
 * when the file is caught mid-write or broken by hand, instead of silently
 * switching to the default. Never throws, never logs, never quotes the file.
 */
export function readEmbeddingModelSettingChecked(): { ok: true; raw: unknown } | { ok: false; reason: string } {
  if (!fs.existsSync(KB_CONFIG_PATH)) return { ok: true, raw: undefined };
  let parsed: unknown;
  try {
    parsed = JSON.parse(fs.readFileSync(KB_CONFIG_PATH, 'utf-8'));
  } catch {
    return { ok: false, reason: `KB config at ${KB_CONFIG_PATH} cannot be read or is not valid JSON` };
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return { ok: false, reason: `KB config at ${KB_CONFIG_PATH} is not a JSON object` };
  }
  const embedding = (parsed as KbConfigFile).embedding;
  if (embedding === undefined) return { ok: true, raw: undefined };
  if (embedding === null || typeof embedding !== 'object' || Array.isArray(embedding)) {
    return { ok: false, reason: `KB config at ${KB_CONFIG_PATH} has "embedding" that is not an object` };
  }
  return { ok: true, raw: (embedding as { model?: unknown }).model };
}

/**
 * The KB config file cannot be read or parsed, as opposed to holding a bad
 * value. The way out is a hand edit: anything that rewrites the file would
 * lose what it holds (url, token_ref, ...). The message never quotes the file:
 * a JSON parser's message can repeat part of it, including the encrypted token.
 */
export class KbConfigUnreadableError extends Error {
  constructor(problem: string) {
    super(`KB config at ${KB_CONFIG_PATH} ${problem}`);
    this.name = 'KbConfigUnreadableError';
  }
}

/** What to do about a KbConfigUnreadableError. */
export const KB_CONFIG_HAND_FIX = 'Fix that file by hand (other settings in it, such as the remote url and token, are still there).';

/** Parse the KB config, or throw KbConfigUnreadableError. Undefined when the file is absent. */
function parseKbConfigFile(): unknown {
  if (!fs.existsSync(KB_CONFIG_PATH)) return undefined;
  let raw: string;
  try {
    raw = fs.readFileSync(KB_CONFIG_PATH, 'utf-8');
  } catch (err) {
    throw new KbConfigUnreadableError(`cannot be read (${(err as NodeJS.ErrnoException).code ?? 'unknown error'})`);
  }
  try {
    return JSON.parse(raw);
  } catch {
    throw new KbConfigUnreadableError('is not valid JSON');
  }
}

/**
 * The KB config as an object to merge into and write back: {} when absent.
 * Throws KbConfigUnreadableError when the file cannot be read, is not valid
 * JSON or is not a JSON object, so a writer never overwrites what it could not
 * parse.
 */
export function readKbConfigForMerge(): KbConfigFile {
  const parsed = parseKbConfigFile();
  if (parsed === undefined) return {};
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new KbConfigUnreadableError('is not a JSON object');
  }
  return parsed as KbConfigFile;
}

/**
 * Read the install-wide KB tool profile from the KB config.
 *
 * - Absent file, or no tool_profile key -> full, silently (the stock path is
 *   never broken by this reader; it does not look at provider/token keys).
 * - A known profile -> that profile; "custom" validates tool_profile_tools
 *   against the registered kb_* tool names.
 * - An unreadable, malformed or non-object file throws KbConfigUnreadableError; an unknown
 *   profile name or an invalid custom list throws an Error naming this config
 *   path and the problem (for a custom list: the unknown names and the valid
 *   ones).
 */
export function readKbToolProfileFromDisk(): KbToolProfile {
  const parsed = parseKbConfigFile();
  if (parsed === undefined) return FULL_KB_TOOL_PROFILE;
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new KbConfigUnreadableError('is not a JSON object');
  }
  const config = parsed as KbConfigFile;
  if (config.tool_profile === undefined) return FULL_KB_TOOL_PROFILE;
  try {
    return makeKbToolProfile(config.tool_profile, config.tool_profile_tools);
  } catch (err) {
    throw new Error(`KB config at ${KB_CONFIG_PATH}: ${(err as Error).message}`);
  }
}

/**
 * The line fleet_status shows when the configured KB tool profile is invalid,
 * or undefined when it is fine. An invalid profile never stops anything: FULL
 * sessions fall back to every kb_* tool (tool-registry.ts), and this line is
 * how a user or agent learns the setting they made is not applied. Never throws.
 */
export function kbToolProfileWarning(): string | undefined {
  try {
    readKbToolProfileFromDisk();
    return undefined;
  } catch (err) {
    const fix = err instanceof KbConfigUnreadableError
      ? KB_CONFIG_HAND_FIX
      : 'Set a valid one with: apra-fleet kb profile <full | developer | custom tool1,tool2>.';
    return `KB tool profile not applied, serving every kb_* tool. ${(err as Error).message}. ${fix} Reconnect to pick up the change.`;
  }
}

/**
 * Read the KB provider config kb_setup wrote (provider/url/token_encrypted). Nothing
 * currently reads this file back -- this restores that capability as a pure reader with
 * no side effects other than a logged warning (see readRequestTimeout), so a later task can wire it into getKbProviders.
 *
 * - Absent file, or provider missing/"sqlite" -> { provider: 'sqlite' }, silently,
 *   without ever touching token_encrypted (a corrupt token must never break the
 *   stock sqlite path).
 * - provider "http" with token_ref ({{secret.NAME}}) -> { provider: 'http', url, tokenSecretName }.
 *   The secret itself is NOT read here: HttpKbProvider looks it up per request.
 * - provider "http" -> decrypts token_encrypted and returns { provider: 'http', url, token }.
 *   Missing url, missing token_encrypted, or a decryption failure all throw a
 *   descriptive Error naming this config path and the failing key -- never a silent
 *   fallback to sqlite.
 * - Malformed JSON throws an Error naming this config path.
 */
export function readKbConfigFromDisk(): KbConfigResult {
  if (!fs.existsSync(KB_CONFIG_PATH)) {
    return { provider: 'sqlite' };
  }

  const raw = fs.readFileSync(KB_CONFIG_PATH, 'utf-8');

  let parsed: Record<string, unknown>;
  try {
    parsed = JSON.parse(raw);
  } catch {
    // Fixed reason on purpose: a JSON.parse message can quote the file's
    // content (a token), and this text reaches the server log.
    throw new Error(`KB config at ${KB_CONFIG_PATH} is not valid JSON`);
  }

  if (parsed.provider !== 'http') {
    // Stock path: sqlite, or provider key absent. Deliberately never touches
    // token_encrypted here -- see module doc.
    return { provider: 'sqlite' };
  }

  const url = typeof parsed.url === 'string' ? parsed.url : undefined;
  if (!url) {
    throw new Error(
      `KB config at ${KB_CONFIG_PATH} selects provider "http" but is missing required key "url"`,
    );
  }

  const requestTimeoutField = 'request_timeout_ms' in parsed
    ? { requestTimeoutMs: readRequestTimeout(parsed.request_timeout_ms) }
    : {};

  // token_ref (a {{secret.NAME}} placeholder kb_setup stored instead of the
  // value) wins over token_encrypted: kb_setup never writes both, and the
  // reference is what the operator asked for most recently if a hand edit did.
  if (typeof parsed.token_ref === 'string') {
    return { provider: 'http', url, tokenSecretName: readTokenRef(parsed.token_ref), ...requestTimeoutField };
  }

  const tokenEncrypted = typeof parsed.token_encrypted === 'string' ? parsed.token_encrypted : undefined;
  if (!tokenEncrypted) {
    throw new Error(
      `KB config at ${KB_CONFIG_PATH} selects provider "http" but is missing required key "token_encrypted" (or "token_ref")`,
    );
  }

  let token: string;
  try {
    token = decryptPassword(tokenEncrypted);
  } catch (err) {
    throw new Error(
      `KB config at ${KB_CONFIG_PATH} has an undecryptable "token_encrypted": ${(err as Error).message}`,
    );
  }

  return { provider: 'http', url, token, ...requestTimeoutField };
}

/**
 * The secret name inside a token_ref value. It must be exactly one placeholder
 * ({{secret.NAME}}, or the legacy {{secure.NAME}}) and nothing else -- the
 * same rule kb_setup applies on write, re-checked here for hand edits.
 */
function readTokenRef(value: string): string {
  const matches = findSecretTokens(value);
  if (matches.length !== 1 || matches[0].raw !== value) {
    throw new Error(
      `KB config at ${KB_CONFIG_PATH} has a "token_ref" that is not exactly one secret placeholder of the form {{secret.NAME}}`,
    );
  }
  return matches[0].name;
}

/** True when value is an integer within the request_timeout_ms bounds. */
function isValidRequestTimeout(value: unknown): value is number {
  return Number.isInteger(value)
    && (value as number) >= MIN_REQUEST_TIMEOUT_MS
    && (value as number) <= MAX_REQUEST_TIMEOUT_MS;
}

/**
 * kb_setup refuses an out-of-range value on write, but the file can be edited
 * by hand. Applying the same bounds on read keeps a value like 3e9 from
 * effectively disabling the timeout; falling back (instead of throwing) keeps
 * an existing config working.
 */
function readRequestTimeout(value: unknown): number {
  if (isValidRequestTimeout(value)) return value;
  logWarn(
    'kb_config',
    `KB config at ${KB_CONFIG_PATH} has request_timeout_ms ${JSON.stringify(value)}, not an integer between ` +
    `${MIN_REQUEST_TIMEOUT_MS} and ${MAX_REQUEST_TIMEOUT_MS}; using the default ${DEFAULT_REQUEST_TIMEOUT_MS}`,
  );
  return DEFAULT_REQUEST_TIMEOUT_MS;
}

/** How this install's KB config relates to a remote KB url and the secret its token should come from. */
export type KbConfigMatch = 'match' | 'missing' | 'not-http' | 'other-remote' | 'other-token' | 'unreadable';

/**
 * Whether the KB config selects provider http at `remote` (a trailing slash is
 * ignored) with its token from secret `secretName`. Read only. `missing`: no
 * config file, or an empty one (writeEmptyKbConfigIfAbsent), which chooses no
 * KB either. `not-http`: sqlite. `other-token`: the right remote with a literal token or
 * another secret.
 */
export function kbConfigMatch(remote: string, secretName: string): KbConfigMatch {
  if (!fs.existsSync(KB_CONFIG_PATH)) return 'missing';
  let config: KbConfigResult;
  let empty: boolean;
  try {
    config = readKbConfigFromDisk();
    empty = Object.keys(readKbConfigForMerge()).length === 0;
  } catch {
    return 'unreadable';
  }
  if (empty) return 'missing';
  if (config.provider !== 'http' || !config.url) return 'not-http';
  const norm = (u: string) => u.replace(/\/+$/, '');
  if (norm(config.url) !== norm(remote)) return 'other-remote';
  return config.tokenSecretName === secretName ? 'match' : 'other-token';
}
