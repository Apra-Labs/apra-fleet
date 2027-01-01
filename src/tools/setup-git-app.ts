import { secretInstruction } from '../services/secret-instruction.js';
import { z } from 'zod';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import crypto from 'node:crypto';
import { loadPrivateKey, verifyAppConnectivity } from '../services/github-app.js';
import { setGitHubApp } from '../services/git-config.js';
import { enforceOwnerOnly } from '../utils/file-permissions.js';
import { mintLiveAppKey } from '../services/github-app-key.js';
import { credentialResolve, isLiveSecret, tryRememberGitSecretNames, type CredentialMeta } from '../services/credential-store.js';
import { noteCloudSecretCopy } from '../services/cloud-secret-gate.js';
import { toolRefusal } from './credential-store-set.js';
import { FLEET_DIR } from '../paths.js';
import { findSecretTokens, legacyTokenWarning } from '../services/secret-token.js';
const STORED_KEY_PATH = path.join(FLEET_DIR, 'github-app.pem');

export const setupGitAppSchema = z.object({
  app_id: z.string().regex(/^\d+$/, 'App ID must be numeric').describe('The GitHub App ID (numeric string)'),
  private_key_path: z.string().describe('Path to the GitHub App private key (.pem) file. Supports {{secret.NAME}} token. A live secret is accepted when it is the whole value and its token is the base64 of the PEM text: only its name is stored and the key is minted at each use. For a static secret, if the resolved value starts with -----BEGIN it is treated as PEM key content directly (no file needed). A copy stays on disk, also when the secret is kept in memory only (a local one stored without persist, or a temporary cloud secret).'),
  installation_id: z.number().describe('The GitHub App installation ID for your organization'),
});

export type SetupGitAppInput = z.infer<typeof setupGitAppSchema>;

export async function setupGitApp(input: SetupGitAppInput): Promise<string | { text: string; isError: true }> {
  // Resolve {{secret.NAME}} / legacy {{secure.NAME}} token in private_key_path if present
  let keyPath = input.private_key_path;
  let tempKeyPath: string | undefined;
  let legacyWarning: string | undefined;
  let fromCloud: CredentialMeta['cloud'];
  const [tokenMatch] = findSecretTokens(input.private_key_path);
  let liveKeySecret: string | undefined;
  let liveKey: string | undefined;
  if (tokenMatch && isLiveSecret(tokenMatch.name)) {
    // Resolved per use: only the NAME is saved and no key file is written.
    if (tokenMatch.raw !== input.private_key_path) {
      return toolRefusal(`[FAIL] '${tokenMatch.name}' is a live secret: in private_key_path it must be the whole value, {{secret.${tokenMatch.name}}} and nothing else, because only its name is stored. Nothing was changed.`);
    }
    try {
      liveKey = await mintLiveAppKey(tokenMatch.name);
    } catch (err: any) {
      return toolRefusal(`[FAIL] ${err.message} Nothing was changed.`);
    }
    liveKeySecret = tokenMatch.name;
    tryRememberGitSecretNames([tokenMatch.name], () => {});
    if (tokenMatch.legacy) legacyWarning = legacyTokenWarning([tokenMatch.name]);
  } else if (tokenMatch) {
    const entry = credentialResolve(tokenMatch.name, '*');
    if (!entry) return `❌ ${secretInstruction(tokenMatch.name)}`;
    if ('denied' in entry) return toolRefusal(`[FAIL] ${entry.denied}`);
    if ('expired' in entry) return `❌ ${entry.expired}`;
    if (tokenMatch.legacy) legacyWarning = legacyTokenWarning([tokenMatch.name]);
    // Records that this secret backs git (names only). Never fails the setup
    // and never logs (the cloud upload reports an unreadable list itself).
    // Not for a cloud secret: that one is no local secret to keep back.
    fromCloud = entry.meta.cloud;
    if (!fromCloud) tryRememberGitSecretNames([tokenMatch.name], () => {});
    const resolved = entry.plaintext;
    if (resolved.startsWith('-----BEGIN')) {
      tempKeyPath = path.join(os.tmpdir(), `apra-fleet-gitapp-${crypto.randomBytes(8).toString('hex')}.pem`);
      fs.writeFileSync(tempKeyPath, resolved, { mode: 0o600 });
      keyPath = tempKeyPath;
    } else if (fromCloud) {
      // Never tried as a path: an error about it would show the value.
      return toolRefusal(`[FAIL] Credential '${tokenMatch.name}' does not hold a private key in PEM form (it must start with -----BEGIN). Store the content of the key file, not its path, in the cloud console.`);
    } else {
      keyPath = resolved;
    }
  }

  try {
    // Validate and read private key
    let privateKey: string;
    try {
      privateKey = liveKey ?? loadPrivateKey(keyPath);
    } catch (err: any) {
      return `❌ ${err.message}`;
    }

    // Verify connectivity before storing anything
    let result: Awaited<ReturnType<typeof verifyAppConnectivity>>;
    try {
      result = await verifyAppConnectivity(input.app_id, privateKey, input.installation_id);
    } catch (err: any) {
      return `❌ GitHub API verification failed: ${err.message}`;
    }

    if (!result.ok) {
      return `❌ GitHub App verification failed: ${result.error}`;
    }

    // Copy PEM to fleet dir (a live secret's key is never written)
    if (!liveKeySecret) {
      if (!fs.existsSync(FLEET_DIR)) {
        fs.mkdirSync(FLEET_DIR, { recursive: true, mode: 0o700 });
      }
      fs.writeFileSync(STORED_KEY_PATH, privateKey + '\n', { mode: 0o600 });
      enforceOwnerOnly(STORED_KEY_PATH);
      noteCloudSecretCopy(fromCloud, 'github-app-key');
    }

    // Store config
    setGitHubApp({
      appId: input.app_id,
      privateKeyPath: liveKeySecret ? '' : STORED_KEY_PATH,
      ...(liveKeySecret ? { privateKeySecret: liveKeySecret } : {}),
      installationId: input.installation_id,
      createdAt: new Date().toISOString(),
    });

    return `✅ GitHub App configured successfully\n`
      + `  App: ${result.appName} (ID: ${input.app_id})\n`
      + `  Org: ${result.orgName}\n`
      + `  Installation: ${input.installation_id}\n`
      + (liveKeySecret ? `  Private key: minted from live secret ${liveKeySecret} at each use (not stored)` : `  Private key stored: ${STORED_KEY_PATH}`)
      + (legacyWarning ? `\n${legacyWarning}` : '');
  } finally {
    if (tempKeyPath) {
      try { fs.unlinkSync(tempKeyPath); } catch { /* best effort */ }
    }
  }
}
