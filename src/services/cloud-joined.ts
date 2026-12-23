/**
 * Whether this data dir has ever joined a cloud workspace, decided without
 * loading any cloud module (so it also works when one of them fails to load).
 *
 * `apra-fleet join` creates install-id before it contacts the cloud
 * (getOrCreateInstallId in cloud-device.ts), and nothing else creates it: the
 * cloud device sync that also reads it only runs on a joined device. A device
 * that never ran join therefore has no install-id, whatever else is in its
 * data dir (for example a credential file left by the retired hub flow).
 */
import fs from 'node:fs';
import path from 'node:path';
import { FLEET_DIR } from '../paths.js';

export const INSTALL_ID_PATH = path.join(FLEET_DIR, 'install-id');

/** True once `apra-fleet join` has run on this data dir. Never creates a file. */
export function deviceHasJoined(): boolean {
  try {
    return fs.existsSync(INSTALL_ID_PATH);
  } catch {
    return false;
  }
}
