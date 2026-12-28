/**
 * What this computer does for a member order (cloud contract "Member
 * orders"): the checks, and each step by itself. In what order, what is
 * written down before it and what is told to the cloud is decided in
 * cloud-member-orders.ts.
 *
 *  - Only below the main folder that the owner set on this computer.
 *  - A member that an order made is known by the mark in its registry entry
 *    (Agent.cloudOrder), never by its link to the cloud alone.
 *  - Messages name folders of this computer, never a secret, a login or the
 *    output of a command.
 */
import fs from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import path from 'node:path';
import { checkPinnedVersion } from '../cli/version-pin.js';
import { BEADS_VERSION } from '../cli/beads-pin.js';
import { cutLineEnd, signInValueProblem } from '../os/git-sign-in-value.js';
import { getOsCommands } from '../os/index.js';
import { getProvider } from '../providers/index.js';
import { composePermissions } from '../tools/compose-permissions.js';
import { registerMember, registerMemberSchema } from '../tools/register-member.js';
import { removeMember } from '../tools/remove-member.js';
import type { Agent, CloudSignIn } from '../types.js';
import { getAgentOS, getAgentShell } from '../utils/agent-helpers.js';
import { BEADS_COMMANDS, beadsMemberRunner } from './cloud-beads-sync.js';
import { createCloneUseCheck, type CloneUse } from './cloud-clone-use.js';
import { repositoryKey } from './cloud-device-upload.js';
import { deleteFolder, folderId, heldOpen, lookAt, moveFolder, overlaps, resolved, stillBelow } from './cloud-member-folder.js';
import { createMemberGit, type GitSignIn, type GitTrouble, type MemberGit } from './cloud-member-git.js';
import type { AddMemberArgs } from './cloud-member-order-args.js';
import type { FolderId } from './cloud-member-order-log.js';
import { checkMainFolder, isWithin, pathKey, readCloudMemberSettings, type CloudMemberSettings } from './cloud-member-settings.js';
import { reason, type Reason } from './cloud-order-reasons.js';
import { cloudSignInsChanged } from './cloud-secret-gate.js';
import { remoteKey } from './cloud-sprint-sync.js';
import { inFlightAgents } from './in-flight-agents.js';
import { probeLlmAuthStatus } from './llm-auth-label.js';
import { ownWork } from './member-busy.js';
import { getAgent, getAllAgents } from './registry.js';
import { readMemberStatus } from './statusline.js';
import { getStrategy } from './strategy.js';
import { takeAwayCloudSignIns } from './vcs-cloud-sign-in-removal.js';
import { recordVcsCredential } from './vcs-credential-record.js';
import { vcsGitEnvPrefix } from './vcs-git-env.js';
import { TOKEN_USERNAMES, gitHostOf, signInFile, writeLocalSignIn } from './vcs-local-sign-in.js';
import { asPersonsVcsChange } from './vcs-sign-in-guard.js';

/** The present join of this device. */
export interface MemberJoin { workspaceId: string; deviceId: string; joinedAt: number }

/** The value of the order's secret, and what a sign-in made from it is recorded with. */
export interface OrderSecret { value: string; from: CloudSignIn }

/** made: by an order of this join. own: on this device already, by another way. */
export type Standing = { kind: 'made' | 'own'; agent: Agent } | { kind: 'none' };

export interface Checked {
  /** What is wrong and stays wrong without a person. */
  findings: Reason[];
  /** What passes by itself. */
  waiting?: Reason;
  notes: string[];
  /** The full folder of the member, and what is there now. */
  folder?: string;
  place?: 'free' | 'empty' | 'reuse' | 'made';
}

export interface MemberDeviceDeps {
  log(msg: string): void;
  git?: MemberGit;
  settings?(): CloudMemberSettings;
  cloneUse?(agent: Agent): Promise<CloneUse>;
  /** Tests: the provider's web host in another place. */
  hostOf?(provider: 'github' | 'bitbucket' | 'azure-devops'): string;
  /** The backlog commands in a folder (tests: without bd). */
  beads?(agent: Agent, command: string, timeoutMs: number): Promise<{ code: number; stdout: string }>;
}

/** Less than this is not enough for any checkout. */
const MIN_FREE_BYTES = 1024 ** 3;
const SHORT_MS = 120_000;
const LONG_MS = 600_000;
const BEADS_REMOTES = 'bd dolt remote list --json';

