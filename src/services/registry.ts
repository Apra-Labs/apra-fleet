import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import type { Agent, FleetMcpStatus, FleetRegistry } from '../types.js';
import { encryptPassword } from '../utils/crypto.js';
import { secretStored } from '../utils/secret-stored.js';
import { enforceOwnerOnly } from '../utils/file-permissions.js';
import { FLEET_DIR } from '../paths.js';
import { assignIcon } from './icons.js';
import { writeOwnerOnlyFileAtomicStrict } from '../cli/config.js';

const LEGACY_FLEET_DIR = path.join(os.homedir(), '.claude-fleet');
const REGISTRY_PATH = path.join(FLEET_DIR, 'registry.json');
const KEYS_DIR = path.join(FLEET_DIR, 'keys');

function ensureFleetDir(): void {
  if (!fs.existsSync(FLEET_DIR)) {
    fs.mkdirSync(FLEET_DIR, { recursive: true, mode: 0o700 });
  }
  if (!fs.existsSync(KEYS_DIR)) {
    fs.mkdirSync(KEYS_DIR, { recursive: true, mode: 0o700 });
  }
}


function migrateFromLegacyDir(): void {
  if (fs.existsSync(LEGACY_FLEET_DIR) && !fs.existsSync(FLEET_DIR)) {
    fs.mkdirSync(FLEET_DIR, { recursive: true, mode: 0o700 });
    const entries = fs.readdirSync(LEGACY_FLEET_DIR, { withFileTypes: true });
    for (const entry of entries) {
      const src = path.join(LEGACY_FLEET_DIR, entry.name);
      const dst = path.join(FLEET_DIR, entry.name);
      if (entry.isDirectory()) {
        fs.cpSync(src, dst, { recursive: true });
      } else {
        fs.copyFileSync(src, dst);
      }
    }
    // Fix stored paths that reference the old directory
    const regPath = path.join(FLEET_DIR, 'registry.json');
    if (fs.existsSync(regPath)) {
      const reg = JSON.parse(fs.readFileSync(regPath, 'utf-8')) as FleetRegistry;
      for (const agent of reg.agents) {
        for (const key of Object.keys(agent) as (keyof Agent)[]) {
          const val = agent[key];
          if (typeof val === 'string' && val.includes(LEGACY_FLEET_DIR)) {
            (agent as any)[key] = val.replace(LEGACY_FLEET_DIR, FLEET_DIR);
          }
        }
      }
      writeOwnerOnlyFileAtomicStrict(regPath, JSON.stringify(reg, null, 2));
    }
    process.stderr.write('Migrated data from ~/.claude-fleet/ to ~/.apra-fleet/data/\n');
  }
}

function loadRegistry(): FleetRegistry {
  migrateFromLegacyDir();
  ensureFleetDir();
  if (!fs.existsSync(REGISTRY_PATH)) {
    const empty: FleetRegistry = { version: '1.0', agents: [] };
    writeOwnerOnlyFileAtomicStrict(REGISTRY_PATH, JSON.stringify(empty, null, 2));
    enforceOwnerOnly(REGISTRY_PATH);
    return empty;
  }
  const raw = fs.readFileSync(REGISTRY_PATH, 'utf-8');
  const registry = JSON.parse(raw) as FleetRegistry;

  // Backfill icons for legacy registries where agents lack icons.
  // This only triggers a write when at least one agent is missing an icon,
  // which naturally means it runs once (on first load after migration) and
  // becomes a no-op on subsequent loads since all agents will have icons.
  let needsSave = false;
  const usedIcons = registry.agents.map(a => a.icon).filter(Boolean) as string[];
  for (const agent of registry.agents) {
    if (!agent.icon) {
      agent.icon = assignIcon(usedIcons);
      usedIcons.push(agent.icon);
      needsSave = true;
    }
  }
  if (needsSave) saveRegistry(registry);

  return registry;
}

function saveRegistry(registry: FleetRegistry): void {
  ensureFleetDir();
  writeOwnerOnlyFileAtomicStrict(REGISTRY_PATH, JSON.stringify(registry, null, 2));
  enforceOwnerOnly(REGISTRY_PATH);
}

export function getAllAgents(): Agent[] {
  return loadRegistry().agents;
}

/**
 * The members as the registry file has them, without creating or changing any
 * file: [] when there is no registry. Throws when it can not be read.
 */
export function peekAgents(): Agent[] {
  if (!fs.existsSync(REGISTRY_PATH)) return [];
  return (JSON.parse(fs.readFileSync(REGISTRY_PATH, 'utf-8')) as FleetRegistry).agents;
}

export function getAgent(id: string): Agent | undefined {
  return loadRegistry().agents.find(a => a.id === id);
}

