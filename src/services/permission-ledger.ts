import path from 'node:path';
import os from 'node:os';
import { createHash } from 'node:crypto';

/**
 * The member's default compose_permissions ledger folder: used when a caller
 * gives no project_folder, so every grant reaches a ledger and survives a lost
 * config file. Must stay byte-identical to fleet-sprint's
 * permissionLedgerFolder (packages/apra-fleet-se/fleet-sprint/member-provisioning.mjs)
 * so a sprint's grants and an operator's grants land in one ledger; a parity
 * test pins it.
 *
 * The root is resolved at call time (APRA_FLEET_DATA_DIR, else
 * ~/.apra-fleet/data). The folder name keeps only [A-Za-z0-9_-] of the member
 * name (no dot or separator, so it cannot leave the root) plus a hash of the
 * raw name, so two names that sanitize alike still get distinct folders.
 */
export function defaultPermissionLedgerFolder(member: string, baseDir?: string): string | undefined {
  if (!member) return undefined;
  const root = baseDir || path.join(process.env.APRA_FLEET_DATA_DIR || path.join(os.homedir(), '.apra-fleet', 'data'), 'permission-ledgers');
  const raw = String(member);
  const safe = raw.replace(/[^A-Za-z0-9_-]/g, '_').slice(0, 64);
  const hash = createHash('sha256').update(raw).digest('hex').slice(0, 12);
  return path.join(root, `${safe}-${hash}`);
}
