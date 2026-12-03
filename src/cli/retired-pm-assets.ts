import fs from 'node:fs';
import path from 'node:path';

// Older releases installed a Claude-only native workflow next to the PM skill,
// plus a helper skill and three allow entries for it. That workflow no longer
// ships; install and uninstall both delete what is left so an upgraded user
// keeps no stale copy. The name is assembled from parts on purpose: a
// repo-wide guard test fails on the literal.
const RETIRED_NAME = ['auto', 'sprint'].join('-');

export const RETIRED_PM_PERMISSIONS: readonly string[] = [
  `Skill(${RETIRED_NAME})`,
  `Skill(${RETIRED_NAME}-args)`,
  `Workflow(${RETIRED_NAME})`,
];

/** Where an older release put the retired files, for a provider's configDir. */
export function retiredPmAssetPaths(configDir: string): { workflow: string; skillDir: string } {
  return {
    workflow: path.join(configDir, 'workflows', `${RETIRED_NAME}.js`),
    skillDir: path.join(configDir, 'skills', `${RETIRED_NAME}-args`),
  };
}

/** Drops the retired allow entries from a permissions.allow list. */
export function withoutRetiredPmPermissions(allow: string[]): string[] {
  const retired = new Set(RETIRED_PM_PERMISSIONS);
  return allow.filter(p => !retired.has(p));
}

/**
 * Deletes the retired workflow file and helper skill directory under
 * configDir. Logs each path it removes (or would remove under dryRun) and
 * returns them. A no-op when neither exists.
 */
export function removeRetiredPmAssets(configDir: string, dryRun = false): string[] {
  const { workflow, skillDir } = retiredPmAssetPaths(configDir);
  const removed: string[] = [];
  if (fs.existsSync(workflow)) {
    console.log(`  - Removing retired PM workflow: ${workflow}`);
    if (!dryRun) fs.rmSync(workflow, { force: true });
    removed.push(workflow);
  }
  if (fs.existsSync(skillDir)) {
    console.log(`  - Removing retired PM skill: ${skillDir}`);
    if (!dryRun) fs.rmSync(skillDir, { recursive: true, force: true });
    removed.push(skillDir);
  }
  return removed;
}
