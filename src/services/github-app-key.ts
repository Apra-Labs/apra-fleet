import { loadPrivateKey } from './github-app.js';
import { resolveCommandSecret } from './live-secret-cache.js';
import type { GitHubAppConfig } from '../types.js';

/** Fixed text: a live secret's token is never quoted. */
export const LIVE_KEY_NOT_PEM = (name: string) => `live secret ${name} did not return a base64-encoded PEM private key`;

/** Decode the token of a live secret (the base64 of the PEM text) or throw the fixed text. */
export function decodeLiveAppKey(name: string, token: string): string {
  const pem = Buffer.from(token, 'base64').toString('utf-8').trim();
  if (!pem.startsWith('-----BEGIN')) throw new Error(LIVE_KEY_NOT_PEM(name));
  return pem;
}

/** Mint the private key of a GitHub App kept in a live secret. The calling member is '*', as for the stored key. */
export async function mintLiveAppKey(name: string): Promise<string> {
  const entry = await resolveCommandSecret(name, '*');
  if (!entry) throw new Error(`E-SECRET-NOT-FOUND: the live secret ${name} that holds the GitHub App private key does not exist`);
  if ('denied' in entry) throw new Error(entry.denied);
  if ('expired' in entry) throw new Error(entry.expired);
  if ('failed' in entry) throw new Error(`E-LIVE-SECRET: ${entry.failed}`);
  return decodeLiveAppKey(name, entry.plaintext);
}

/** The private key of the configured GitHub App: minted when the config names a live secret, read from its file otherwise. */
export async function loadAppPrivateKey(app: Pick<GitHubAppConfig, 'privateKeyPath' | 'privateKeySecret'>): Promise<string> {
  if (app.privateKeySecret) return mintLiveAppKey(app.privateKeySecret);
  return loadPrivateKey(app.privateKeyPath);
}
