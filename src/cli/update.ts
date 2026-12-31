import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { spawn } from 'node:child_process';
import { serverVersion } from '../version.js';
import { parseVersion, isNewer } from '../services/update-check.js';
import { FLEET_DIR } from '../paths.js';
import { readInstallConfig } from './config.js';
import { isSea, isNpmGlobalInstall, fleetSeGuardEnabled, currentFleetSeProbes } from './install.js';
import { selfInvocationLines, hasMemberInstallMarker } from './install-guard.js';
import { detectRunningFleetSe, fleetSeRefusalText, installFleetSeTarget, IGNORE_RUNNING_SPRINTS_FLAG } from './fleet-se-guard.js';
import { showPendingServiceNotice } from '../services/service-notice.js';
import { memberInstallArgs } from '../services/member-fleet-install.js';
import type { LlmProvider } from '../types.js';

/** Release installer published by ci.yml for each `process.platform/process.arch`. */
export const INSTALLER_ASSETS: Record<string, string> = {
  'linux/x64': 'apra-fleet-installer-linux-x64',
  'linux/arm64': 'apra-fleet-installer-linux-arm64',
  'darwin/arm64': 'apra-fleet-installer-darwin-arm64',
  'darwin/x64': 'apra-fleet-installer-darwin-x64',
  'win32/x64': 'apra-fleet-installer-win-x64.exe',
};

/** The installer asset for this host's OS AND CPU arch, or null when none is published. */
export function installerAssetName(platform: string, arch: string): string | null {
  return INSTALLER_ASSETS[`${platform}/${arch}`] ?? null;
}

export interface UpdateInstallGroup { llms: string[]; skill: string; workflowsMode: 'all' | 'none' }

/**
 * Recorded providers grouped by (skill, workflowsMode), in install-config
 * order, so one install run refreshes every provider of a group. The first
 * group holds the first recorded provider. No providers -> install defaults.
 * workflowsMode is optional for backward compatibility -- configs written
 * before the workflow subsystem existed lack it; default to 'all' so those
 * installs get workflows on the first update, same as a fresh install.
 */
export function groupProvidersForUpdate(
  providers: Record<string, { skill: string; workflowsMode?: 'all' | 'none' }>,
): UpdateInstallGroup[] {
  const groups: UpdateInstallGroup[] = [];
  for (const [llm, p] of Object.entries(providers)) {
    const workflowsMode = p.workflowsMode ?? 'all';
    const g = groups.find(x => x.skill === p.skill && x.workflowsMode === workflowsMode);
    if (g) g.llms.push(llm);
    else groups.push({ llms: [llm], skill: p.skill, workflowsMode });
  }
  return groups.length > 0 ? groups : [{ llms: ['claude'], skill: 'all', workflowsMode: 'all' }];
}

