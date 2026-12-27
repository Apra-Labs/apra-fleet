/**
 * Taking away the git sign-ins made from cloud secrets when fleet is about to
 * lose sight of where their files are: remove_member, and update_member to
 * another computer or account. Loads no cloud module.
 */
import type { Agent } from '../types.js';
import { getOsCommands } from '../os/index.js';
import { GIT_HELPER_GONE, GIT_HELPER_NO_PASSWORD, GIT_HELPER_SHA256, GIT_HELPER_THERE, gitCredentialHelperStem } from '../os/os-commands.js';
import { getAgentOS, getAgentShell } from '../utils/agent-helpers.js';
import { decryptPassword } from '../utils/crypto.js';
import { getAgent } from './registry.js';
import { getStrategy } from './strategy.js';
import { changeVcsRecord, forgetVcsCredential } from './vcs-credential-record.js';
import { removeCloudSignInFile } from './vcs-credential-revoke.js';
import { asPersonsVcsChange } from './vcs-sign-in-guard.js';
import { cancelCredentialCleanup } from './credential-cleanup.js';

/**
 * Takes away the git sign-ins made from cloud secrets, on a local member too:
 * with the record goes the only thing that knows of their files. Of a sign-in
 * that may hold a cloud value (a deploy over it broke off) the file goes only
 * when it does hold it. No other sign-in is touched. Returns the ones that are
 * still there: label -> text. `onlyIfThere`: only these labels, and this may be
 * another computer, so a file that is not there was not removed (its name has
 * the member's id in it).
 */
export async function takeAwayCloudSignIns(agent: Agent, reachable: boolean, onlyIfThere?: Map<string, string>): Promise<Map<string, string>> {
  const left = new Map<string, string>();
  const suffix = getAgentOS(agent) === 'windows' ? '.bat' : '';
  for (const [label, rec] of Object.entries(getAgent(agent.id)?.vcsCredentials ?? {})) {
    const from = rec.cloudSecret ?? rec.unsettled?.cloudSecret;
    if (!from || (onlyIfThere && !onlyIfThere.has(label))) continue;
    let gone = false;
    if (reachable) {
      try {
        gone = await asPersonsVcsChange(agent.id, label, async () => {
          const cmds = getOsCommands(getAgentOS(agent), getAgentShell(agent));
          const strategy = getStrategy(agent);
          const exec = async (cmd: string): Promise<string> => {
            const r = await strategy.execCommand(cmd, 15000);
            if (r.code !== 0) throw new Error(r.stderr?.includes(GIT_HELPER_NO_PASSWORD) ? GIT_HELPER_NO_PASSWORD : 'the command failed on the member');
            return r.stdout;
          };
          if (onlyIfThere && !(await exec(cmds.gitCredentialHelperCheck(label, agent.id))).includes(GIT_HELPER_THERE)) return false;
          if (rec.unsettled) {
            // A file that gives no password does not hold the value.
            const out = await exec(cmds.gitCredentialHelperDigest(label, agent.id)).catch((e: Error) => { if (e.message !== GIT_HELPER_NO_PASSWORD) throw e; return GIT_HELPER_SHA256; });
            if (!out.includes(GIT_HELPER_SHA256 + decryptPassword(rec.unsettled.digest))) return out.includes(GIT_HELPER_SHA256) || out.includes(GIT_HELPER_GONE);
          }
          if (!await removeCloudSignInFile(agent, { provider: rec.provider, label, scopeUrl: rec.scopeUrl, memberScoped: true }, cmds, exec)) return false;
          // Within the guard: no new value is written after this.
          forgetVcsCredential(agent.id, label);
          return true;
        });
      } catch { /* still there, as far as known */ }
    }
    if (!gone) left.set(label, `"${label}" (${rec.cloudSecret ? '' : 'perhaps from '}cloud secret ${from.name}, file ${gitCredentialHelperStem(label, agent.id)}${suffix})`);
  }
  return left;
}

/**
 * Before a member is pointed at another computer or account: its sign-ins from
 * cloud secrets are taken off the old one, and their records dropped either
 * way, so that nothing is later looked for, or called removed, on the new one.
 * What could not be removed there is looked for at the new address: it can be
 * the same computer. Returns what to tell the person.
 */
export async function cloudSignInsBeforeMove(agent: Agent, moved: Agent): Promise<string[]> {
  const labels = Object.entries(getAgent(agent.id)?.vcsCredentials ?? {}).filter(([, r]) => r.cloudSecret || r.unsettled);
  if (labels.length === 0) return [];
  const reachable = async (a: Agent): Promise<boolean> => { try { return (await getStrategy(a).testConnection()).ok; } catch { return false; } };
  const oldAnswers = await reachable(agent);
  const first = await takeAwayCloudSignIns(agent, oldAnswers);
  const left = first.size > 0 && await reachable(moved) ? await takeAwayCloudSignIns(moved, true, first) : first;
  for (const [label] of labels) {
    changeVcsRecord(agent.id, label, (r) => { const { unsettled: _note, ...rest } = r; return r.cloudSecret ? null : rest; });
    if (!getAgent(agent.id)?.vcsCredentials?.[label]) cancelCredentialCleanup(agent.id, label);
  }
  const was = `${agent.username ?? 'the old user'} on ${agent.host ?? 'the old host'}`;
  const out: string[] = [];
  const cloud = labels.filter(([, r]) => r.cloudSecret).map(([l]) => `"${l}"`);
  if (cloud.length > 0) out.push(`The git sign-ins made from cloud secrets do not move with the member: ${cloud.join(', ')}. Run provision_vcs_auth for it again.`);
  const there = [...first].filter(([l]) => !left.has(l)).map(([, text]) => text);
  if (!oldAnswers && there.length > 0) out.push(`Git sign-ins made from cloud secrets were taken away at the new address, because ${was} did not answer: ${there.join(', ')}. If that is another computer, these files may still be there: delete them by hand, or replace the tokens.`);
  if (left.size > 0) out.push(`Git sign-ins made from cloud secrets could not be removed from ${was}, and nothing removes them later: ${[...left.values()].join(', ')}. Delete these files in the home folder of that user by hand, or replace the tokens.`);
  return out;
}
