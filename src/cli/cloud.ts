/**
 * `apra-fleet cloud`: what the owner of this computer allows the cloud console
 * to do with members. See src/services/cloud-member-settings.ts.
 */
import path from 'node:path';
import { checkMainFolder, gitAccountKey, readCloudMemberSettings, writeCloudMemberSettings } from '../services/cloud-member-settings.js';
import { cloudDeviceSyncSwitchOn } from '../services/user-config.js';

const USAGE = `Usage:
  apra-fleet cloud main-folder [<path> | --clear]
  apra-fleet cloud allow-git [<host>/<account> [--remove]]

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
        if (!cloudDeviceSyncSwitchOn()) deps.out('The sync with the cloud is off on this computer (cloud.deviceSync), so the console cannot create members here yet.');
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