const TROUBLE: Readonly<Record<GitTrouble, string>> = {
  aborted: 'checkout_failed', unreachable: 'server_unreachable', moved: 'repository_moved', unreadable: 'repository_unreadable', 'no-space': 'disk_space', other: 'checkout_failed',
};

export type MemberDevice = ReturnType<typeof createMemberDevice>;

export function createMemberDevice(deps: MemberDeviceDeps) {
  const git = deps.git ?? createMemberGit();
  const settings = deps.settings ?? (() => readCloudMemberSettings());
  const cloneUse = deps.cloneUse ?? createCloneUseCheck();
  const hostOf = deps.hostOf ?? gitHostOf;
  // The member's own sign-in, as in every command of the member.
  const run = deps.beads ?? beadsMemberRunner((agent) => (cmd, ms, max) => getStrategy(agent).execCommand(vcsGitEnvPrefix(agent) + cmd, ms, max));
  // As it is registered now: the sign-in is written after the member was read.
  const beads: NonNullable<MemberDeviceDeps['beads']> = (agent, cmd, ms) => run(getAgent(agent.id) ?? agent, cmd, ms);

  const os = (): NonNullable<Agent['os']> => (process.platform === 'win32' ? 'windows' : process.platform === 'darwin' ? 'macos' : 'linux');
  /** A folder of this computer that no member has (yet), for what is asked in it. */
  const nobody = (workFolder: string, shell?: Agent['shell']): Agent => ({ id: '', friendlyName: '', agentType: 'local', workFolder, createdAt: '', os: os(), ...(shell ? { shell } : {}) }) as Agent;

  function find(memberId: string, join: MemberJoin): Standing {
    const here = getAllAgents();
    const marked = here.find((a) => a.cloudOrder?.memberId === memberId && a.cloudOrder.workspaceId === join.workspaceId && a.cloudOrder.deviceId === join.deviceId);
    // The mark of an earlier join: registered on the device, as far as this join knows.
    if (marked) return { kind: marked.cloudOrder!.joinedAt === join.joinedAt ? 'made' : 'own', agent: marked };
    const linked = here.find((a) => a.cloudMember?.id === memberId && a.cloudMember.deviceId === join.deviceId);
    return linked ? { kind: 'own', agent: linked } : { kind: 'none' };
  }

  const busy = (id: string): boolean => inFlightAgents.has(id) || ownWork(id) === 'busy' || readMemberStatus(id).startsWith('busy');

  function mainFolder(): { ok: true; folder: string } | { ok: false; why: Reason } {
    const set = settings().mainFolder;
    if (set === undefined) return { ok: false, why: reason('main_folder_not_set', 'the main folder for members is not set on this device; run there: apra-fleet cloud main-folder <path>') };
    const m = checkMainFolder(set);
    return m.ok ? m : { ok: false, why: reason('main_folder_unusable', `the main folder ${set} cannot be used: ${m.why}`) };
  }

  const othersAt = (folder: string, except: string | undefined): Agent | undefined => getAllAgents()
    .find((a) => a.agentType === 'local' && a.id !== except && (a.workFolder.toLowerCase() === folder.toLowerCase() || pathKey(resolved(a.workFolder)) === pathKey(folder)));

  /** A backlog database, as bd keeps it. The files of .beads that belong to the repository are none. */
  const hasBacklog = (folder: string): boolean => {
    try { return fs.readdirSync(path.join(folder, '.beads')).some((n) => n === 'dolt' || n === 'embeddeddolt' || n === 'proxieddolt' || n.endsWith('.db')); } catch { return false; }
  };
  const json = (text: string, open: '{' | '['): any => { const i = text.indexOf(open); try { return i < 0 ? null : JSON.parse(text.slice(i)); } catch { return null; } };

  /** Whether the backlog in the folder is the one of the order. */
  async function isBacklogOf(agent: Agent, args: AddMemberArgs): Promise<boolean> {
    const p = await beads(agent, BEADS_COMMANDS.prefix, SHORT_MS);
    if (p.code !== 0 || json(p.stdout, '{')?.value !== args.backlog?.prefix) return false;
    const r = await beads(agent, BEADS_REMOTES, SHORT_MS);
    const remotes = r.code === 0 ? json(r.stdout, '[') : null;
    return Array.isArray(remotes) && remotes.length > 0 && remotes.every((x) => typeof x?.url === 'string' && remoteKey(x.url) === repositoryKey(args.repository.url));
  }

  /** What speaks against using the checkout that is there. */
  async function againstReuse(at: string, args: AddMemberArgs): Promise<Reason[]> {
    const origin = await git.origin(at);
    if (origin === null) return [reason('folder_not_empty', `something is in the folder ${at} that is no checkout; choose another folder or empty it`)];
    if (repositoryKey(origin) !== repositoryKey(args.repository.url)) return [reason('folder_other_repository', `the folder ${at} has a checkout of another repository; choose another folder`)];
    const out: Reason[] = [];
    const use = await cloneUse(nobody(at));
    if (use !== 'free') out.push(reason('folder_in_sprint', use === 'in-use' ? `a running sprint uses the folder ${at}, or can use it` : `it could not be found out whether a sprint uses the folder ${at}`));
    if (hasBacklog(at) && !(args.backlog && await isBacklogOf(nobody(at), args).catch(() => false))) out.push(reason('folder_other_backlog', `the folder ${at} has a backlog of another project; choose another folder`));
    return out;
  }

  /** Whether a person of this computer allowed the account: another member works with it, or it was allowed by itself. */
  async function accountKnown(account: string, except: string | undefined): Promise<boolean> {
    if (settings().allowedGit.includes(account)) return true;
    for (const a of getAllAgents()) {
      if (a.agentType !== 'local' || a.id === except || !fs.existsSync(a.workFolder)) continue;
      const origin = await git.origin(a.workFolder).catch(() => null);
      if (origin && repositoryKey(origin)?.startsWith(`${account}/`)) return true;
    }
    return false;
  }

  const signInOf = (args: AddMemberArgs, secret: OrderSecret | undefined): GitSignIn | undefined => (args.git && secret
    ? { host: hostOf(args.git.provider), username: TOKEN_USERNAMES[args.git.provider], token: cutLineEnd(secret.value) } : undefined);

  async function backlogTool(folder: string): Promise<Reason | null> {
    const r = await beads(nobody(folder), BEADS_COMMANDS.version, SHORT_MS).catch(() => null);
    if (!r || r.code !== 0) return reason('tool_missing', 'the backlog tool (bd) is not installed on this device; run there: apra-fleet install');
    const v = checkPinnedVersion(r.stdout, BEADS_VERSION);
    return v.ok ? null : reason('tool_version', `the backlog tool (bd) on this device has a version that does not fit; ${v.expected} is needed: run there: apra-fleet install`);
  }

  async function llm(args: AddMemberArgs, folder: string): Promise<{ finding?: Reason; note?: string }> {
    if (args.settings.llmProvider === 'none') return {};
    const provider = getProvider(args.settings.llmProvider);
    const agent = nobody(folder, args.settings.shell);
    const cmds = getOsCommands(getAgentOS(agent), getAgentShell(agent));
    const exec = (cmd: string, ms?: number) => getStrategy(agent).execCommand(cmd, ms);
    const version = await exec(cmds.agentVersion(provider), 30_000).catch(() => null);
    if (!version || version.code !== 0) return { finding: reason('provider_missing', `${args.settings.llmProvider} is not installed on this device`) };
    const auth = await probeLlmAuthStatus(provider, cmds, exec, 15_000).catch(() => null);
    // A sign-in can be kept where nobody but the LLM's own program can see it, so none found is no proof.
    return auth && auth.sources.length > 0 ? {} : { note: 'llm_sign_in_unknown' };
  }

  /**
   * Everything that can be known before anything is made. Writes nothing.
   * `placed`: the checkout of this order stands at its place already.
   * `secret`: undefined while the device does not have it; the caller says why.
   */
  async function checkAdd(args: AddMemberArgs, join: MemberJoin, secret: OrderSecret | undefined, placed = false): Promise<Checked> {
    const out: Checked = { findings: [], notes: [] };
    const say = (...r: (Reason | null | undefined)[]): void => { out.findings.push(...r.filter((x): x is Reason => !!x)); };
    const standing = find(args.memberId, join);
    const mine = standing.kind === 'made' ? standing.agent : undefined;

    const main = mainFolder();
    if (!main.ok) say(main.why);
    const gitProblem = await git.problem();
    if (gitProblem === 'missing') say(reason('git_missing', 'git is not installed on this device'));
    if (gitProblem === 'old') say(reason('tool_version', 'git on this device is too old; version 2.32 or newer is needed'));

    if (mine) {
      out.folder = mine.workFolder;
      out.place = 'made';
      if (busy(mine.id)) out.waiting = reason('member_busy', `something works on the member "${mine.friendlyName}"`);
    } else {
      const named = getAllAgents().find((a) => a.friendlyName.toLowerCase() === args.name.toLowerCase());
      if (named) say(reason('name_taken', `another member on this device has the name "${named.friendlyName}"`));
      if (main.ok) {
        const place = lookAt(main.folder, args.folder);
        out.folder = path.join(main.folder, args.folder);
        const other = othersAt(place.at, undefined) ?? othersAt(out.folder, undefined);
        if (other) say(reason('folder_in_use', `the member "${other.friendlyName}" has the folder ${place.at}`));
        else if (placed) out.place = 'free';
        else if (place.kind === 'outside') say(reason('folder_outside', `${place.at} is a link and leads to another place`));
        else if (place.kind === 'taken') say(reason('folder_not_empty', `something is at ${place.at}; choose another folder`));
        else if (place.kind === 'folder' && gitProblem === null) {
          const against = await againstReuse(place.at, args);
          say(...against);
          out.place = 'reuse';
          if (!against.length) {
            out.notes.push('checkout_reused');
            if (await git.dirty(place.at) !== false) out.notes.push('uncommitted_work');
          }
        } else out.place = place.kind === 'empty' ? 'empty' : 'free';
        if ((out.place === 'free' || out.place === 'empty') && !placed) {
          const s = await fs.promises.statfs(main.folder).catch(() => null);
          if (s && s.bavail * s.bsize < MIN_FREE_BYTES) say(reason('disk_space', `there is not enough free space for ${out.folder}`));
        }
      }
    }
    if (args.backlog && main.ok) say(await backlogTool(main.folder));
    if (main.ok) {
      const l = await llm(args, main.folder);
      say(l.finding);
      if (l.note) out.notes.push(l.note);
    }

    // The repository: nothing is asked of a server that nobody of this computer allowed.
    const { url } = args.repository;
    const [host, name] = (repositoryKey(url) ?? '/').split('/');
    const account = `${host}/${name}`;
    let mayAsk = gitProblem === null;
    if (args.git && new URL(url).host !== hostOf(args.git.provider)) {
      mayAsk = false;
      say(reason('git_host_not_allowed', `the repository is not on ${hostOf(args.git.provider)}, the server that the git credential is for`));
    } else if (mayAsk && await git.addressOf(url) !== url) {
      mayAsk = false;
      say(reason('git_host_not_allowed', 'a git setting of this device (url.<base>.insteadOf) sends the address of the repository elsewhere'));
    }
    if (mayAsk && !await accountKnown(account, mine?.id)) {
      mayAsk = false;
      say(reason('repository_not_allowed', `no other member on this device works with ${account}; if that is right, run there: apra-fleet cloud allow-git ${account}`));
    }
    const problem = secret ? cutLineEnd(secret.value) === '' ? 'is empty' : signInValueProblem(cutLineEnd(secret.value), process.platform === 'win32') : null;
    if (problem) say(reason('git_sign_in_failed', `the value of the git credential ${problem}; save it again in the console: only the token itself, in one line`));
    if (mayAsk && !problem && (!args.git || secret)) {
      const t = await git.probe(url, signInOf(args, secret));
      if (t === 'unreachable') out.waiting ??= reason('server_unreachable', `the git server ${host} does not answer`);
      else if (t !== null) say(gitReason(t === 'other' ? 'unreadable' : t, out.folder ?? args.folder, host));
    }
    return out;
  }

  /** The words for a git command that failed. */
  function gitReason(t: GitTrouble, folder: string, host: string): Reason {
    const text: Record<string, string> = {
      server_unreachable: `the git server ${host} does not answer`,
      repository_moved: `the git server ${host} sends the address of the repository elsewhere; correct the address in the console`,
      repository_unreadable: `the git server ${host} did not accept the sign-in, or there is no such repository`,
      disk_space: `there was not enough space for ${folder}`,
      checkout_failed: `the checkout to ${folder} failed`,
    };
    return reason(TROUBLE[t], text[TROUBLE[t]]);
  }

  /** The member with its mark and its link, in one write. Judged by the registry, not by the answer. */
  async function register(args: AddMemberArgs, join: MemberJoin, localId: string, folder: string): Promise<{ registered: boolean; composed: boolean }> {
    const s = args.settings;
    let said = '';
    try {
      const input = registerMemberSchema.parse({
        friendly_name: args.name, member_type: 'local', work_folder: folder, llm_provider: s.llmProvider, model_tiers: s.modelTiers,
        unattended: s.unattended, tags: s.tags, code_intel_provider: s.codeIntelProvider, unreservable: s.unreservable,
        ...(process.platform === 'win32' && s.shell ? { shell: s.shell } : {}), ...(args.git ? { vcs_provider: args.git.provider } : {}),
      });
      const r = await registerMember({ ...input, category: s.category }, {
        id: localId,
        record: {
          cloudMember: { id: args.memberId, deviceId: join.deviceId },
          cloudOrder: { memberId: args.memberId, workspaceId: join.workspaceId, deviceId: join.deviceId, joinedAt: join.joinedAt, folder: args.folder },
          ...(s.gitAccess ? { gitAccess: s.gitAccess as Agent['gitAccess'] } : {}),
        },
      });
      said = typeof r === 'string' ? r : `ERROR: ${r.text}`;
    } catch (err: any) { said = `ERROR: ${err?.message ?? err}`; }
    const registered = getAgent(localId)?.cloudOrder?.memberId === args.memberId;
    const composed = registered && !/^(?:ERROR|\[)/.test(said);
    if (!composed) deps.log(`cloud member orders: member ${args.memberId}: registration said: ${said.replace(/[^\x20-\x7e]+/g, ' ').slice(0, 400)}`);
    return { registered, composed };
  }

  /** The permissions and settings that registration writes last: done again where it may have stopped before them. */
  async function compose(agent: Agent): Promise<boolean> {
    try { return (await composePermissions({ member_id: agent.id, role: 'doer', tags: agent.tags })).startsWith('\u2705'); } catch { return false; }
  }

  const signedIn = (agent: Agent, args: AddMemberArgs): boolean => {
    const r = args.git && getAgent(agent.id)?.vcsCredentials?.[args.git.provider];
    return !args.git || (r?.cloudSecret?.id === args.git.secretId && !r.cloudSecret.removal);
  };

  /** The member's own sign-in, from the secret of the order. Recorded before the file is there, as open until it is complete. */
  async function signIn(agent: Agent, args: AddMemberArgs, secret: OrderSecret): Promise<boolean> {
    const { provider } = args.git!;
    const record = { provider, scopeUrl: `https://${gitHostOf(provider)}`, memberScoped: true as const };
    try {
      return await asPersonsVcsChange(agent.id, provider, async () => {
        recordVcsCredential(agent.id, provider, { ...record, cloudSecret: { ...secret.from, removal: { why: 'incomplete', since: new Date().toISOString() } } });
        if (!await writeLocalSignIn(agent, provider, provider, secret.value)) return false;
        recordVcsCredential(agent.id, provider, { ...record, cloudSecret: secret.from });
        return true;
      });
    } catch { return false; } finally { try { cloudSignInsChanged(); } catch { /* seen at its next look */ } }
  }

  const backlogDone = async (agent: Agent, args: AddMemberArgs): Promise<boolean> => !args.backlog || (hasBacklog(agent.workFolder) && await isBacklogOf(agent, args).catch(() => false));

  /** The backlog of the project in the member's folder. */
  async function backlog(agent: Agent, args: AddMemberArgs): Promise<boolean> {
    try {
      const plan = await beads(agent, BEADS_COMMANDS.plan, SHORT_MS);
      const p = plan.code === 0 ? json(plan.stdout, '{') : null;
      if (p?.has_existing !== true) {
        // Only the one of the repository; never a new or an imported one.
        if (p?.action !== 'sync' || (await beads(agent, BEADS_COMMANDS.bootstrap, LONG_MS)).code !== 0) return false;
      }
      return await isBacklogOf(agent, args);
    } catch { return false; }
  }

  /** What speaks against the removal of a member that an order made. */
  async function checkRemove(agent: Agent, folderName: string, withFolder: boolean): Promise<Reason[]> {
    const main = mainFolder();
    if (!main.ok) return [main.why];
    const out: Reason[] = [];
    const folder = resolved(agent.workFolder);
    if (path.basename(agent.workFolder).toLowerCase() !== folderName.toLowerCase() || stillBelow(folder, main.folder) === 'outside' || pathKey(folder) !== pathKey(path.join(main.folder, path.basename(folder)))) {
      out.push(reason('folder_outside', `the folder ${agent.workFolder} of the member is not directly below the main folder ${main.folder}; if the main folder was changed, set it back`));
    }
    if (busy(agent.id)) out.push(reason('member_busy', `something works on the member "${agent.friendlyName}"; end the prompt or command that runs on it`));
    const use = await cloneUse(agent);
    if (use !== 'free') out.push(reason('folder_in_sprint', use === 'in-use' ? `a running sprint uses the member "${agent.friendlyName}" or its folder ${folder}, or can use it` : `it could not be found out whether a sprint uses the folder ${folder}`));
    if (withFolder && !out.length) { const why = await againstDeletion(folder, agent.id); if (why) out.push(why); }
    return out;
  }

  /** Looked at right before each deletion. `folder`: with its links resolved when the order began. */
  async function againstDeletion(folder: string, ownId?: string): Promise<Reason | null> {
    const main = mainFolder();
    if (!main.ok) return main.why;
    const where = stillBelow(folder, main.folder);
    if (where === 'outside') return reason('folder_outside', `the folder ${folder} is not directly below the main folder ${main.folder}; if the main folder was changed, set it back`);
    if (where === 'gone') return null;
    const other = getAllAgents().find((a) => a.agentType === 'local' && a.id !== ownId && (isWithin(resolved(a.workFolder), folder) || isWithin(folder, resolved(a.workFolder))));
    if (other) return reason('folder_in_use', `the member "${other.friendlyName}" works in ${folder}, or in a folder in it or above it`);
    const use = await cloneUse(nobody(folder));
    return use === 'free' ? null : reason('folder_in_sprint', `a running sprint uses the folder ${folder}, or that could not be found out`);
  }

  return {
    find,
    checkAdd,
    checkRemove,
    againstDeletion,
    gitReason,
    register,
    compose,
    signedIn,
    signIn,
    backlog,
    backlogDone,
    busy: (agent: Agent): boolean => busy(agent.id),
    folderId,
    resolved,
    overlaps,
    moveFolder,
    deleteFolder: (folder: string, id: FolderId | undefined, ownName?: boolean) => deleteFolder(folder, id, ownName),
    /** The full folder that a name leads to now; null without a main folder. */
    folderOf(name: string): string | null { const m = mainFolder(); return m.ok ? path.join(m.folder, name) : null; },
    clone: (args: AddMemberArgs, dir: string, secret: OrderSecret | undefined, signal: AbortSignal) => git.clone(args.repository.url, dir, signInOf(args, secret), signal),
    largeFiles: (args: AddMemberArgs, dir: string, secret: OrderSecret | undefined, signal: AbortSignal) => git.largeFiles(dir, args.repository.url, signInOf(args, secret), signal),
    /** Takes the git sign-ins that came from the cloud off this computer. Returns the files that are still there. */
    async signOut(agent: Agent): Promise<{ file: string; held: boolean }[]> {
      // The files are in the home folder. The commands run there too: the member's own folder may be gone.
      const atHome = { ...agent, workFolder: fs.existsSync(homedir()) ? homedir() : tmpdir() };
      return Promise.all([...(await takeAwayCloudSignIns(atHome, true)).keys()].map(async (label) => { const file = await signInFile(atHome, label); return { file, held: heldOpen(file) }; }));
    },
    /** Out of the registry, with what fleet wrote for the member. Judged by the registry. */
    async unregister(agent: Agent): Promise<boolean> {
      let said = '';
      try { said = await removeMember({ member_id: agent.id, force: false }); } catch (err: any) { said = err?.message ?? String(err); }
      const gone = getAgent(agent.id) === undefined;
      if (!gone) deps.log(`cloud member orders: member ${agent.id} was not removed: ${said.replace(/[^\x20-\x7e]+/g, ' ').slice(0, 300)}`);
      return gone;
    },
  };
}
