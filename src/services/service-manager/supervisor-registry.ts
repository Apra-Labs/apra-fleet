/**
 * The recorded list of per-project supervisor service registrations:
 * <data dir>/supervisor-services.json, written atomically and owner-only.
 *
 * It is the persisted contract between supervisor-service.ts (register /
 * unregister / query), uninstall cleanup (which forgets what it removed) and
 * later installs: one record per project (beads directory), one instance id
 * per record, and no two records on the same port.
 *
 * Kept in its own small module so uninstall cleanup can read and update it
 * without loading the per-OS service definition builders.
 */
import fs from 'node:fs';
import path from 'node:path';
import { FLEET_DIR } from '../../paths.js';
import { writeOwnerOnlyFileAtomicStrict } from '../../cli/config.js';
import { isSupervisorInstanceId } from './supervisor-names.js';

export const SUPERVISOR_REGISTRY_FILE = 'supervisor-services.json';

export interface SupervisorServiceRecord {
  /** Resolved absolute project directory (realpath, not case-folded). */
  beadsDir: string;
  /** Per-project instance id (supervisor-names.ts). */
  instance: string;
  /** Port the supervisor is registered to listen on. */
  port: number;
  /** ISO time of the first registration. */
  createdAt: string;
  /** Absolute Node and bd the definition runs with (supervisor-toolchain.ts). */
  nodePath?: string;
  bdPath?: string;
}

interface RegistryFile {
  version: 1;
  services: SupervisorServiceRecord[];
}

export function supervisorRegistryPath(dataDir: string = FLEET_DIR): string {
  return path.join(dataDir, SUPERVISOR_REGISTRY_FILE);
}

function isRecord(x: unknown): x is SupervisorServiceRecord {
  const r = x as Partial<SupervisorServiceRecord> | null;
  return !!r && typeof r.beadsDir === 'string' && typeof r.instance === 'string' && isSupervisorInstanceId(r.instance)
    && typeof r.port === 'number' && Number.isInteger(r.port) && r.port > 0 && r.port < 65536
    && typeof r.createdAt === 'string'
    && [r.nodePath, r.bdPath].every(p => p === undefined || typeof p === 'string');
}

/**
 * The recorded registrations. A missing file is an empty list; an unreadable
 * or malformed file is also read as empty (entries that do not validate are
 * dropped), so a damaged record never blocks uninstall cleanup.
 */
export function readSupervisorRegistry(dataDir: string = FLEET_DIR): SupervisorServiceRecord[] {
  let text: string;
  try {
    const raw = fs.readFileSync(supervisorRegistryPath(dataDir), 'utf8');
    text = typeof raw === 'string' ? raw : String(raw ?? '');
  } catch {
    return [];
  }
  try {
    const parsed = JSON.parse(text) as Partial<RegistryFile> | null;
    return Array.isArray(parsed?.services) ? parsed!.services.filter(isRecord) : [];
  } catch {
    return [];
  }
}

/** Replace the recorded list (atomic, owner-only). */
export function writeSupervisorRegistry(records: SupervisorServiceRecord[], dataDir: string = FLEET_DIR): void {
  fs.mkdirSync(dataDir, { recursive: true });
  const body: RegistryFile = { version: 1, services: records };
  writeOwnerOnlyFileAtomicStrict(supervisorRegistryPath(dataDir), JSON.stringify(body, null, 2) + '\n');
}

/** Drop the record of `instance`; writes only when there was one. Returns whether it was recorded. */
export function forgetSupervisorRecord(instance: string, dataDir: string = FLEET_DIR): boolean {
  const records = readSupervisorRegistry(dataDir);
  const kept = records.filter(r => r.instance !== instance);
  if (kept.length === records.length) return false;
  writeSupervisorRegistry(kept, dataDir);
  return true;
}