export function findAgentByName(name: string): Agent | undefined {
  return loadRegistry().agents.find(
    a => a.friendlyName.toLowerCase() === name.toLowerCase()
  );
}

export function addAgent(agent: Agent): void {
  const registry = loadRegistry();
  registry.agents.push(agent);
  saveRegistry(registry);
  secretStored();
}

const SECRET_FIELDS = ['encryptedPassword', 'encryptedEnvVars', 'encryptedMemberMcpSecret'] as const;

export function updateAgent(id: string, updates: Partial<Agent>): Agent | undefined {
  const registry = loadRegistry();
  const idx = registry.agents.findIndex(a => a.id === id);
  if (idx === -1) return undefined;
  const before = registry.agents[idx];
  registry.agents[idx] = { ...before, ...updates };
  saveRegistry(registry);
  if (SECRET_FIELDS.some((k) => JSON.stringify(before[k]) !== JSON.stringify(registry.agents[idx][k]))) secretStored();
  return registry.agents[idx];
}

/** Record the latest fleetMcp observation for a member (overwrites; never sticky),
 *  except that the CURRENT fleetInstalledAt stamp is carried forward unless the
 *  new status sets its own -- it is the only signal this fleet installed the
 *  member, and observation-only writers (compose errors) must not drop it. */
export function recordFleetMcpStatus(id: string, status: FleetMcpStatus): Agent | undefined {
  const stamp = status.fleetInstalledAt ?? getAgent(id)?.fleetMcp?.fleetInstalledAt;
  const fleetMcp = stamp ? { ...status, fleetInstalledAt: stamp } : status;
  // The member's MCP port is persisted only from a probe that resolved it: a
  // probe that failed before reading the member's install keeps the recorded
  // port (falling back to the default there would point sessions at whatever
  // else listens on it).
  if (status.portSource === 'marker' && status.port !== undefined) return updateAgent(id, { fleetMcp, memberMcpPort: status.port });
  if (status.portSource === 'default') return updateAgent(id, { fleetMcp, memberMcpPort: undefined });
  return updateAgent(id, { fleetMcp });
}

export function removeAgent(id: string): boolean {
  const registry = loadRegistry();
  const before = registry.agents.length;
  registry.agents = registry.agents.filter(a => a.id !== id);
  if (registry.agents.length === before) return false;
  saveRegistry(registry);
  return true;
}

export function getKeysDir(): string {
  ensureFleetDir();
  return KEYS_DIR;
}

/**
 * Normalize a folder path for comparison: resolve, strip trailing slashes,
 * and lowercase on Windows (case-insensitive filesystem).
 */
function normalizeFolderPath(folder: string): string {
  let normalized = path.resolve(folder);
  // Strip trailing slashes (but keep root "/" or "C:\")
  normalized = normalized.replace(/[\\/]+$/, '') || normalized;
  // Case-insensitive comparison on Windows
  if (process.platform === 'win32') {
    normalized = normalized.toLowerCase();
  }
  return normalized;
}

/**
 * Check if another agent already uses the same folder on the same device.
 * - Local agents: match any existing local agent with the same normalized folder.
 * - Remote agents: match any existing remote agent with the same host + port + normalized folder.
 * - Relay agents: no check -- the folder is a path on the RELAYED machine,
 *   not this machine's own filesystem, so there's no local duplicate-folder
 *   concept to enforce here (apra-fleet-jfn).
 * - When `llmProvider` is given, a folder may hold at most one LLM member and
 *   at most one LLM-less (llm_provider 'none') member: only members of the
 *   SAME kind clash. The rule exists so two agents never edit one checkout;
 *   an LLM-less command executor (e.g. a supervisor's backlog member running
 *   bd) is not an agent. Omitting `llmProvider` keeps the strict any-member
 *   check.
 * Returns true if a duplicate exists.
 */
export function hasDuplicateFolder(
  agentType: 'local' | 'remote' | 'relay',
  folder: string,
  host?: string,
  port?: number,
  excludeId?: string,
  llmProvider?: string,
): boolean {
  const agents = getAllAgents();
  const normalizedFolder = normalizeFolderPath(folder);
  const isLlmLess = (p: string | undefined) => (p ?? 'claude') === 'none';

  for (const agent of agents) {
    if (excludeId && agent.id === excludeId) continue;

    const agentFolder = normalizeFolderPath(agent.workFolder);
    if (agentFolder !== normalizedFolder) continue;
    if (llmProvider !== undefined && isLlmLess(llmProvider) !== isLlmLess(agent.llmProvider)) continue;

    if (agentType === 'local' && agent.agentType === 'local') {
      return true;
    }
    if (agentType === 'remote' && agent.agentType === 'remote' && agent.host === host && agent.port === port) {
      return true;
    }
  }

  return false;
}