export async function runUpdate(): Promise<void> {
  // Guidance the previous (detached) install could not show.
  showPendingServiceNotice();
  if (!isSea()) {
    if (isNpmGlobalInstall()) {
      console.log('apra-fleet is installed via npm. To update, run:');
      console.log('  npm update -g @apralabs/apra-fleet');
      console.log('');
      console.log('After updating, re-install skills and hooks:');
      console.log(hasMemberInstallMarker() ? '  apra-fleet install --member --force' : '  apra-fleet install');
    } else {
      console.log('apra-fleet is running in dev mode. Pull the latest source and rebuild.');
    }
    return;
  }

  console.log(`Checking for updates...`);

  try {
    const controller = new AbortController();
    const tid = setTimeout(() => controller.abort(), 5000);
    let res: Response;
    try {
      res = await fetch('https://api.github.com/repos/Apra-Labs/apra-fleet/releases/latest', {
        signal: controller.signal,
        headers: { 'User-Agent': `apra-fleet/${serverVersion}` },
      });
    } finally {
      clearTimeout(tid);
    }

    if (!res.ok) {
      console.error(`Error: Could not check for updates (Status: ${res.status})`);
      return;
    }

    const data = await res.json() as { tag_name?: string, assets?: { name: string, browser_download_url: string }[] };
    const tagName = data.tag_name;
    if (!tagName || /-(alpha|beta|rc)\b/i.test(tagName)) {
      console.log('apra-fleet is up to date.');
      return;
    }

    const installed = serverVersion.split('_')[0];
    if (!isNewer(tagName, installed)) {
      console.log(`apra-fleet ${serverVersion} is up to date.`);
      return;
    }

    const assetName = installerAssetName(process.platform, process.arch);
    if (!assetName) {
      console.error(`Error: no apra-fleet installer is published for ${process.platform}/${process.arch} ` +
        `(published: ${Object.keys(INSTALLER_ASSETS).join(', ')}). Install from source instead.`);
      return;
    }
    const asset = data.assets?.find(a => a.name === assetName);

    if (!asset) {
      console.error(`Error: Could not find installer ${assetName} in release ${tagName}`);
      return;
    }

    console.log(`Updating to ${tagName} -- restarting...`);

    const tmpPath = path.join(os.tmpdir(), assetName);
    const downloadRes = await fetch(asset.browser_download_url);
    if (!downloadRes.body) throw new Error('Download failed: No response body');

    const fileStream = fs.createWriteStream(tmpPath);
    await downloadRes.body.pipeTo(new WritableStream({
      write(chunk) {
        fileStream.write(Buffer.from(chunk));
      }
    }));
    
    await new Promise((resolve, reject) => {
      fileStream.on('finish', () => resolve(undefined));
      fileStream.on('error', reject);
      fileStream.end();
    });

    if (process.platform !== 'win32') {
      fs.chmodSync(tmpPath, 0o755);
    }

    const config = readInstallConfig();
    const providers = Object.keys(config.providers);

    const configPath = path.join(FLEET_DIR, 'install-config.json');
    if (providers.length === 0) {
      console.warn(fs.existsSync(configPath)
        ? `Warning: Could not parse install-config.json, using defaults.`
        : `Warning: install-config.json missing, using defaults.`);
    }
    const [group, ...otherGroups] = groupProvidersForUpdate(config.providers);
    const targetLlm = group.llms[0];

    // --force so the spawned installer stops the running server before
    // replacing the binary; without it the running-process guard aborts.
    // --workflows threads the persisted workflowsMode back in so a prior
    // `--workflows none` choice survives an update instead of silently
    // reverting to the `all` default on re-install (apra-fleet-7pm.10).
    // Every recorded provider sharing the first provider's modes is refreshed
    // by the same run. Only one installer may run (it replaces the binary this
    // process runs from), so providers with other modes are named loudly with
    // the command that refreshes them.
    //
    // A fleet member host (member-install marker in the data dir) is upgraded
    // with a member install: a full install there would refuse
    // (E-MEMBER-HOST-FULL-INSTALL) -- invisibly, since it runs detached.
    const memberHost = hasMemberInstallMarker();
    const args = memberHost
      ? memberInstallArgs(targetLlm as LlmProvider)
      : ['install', '--force', ...group.llms.flatMap(l => ['--llm', l]), '--skill', group.skill, '--workflows', group.workflowsMode];
    if (memberHost) console.log('This host is a fleet member host: updating it with install --member --force.');
    // The detached installer refuses while fleet-sprint work is running, but
    // nobody would see it: refuse here, in the console, first.
    if (fleetSeGuardEnabled()) {
      let found: Awaited<ReturnType<typeof detectRunningFleetSe>> | null = null;
      // Scoped to the same target the spawned installer checks, so update
      // refuses exactly when that installer would.
      try { found = await detectRunningFleetSe(currentFleetSeProbes(), installFleetSeTarget()); } catch (err) {
        console.warn(`WARNING: could not check for a running fleet-sprint supervisor or sprint (${(err as Error).message}). If one is running, stop it before upgrading.`);
      }
      for (const w of found?.warnings ?? []) console.warn(`WARNING: ${w}`);
      if (found && (found.supervisor || found.sprints.length > 0)) {
        const lines = (exe: string, a: string[]) => selfInvocationLines({ platform: process.platform, execPath: exe, sea: true, args: a });
        console.error(fleetSeRefusalText(found, {
          platform: process.platform,
          rerunLines: lines(process.execPath, ['update']),
          ignoreLines: lines(tmpPath, [...args, IGNORE_RUNNING_SPRINTS_FLAG]),
        }));
        process.exitCode = 1;
        return;
      }
    }
    if (!memberHost) {
      for (const g of otherGroups) {
        const plural = g.llms.length > 1;
        console.warn(`WARNING: ${g.llms.join(', ')} ${plural ? 'were' : 'was'} installed with different --skill/--workflows modes and ${plural ? 'are' : 'is'} not refreshed by this update. Once it finishes, run:`);
        const refresh = ['install', '--force', ...g.llms.flatMap(l => ['--llm', l]), '--skill', g.skill, '--workflows', g.workflowsMode];
        for (const line of selfInvocationLines({ platform: process.platform, execPath: process.execPath, sea: true, args: refresh })) {
          console.warn(`  ${line}`);
        }
      }
    }
    const installer = spawn(tmpPath, args, { detached: true, stdio: 'ignore', windowsHide: true });
    installer.unref();
    // The installer runs detached with no console: anything it has to tell
    // the user about the service is shown by the next status/stop/update.
    console.log("The update is installing in the background. Run 'apra-fleet status' in a minute to check the service.");
    process.exit(0);

  } catch (e) {
    console.error(`Error: Update failed -- ${e instanceof Error ? e.message : String(e)}`);
  }
}
