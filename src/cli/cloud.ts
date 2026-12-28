/**
 * `apra-fleet cloud`: the switch of the sync with the cloud workspace, and what
 * the owner of this computer allows the cloud console to do with members. See
 * src/services/cloud-member-settings.ts.
 */
import path from 'node:path';
import { checkMainFolder, gitAccountKey, readCloudMemberSettings, writeCloudMemberSettings } from '../services/cloud-member-settings.js';
import { cloudDeviceSyncSwitchOn, readDeviceSyncSwitch, refreshCloudConfig } from '../services/user-config.js';
import { readDeviceCredentials } from '../services/cloud-joined.js';

const USAGE = `Usage:
  apra-fleet cloud sync on|off|status
  apra-fleet cloud main-folder [<path> | --clear]
  apra-fleet cloud allow-git [<host>/<account> [--remove]]

  sync         The sync of this computer with its cloud workspace: secrets,
               members, repositories, backlog and sprints. apra-fleet join
               switches it on, unless it was switched off here.

What the cloud console may do with members on this computer. Both are set here
only, never from the cloud.

  main-folder  The folder in which the console may create members, each in a
               folder of its own directly below it. The folder must exist. It
               cannot be the home folder, the root of a drive or hold the data
               of apra-fleet. Without a path: shows it. --clear: the console can
               create no more members here; the members that are there stay.
  allow-git    Allows members of the console to work with the repositories of a
               git server and account, for example github.com/acme. Needed only
               when no other member on this computer works with that account.
               Without an account: lists them. --remove: takes one away.`;

export interface CloudCliDeps {
  out(line: string): void;
  err(line: string): void;
  /** Tells the cloud of a changed main folder, at once. Never throws. */
  tellCloud(): Promise<void>;
}

const realDeps: CloudCliDeps = {
  out: (l) => console.log(l),
  err: (l) => console.error(l),
  async tellCloud() {
    if (!cloudDeviceSyncSwitchOn()) return;
    try {
      const { realHeartbeatDeps, sendHeartbeatOnce } = await import('../services/cloud-device.js');
      // A device that is not joined sends nothing. Busy or idle is known by the running server only.
      await sendHeartbeatOnce({ ...realHeartbeatDeps(() => {}), collectMemberStatus: undefined, timeoutMs: 10_000 });
    } catch { /* the server's next heartbeat has it */ }
  },
};

/** Returns the exit code. */
export async function runCloud(args: string[], deps: CloudCliDeps = realDeps): Promise<number> {
  const [group, ...rest] = args;
  if (group === undefined || args.includes('--help') || args.includes('-h')) { deps.out(USAGE); return 0; }
  const fail = (msg: string): number => { deps.err(msg); return 1; };
  const flags = rest.filter((a) => a.startsWith('--'));
  const values = rest.filter((a) => !a.startsWith('--'));
  const settings = readCloudMemberSettings();
  try {
    if (group === 'sync' && rest.length === 1 && ['on', 'off', 'status'].includes(rest[0])) {
      const was = readDeviceSyncSwitch();
      const joined = readDeviceCredentials() !== null;
      if (rest[0] === 'status') {
        deps.out(`Sync with the cloud: ${was === 'on' ? 'on' : was === 'unclear' ? 'not readable (cloud.deviceSync in config.json is damaged or neither true nor false), so it counts as off' : 'off'}`);
        deps.out(joined ? 'This computer is joined to a workspace.' : 'This computer is not joined to a workspace, so nothing is sent or received.');
        return 0;
      }
      if (rest[0] === 'on') {
        if (was !== 'on') writeCloudMemberSettings({ deviceSync: true });
        refreshCloudConfig();
        deps.out('Sync with the cloud: on');
        deps.out(joined ? 'A running apra-fleet server starts it by itself, without a restart: usually within about 2 minutes, after failed tries within 30.' : 'It starts once this computer is joined to a workspace (apra-fleet join).');
        if (was !== 'on') await deps.tellCloud();
        return 0;
      }
      if (was !== 'off') writeCloudMemberSettings({ deviceSync: false });
      deps.out('Sync with the cloud: off');
      if (joined) deps.out('A running apra-fleet server uploads nothing more: no secret, member, repository, backlog or sprint. The secrets of the workspace stay in use, and sprint and member orders from the console are still carried out and reported, until: apra-fleet restart   (sprints are running: do this after they end)\nThe restart also deletes the cloud secrets on this computer and the git sign-ins made from them. Secrets that moved to the workspace do not come back.');
      return 0;
    }
    if (group === 'main-folder' && values.length + flags.length <= 1 && flags.every((f) => f === '--clear')) {
      if (rest.length === 0) { deps.out(settings.mainFolder ?? 'No main folder is set. Set it with: apra-fleet cloud main-folder <path>'); return 0; }
      if (flags.length) {
        writeCloudMemberSettings({ mainFolder: null });
        deps.out('The main folder is not set any more. The members that are in it stay.');
      } else {
        const checked = checkMainFolder(path.resolve(values[0]));
        if (!checked.ok) return fail(`${path.resolve(values[0])} cannot be the main folder: ${checked.why}.`);
        writeCloudMemberSettings({ mainFolder: checked.folder });
        deps.out(`Main folder: ${checked.folder}`);
        if (!cloudDeviceSyncSwitchOn()) deps.out('The sync with the cloud is off on this computer (apra-fleet cloud sync on), so the console cannot create members here yet.');
      }
      await deps.tellCloud();
      return 0;
    }
    if (group === 'allow-git' && values.length <= 1 && flags.length <= values.length && flags.every((f) => f === '--remove')) {
      if (values.length === 0) { deps.out(settings.allowedGit.length ? settings.allowedGit.join('\n') : 'No git account is allowed by itself. Allow one with: apra-fleet cloud allow-git <host>/<account>'); return 0; }
      const key = gitAccountKey(values[0]);
      if (!key) return fail(`"${values[0]}" is not <host>/<account>, for example github.com/acme.`);
      const others = settings.allowedGit.filter((a) => a !== key);
      writeCloudMemberSettings({ allowedGit: flags.length ? others : [...others, key] });
      deps.out(flags.length ? `No longer allowed by itself: ${key}` : `Allowed: ${key}`);
      return 0;
    }
  } catch (err: any) {
    return fail(err?.message ?? String(err));
  }
  return fail(USAGE);
}
