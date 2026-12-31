/**
 * What a signed member order may say (cloud contract "Member orders"): the
 * argument rules of addMember and removeMember, version 1. Pure. Every
 * validator returns the offending field, or undefined when the args are valid.
 */

export type MemberOrderCmd = 'addMember' | 'removeMember';

export interface AddMemberArgs {
  memberId: string;
  orderNo: number;
  name: string;
  folder: string;
  projectId: string;
  repository: { id: string; url: string };
  git?: { provider: 'github' | 'bitbucket' | 'azure-devops'; secretId: string; username?: string; organization?: string };
  backlog?: { prefix: string };
  settings: {
    llmProvider: 'claude' | 'codex' | 'copilot' | 'agy' | 'opencode' | 'none';
    shell?: 'gitbash' | 'pwsh7' | 'powershell5';
    modelTiers?: { cheap?: string; standard?: string; premium?: string };
    unattended?: false | 'auto';
    category?: string;
    tags?: string[];
    codeIntelProvider?: 'codebase-memory' | 'gitnexus' | 'none';
    unreservable?: boolean;
    gitAccess?: string;
  };
}

export interface RemoveMemberArgs {
  memberId: string;
  orderNo: number;
  folder: string;
  deleteFolder: boolean;
}

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const matches = (v: unknown, re: RegExp): v is string => typeof v === 'string' && re.test(v);
const extra = (o: Record<string, unknown>, known: readonly string[]): string | undefined => Object.keys(o).find((k) => !known.includes(k));

const ID = /^[A-Za-z0-9_-]{1,128}$/;
const NAME = /^[A-Za-z0-9._-]{1,64}$/;
const LOGIN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/;
const MODEL = /^[A-Za-z0-9][A-Za-z0-9._:/@+\[\]-]{0,127}$/;
const TAG = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const PREFIX = /^[A-Za-z0-9._-]{1,32}$/;
const PROVIDERS = ['github', 'bitbucket', 'azure-devops'];
const LLMS = ['claude', 'codex', 'copilot', 'agy', 'opencode', 'none'];
const SHELLS = ['gitbash', 'pwsh7', 'powershell5'];
const CODE_INTEL = ['codebase-memory', 'gitnexus', 'none'];
const ACCESS = ['read', 'push', 'push+pr', 'admin', 'issues', 'full'];
/** The names Windows reserves in every folder, also with an extension. */
const RESERVED = /^(?:con|prn|aux|nul|com[0-9]|lpt[0-9])(?:\.|$)/i;

/** One folder name that every system can hold: never a path, never a name Windows reserves or changes. */
export function isMemberFolderName(v: unknown): v is string {
  return matches(v, /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/) && !v.includes('..') && !v.endsWith('.') && !RESERVED.test(v);
}

/** An https clone address without a login, port, query, fragment or an encoded character that a server could read as another path. */
export function isOrderRepositoryUrl(v: unknown): v is string {
  if (typeof v !== 'string' || v.length > 512 || !v.startsWith('https://') || /[\s\\?#]/.test(v)) return false;
  if (/%(?:[01][0-9a-f]|7f|2e|2f|5c)/i.test(v)) return false;
  try {
    const u = new URL(v);
    return u.href === v && u.username === '' && u.password === '' && u.port === '' && u.hostname !== '' && u.pathname.length > 1;
  } catch { return false; }
}

function settingsField(s: unknown): string | undefined {
  if (!isObj(s)) return 'settings';
  const bad = extra(s, ['llmProvider', 'shell', 'modelTiers', 'unattended', 'category', 'tags', 'codeIntelProvider', 'unreservable', 'gitAccess']);
  if (bad !== undefined) return `settings.${bad}`;
  const oneOf = (v: unknown, list: string[]): boolean => v === undefined || (typeof v === 'string' && list.includes(v));
  if (s.llmProvider === undefined || !oneOf(s.llmProvider, LLMS)) return 'settings.llmProvider';
  if (!oneOf(s.shell, SHELLS)) return 'settings.shell';
  if (s.modelTiers !== undefined) {
    if (!isObj(s.modelTiers) || extra(s.modelTiers, ['cheap', 'standard', 'premium']) !== undefined
      || !Object.values(s.modelTiers).every((m) => matches(m, MODEL))) return 'settings.modelTiers';
  }
  // The most a console may ask for. "dangerous" (no permission checks) is set on the device only.
  if (s.unattended !== undefined && s.unattended !== false && s.unattended !== 'auto') return 'settings.unattended';
  if (s.category !== undefined && (typeof s.category !== 'string' || [...s.category].length < 1 || [...s.category].length > 64
    || /[\p{Cc}\p{Cf}]/u.test(s.category))) return 'settings.category';
  if (s.tags !== undefined && (!Array.isArray(s.tags) || s.tags.length > 10 || !s.tags.every((t) => matches(t, TAG)))) return 'settings.tags';
  if (!oneOf(s.codeIntelProvider, CODE_INTEL)) return 'settings.codeIntelProvider';
  if (s.unreservable !== undefined && (typeof s.unreservable !== 'boolean' || (s.unreservable && s.llmProvider !== 'none'))) return 'settings.unreservable';
  if (!oneOf(s.gitAccess, ACCESS)) return 'settings.gitAccess';
  return undefined;
}

const orderNoOk = (v: unknown): boolean => Number.isSafeInteger(v) && (v as number) >= 1;

/** addMember v1 args. */
export function addMemberV1Args(args: unknown): string | undefined {
  if (!isObj(args)) return 'args';
  const bad = extra(args, ['memberId', 'orderNo', 'name', 'folder', 'projectId', 'repository', 'git', 'backlog', 'settings']);
  if (bad !== undefined) return bad;
  if (!matches(args.memberId, ID)) return 'memberId';
  if (!orderNoOk(args.orderNo)) return 'orderNo';
  if (!matches(args.name, NAME)) return 'name';
  if (!isMemberFolderName(args.folder)) return 'folder';
  if (!matches(args.projectId, ID)) return 'projectId';
  const repo = args.repository;
  if (!isObj(repo) || extra(repo, ['id', 'url']) !== undefined) return 'repository';
  if (!matches(repo.id, ID)) return 'repository.id';
  if (!isOrderRepositoryUrl(repo.url)) return 'repository.url';
  const git = args.git;
  if (git !== undefined) {
    if (!isObj(git) || extra(git, ['provider', 'secretId', 'username', 'organization']) !== undefined) return 'git';
    if (typeof git.provider !== 'string' || !PROVIDERS.includes(git.provider)) return 'git.provider';
    if (!matches(git.secretId, ID)) return 'git.secretId';
    if (git.username !== undefined && !matches(git.username, LOGIN)) return 'git.username';
    if (git.organization !== undefined && !matches(git.organization, LOGIN)) return 'git.organization';
  }
  if (args.backlog !== undefined && (!isObj(args.backlog) || extra(args.backlog, ['prefix']) !== undefined
    || !matches(args.backlog.prefix, PREFIX))) return 'backlog.prefix';
  return settingsField(args.settings);
}

/** removeMember v1 args. */
export function removeMemberV1Args(args: unknown): string | undefined {
  if (!isObj(args)) return 'args';
  const bad = extra(args, ['memberId', 'orderNo', 'folder', 'deleteFolder']);
  if (bad !== undefined) return bad;
  if (!matches(args.memberId, ID)) return 'memberId';
  if (!orderNoOk(args.orderNo)) return 'orderNo';
  if (!isMemberFolderName(args.folder)) return 'folder';
  return typeof args.deleteFolder === 'boolean' ? undefined : 'deleteFolder';
}
