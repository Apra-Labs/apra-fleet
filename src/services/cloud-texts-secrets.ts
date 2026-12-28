/**
 * Every secret this install keeps, for cleaning the sprint texts before they
 * leave (cloud-sprint-texts.ts). One list, so that a new place is added here
 * and nowhere else; a test names every caller that encrypts a stored value.
 *
 *  - credentials.json, session secrets, tokens of live secrets
 *  - cloud secrets and this computer's cloud credential
 *  - the member registry: SSH passwords, provider keys, member access secrets
 *  - files: the access secret and signing key of this install, the encryption
 *    key, KB tokens, SSH keys made here, the GitHub App key
 *  - provider keys stored for this user (~/.apra-fleet/env)
 *  - environment variables of this server with the name of a secret
 *
 * Not here, and named in docs/secret-variables.md: what other programs keep
 * (sign-ins of provider command lines, git sign-ins on a member) and secrets
 * given to a tool as plain text; those are found only by their shape.
 *
 * Each value has a mark that says nothing about it: the random number it was
 * encrypted with, an id and version, the write time of its file, or for an
 * environment value a keyed one-way fingerprint. A place
 * that is there but cannot be read throws: no text leaves then.
 */
import fs from 'node:fs';
import path from 'node:path';
import type { Agent } from '../types.js';
import { FLEET_DIR } from '../paths.js';
import { fingerprinter, storedValueReader } from '../utils/crypto.js';
import { HUB_CREDENTIALS_PATH, type DeviceCredentials } from './cloud-joined.js';
import type { CloudSecretStore } from './cloud-secret-store.js';
import { localSecretsForRedaction, redactionMark, type RedactionSecret } from './credential-store.js';
import { FLEET_KEY_PATH } from './jwt.js';
import { liveTokensForRedaction } from './live-secret-cache.js';
import { memberAccessSecretPath } from './member-access-secret.js';
import { peekAgents } from './registry.js';

type MemberSecrets = Pick<Agent, 'encryptedPassword' | 'encryptedEnvVars' | 'encryptedMemberMcpSecret'>;
export interface DeviceSecretSources {
  store: Pick<CloudSecretStore, 'heldSecrets'>;
  readCredentials(): DeviceCredentials | null;
  local?(): RedactionSecret[];
  live?(): RedactionSecret[];
  agents?(): MemberSecrets[];
  env?: NodeJS.ProcessEnv;
  dataDir?: string;
  fleetKeyPath?: string;
  envDir?: string;
  hubCredentialsPath?: string;
}

const SECRET_ENV_NAME = /TOKEN|SECRET|PASSW|PASSPHRASE|CREDENTIAL|API_?KEY|ACCESS_?KEY|PRIVATE_?KEY|_KEY$|_PAT$/i;

/** As cloud-text-cleaner.ts: a shorter value is not looked for. */
const MIN_LENGTH = 8;

/** While there is no encryption key yet, a mark of an environment value is good for this process only. */
const STARTED = Date.now();

/** The text of a file with its write time; null when there is none. Any other failure throws. */
function fileText(file: string): { text: string; mark: string } | null {
  try {
    const at = fs.statSync(file).mtimeMs;
    return { text: fs.readFileSync(file, 'utf-8').trim(), mark: `${path.basename(file)}@${at}` };
  } catch (err: any) {
    if (err?.code === 'ENOENT') return null;
    throw err;
  }
}

/** The names in a folder; none when there is no folder. Any other failure throws. */
function filesIn(dir: string): string[] {
  try { return fs.readdirSync(dir); } catch (err: any) { if (err?.code === 'ENOENT') return []; throw err; }
}

export function deviceSecrets(s: DeviceSecretSources): RedactionSecret[] {
  const dataDir = s.dataDir ?? FLEET_DIR;
  const out = [...(s.local ?? localSecretsForRedaction)(), ...(s.live ?? liveTokensForRedaction)(), ...s.store.heldSecrets()];
  let read: ((enc: string) => string) | null = null;
  const encrypted = (enc: unknown): void => {
    if (typeof enc !== 'string' || !enc) return;
    read ??= storedValueReader();
    try { out.push({ value: read(enc), mark: redactionMark(enc) }); } catch { /* damaged, so nobody here can use it */ }
  };
  const plainFile = (file: string): void => { const f = fileText(file); if (f?.text) out.push({ value: f.text, mark: f.mark }); };

  for (const a of (s.agents ?? peekAgents)()) for (const enc of [a.encryptedPassword, a.encryptedMemberMcpSecret, ...Object.values(a.encryptedEnvVars ?? {})]) encrypted(enc);
  const kb = fileText(path.join(dataDir, 'knowledge', 'config.json'));
  if (kb) encrypted((JSON.parse(kb.text) as { token_encrypted?: unknown } | null)?.token_encrypted);
  encrypted(fileText(path.join(dataDir, 'knowledge', 'kb-server.token'))?.text);

  plainFile(memberAccessSecretPath(dataDir));
  plainFile(s.fleetKeyPath ?? FLEET_KEY_PATH);
  plainFile(path.join(dataDir, 'salt'));
  plainFile(path.join(dataDir, 'github-app.pem'));
  const keys = path.join(dataDir, 'keys');
  for (const f of filesIn(keys)) if (!f.endsWith('.pub') && fs.statSync(path.join(keys, f)).isFile()) plainFile(path.join(keys, f));

  // One file per variable: export NAME="value" # marker, written by `apra-fleet auth` and the provider sign-in.
  const envDir = s.envDir ?? path.join(path.dirname(FLEET_KEY_PATH), 'env');
  for (const name of filesIn(envDir)) {
    const file = path.join(envDir, name);
    // A folder, or a link to nothing, holds no value.
    if (fs.statSync(file, { throwIfNoEntry: false })?.isDirectory() !== false) continue;
    const f = fileText(file);
    const line = f && /^export [A-Za-z0-9_]+="((?:[^"\\]|\\[\s\S])*)"/m.exec(f.text);
    if (line) out.push({ value: line[1].replace(/\\([\s\S])/g, '$1'), mark: f.mark });
    else if (f?.text) out.push({ value: f.text.replace(/^export [A-Za-z0-9_]+=/, ''), mark: f.mark });
  }

  const device = s.readCredentials()?.credential;
  if (device) out.push({ value: device, mark: `device@${fs.statSync(s.hubCredentialsPath ?? HUB_CREDENTIALS_PATH).mtimeMs}` });

  // Last: a value another place has too goes by that mark, which holds over a restart.
  const elsewhere = new Set(out.map((o) => o.value));
  const env = new Map<string, string>();
  for (const [name, value] of Object.entries(s.env ?? process.env)) {
    // A path to a secret is none, and neither is a short setting: it is not looked for in a text.
    if (value && value.length >= MIN_LENGTH && !elsewhere.has(value) && SECRET_ENV_NAME.test(name) && !(path.isAbsolute(value) && fs.existsSync(value))) env.set(name, value);
  }
  // Kept nowhere, so nothing random goes with them: a keyed fingerprint, the same after a restart.
  const print = env.size > 0 ? fingerprinter('sprint texts: environment') : null;
  for (const [name, value] of env) out.push({ value, mark: `env@${name}@${print ? print(name, value) : STARTED}` });
  return out;
}
