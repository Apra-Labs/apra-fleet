/**
 * Which of a member's VCS credentials applies to a URL (apra-fleet-hau3).
 *
 * A member can hold several credentials, one per label, each registered for a
 * scope URL (src/services/vcs-credential-record.ts). Two paths read them:
 *
 *  - git (clone/pull/push in any dispatched command): every eligible helper is
 *    registered as credential.<scopeUrl>.helper through GIT_CONFIG_PARAMETERS
 *    (src/services/vcs-git-env.ts). Git applies EVERY matching
 *    credential.<url> entry in order, and an empty value (the per-scope reset
 *    the prefix emits) clears the list built so far. So the helper git uses
 *    for a URL is the first helper of the LAST matching scope group.
 *  - direct token (vcs_credential_exec: PR publish, preflight probes, CI
 *    gate, any REST call): one credential is read and substituted.
 *
 * Both paths decide through this module so they cannot disagree:
 *
 *  - scopeMatchesUrl(): git's credential.<url> match -- same scheme, same
 *    host (and port), same user when the scope names one, and the scope path
 *    a prefix of the URL path at a segment boundary.
 *  - compareCredentialOrder(): git emission order -- less specific scope
 *    first (so the most specific matching scope's reset comes last and wins),
 *    then, within one scope, the provider-named label first and the others
 *    alphabetically (git uses the first helper that answers).
 *  - resolveVcsCredential(): the direct-token choice -- the member's
 *    credentials for the URL's provider, the most specific matching scope,
 *    then the same within-scope order. Never returns the token.
 *
 * Isolation: a legacy entry (the shared per-OS-user helper an older release
 * wrote, served by the global git config) is never chosen for a direct-token
 * read when the member has a member-scoped credential on the URL's host,
 * unless that legacy entry sits on a scope the member also holds a
 * member-scoped credential for (vcs-git-env registers exactly those, so git
 * uses it too).
 *
 * Pure: no I/O, no throwing. ASCII only.
 */
import type { Agent, VcsCredentialRecord } from '../types.js';
import { cloudSignInEndText, listVcsCredentials, usableVcsCredentials, type VcsCredentialEntry } from './vcs-credential-record.js';
import { detectVcsProviderFromRemoteUrl } from '../utils/vcs-provider-detect.js';
import { isSafeGitCredentialScope } from '../os/os-commands.js';

export type VcsProviderName = VcsCredentialRecord['provider'];

/** A URL reduced to what git's credential.<url> matching compares. */
export interface CredentialUrl {
  /** Lowercased scheme ('https', 'http'). */
  scheme: string;
  /** Lowercased host, with ':port' when it is not the scheme's default. */
  host: string;
  /** Lowercased hostname without the port. */
  hostname: string;
  /** Userinfo user, when present (never the password). */
  user?: string;
  /** Non-empty path segments, case preserved (git compares paths exactly). */
  path: string[];
  /** scheme://host/path with no userinfo: safe to print. */
  display: string;
}

const DEFAULT_PORTS: Record<string, string> = { https: '443', http: '80' };

function build(scheme: string, hostname: string, port: string, user: string | undefined, path: string[]): CredentialUrl {
  const s = scheme.toLowerCase();
  const hn = hostname.toLowerCase().replace(/\.$/, '');
  const host = port && port !== DEFAULT_PORTS[s] ? `${hn}:${port}` : hn;
  return {
    scheme: s,
    host,
    hostname: hn,
    ...(user ? { user } : {}),
    path,
    display: `${s}://${host}${path.length ? `/${path.join('/')}` : ''}`,
  };
}

function segments(p: string): string[] {
  return p.split('/').filter(Boolean);
}

/**
 * An ssh/git-protocol remote has no credential helper of its own; the token a
 * direct-token caller needs for it is the one for the https form of the same
 * repository. Maps the provider ssh hosts onto their https hosts (Azure
 * DevOps v3 paths onto the _git form).
 */
function sshToHttps(hostname: string, path: string[]): CredentialUrl {
  const hn = hostname.toLowerCase();
  if (hn === 'ssh.dev.azure.com' && path[0] === 'v3' && path.length >= 4) {
    return build('https', 'dev.azure.com', '', undefined, [path[1], path[2], '_git', ...path.slice(3)]);
  }
  if (hn === 'vs-ssh.visualstudio.com' && path[0] === 'v3' && path.length >= 4) {
    return build('https', `${path[1]}.visualstudio.com`, '', undefined, [path[2], '_git', ...path.slice(3)]);
  }
  const mapped = hn === 'ssh.github.com' ? 'github.com'
    : (hn === 'altssh.bitbucket.org' || hn === 'ssh.bitbucket.org') ? 'bitbucket.org'
      : hn;
  return build('https', mapped, '', undefined, path);
}

/**
 * Parse a remote URL or a credential scope URL. Accepts https/http, ssh://,
 * git:// and the scp-like `user@host:path` form; the last three are mapped to
 * https (see sshToHttps). null for anything else (file://, a local path,
 * unparseable input).
 */
export function parseCredentialUrl(raw: unknown): CredentialUrl | null {
  const url = String(raw ?? '').trim();
  if (!url) return null;
  if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(url)) {
    // scp-like: [user@]host:path (never a Windows drive letter). The user may
    // not hold ':' and the path may not hold '@', so a scheme-less
    // 'user:secret@host/path' is refused rather than misread as a host.
    const m = /^(?:[^@:/\s]+@)?([A-Za-z0-9.-]+):(?!\/\/)([^@]+)$/.exec(url);
    if (!m || m[1].length < 2) return null;
    return sshToHttps(m[1], segments(m[2]));
  }
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return null;
  }
  const scheme = parsed.protocol.replace(/:$/, '').toLowerCase();
  if (!parsed.hostname) return null;
  let path: string[];
  try {
    path = segments(parsed.pathname).map(s => decodeURIComponent(s));
  } catch {
    path = segments(parsed.pathname);
  }
  if (scheme === 'ssh' || scheme === 'git' || scheme === 'git+ssh' || scheme === 'ssh+git') {
    return sshToHttps(parsed.hostname, path);
  }
  if (scheme !== 'https' && scheme !== 'http') return null;
  const user = parsed.username ? decodeURIComponent(parsed.username) : undefined;
  return build(scheme, parsed.hostname, parsed.port, user, path);
}

/**
 * git's credential.<scope> match against a URL: same scheme, same host and
 * port, the scope's user (when it names one) equal to the URL's, and the scope
 * path a prefix of the URL path at a segment boundary.
 */
export function scopeMatchesUrl(scope: CredentialUrl, target: CredentialUrl): boolean {
  if (scope.scheme !== target.scheme || scope.host !== target.host) return false;
  if (scope.user !== undefined && scope.user !== target.user) return false;
  if (scope.path.length > target.path.length) return false;
  return scope.path.every((seg, i) => seg === target.path[i]);
}

/** Path segments of a scope URL: the larger, the more specific. */
export function scopeSpecificity(scopeUrl: string): number {
  const p = parseCredentialUrl(scopeUrl);
  return p ? p.path.length : 0;
}

interface OrderedEntry { label?: string; provider: string; scopeUrl?: string }

/**
 * Within one scope: the provider-named label (the one the sprint engine
 * provisions, e.g. 'github') first, then the others alphabetically. Never
 * provisioning order: a refresh must not change which token is used.
 */
export function compareWithinScope(a: OrderedEntry, b: OrderedEntry): number {
  const rank = (e: OrderedEntry) => (e.label === e.provider ? 0 : 1);
  const la = a.label ?? '';
  const lb = b.label ?? '';
  return rank(a) - rank(b) || (la < lb ? -1 : la > lb ? 1 : 0);
}

/**
 * Git emission order (vcs-git-env.ts): less specific scope first, so a more
 * specific matching scope's reset comes later and wins; scope URL as a
 * stable tie-break so one scope's helpers stay together; then
 * compareWithinScope.
 */
export function compareCredentialOrder(a: OrderedEntry, b: OrderedEntry): number {
  const sa = a.scopeUrl ?? '';
  const sb = b.scopeUrl ?? '';
  return scopeSpecificity(sa) - scopeSpecificity(sb)
    || (sa < sb ? -1 : sa > sb ? 1 : 0)
    || compareWithinScope(a, b);
}

/**
 * The member's labelled entries git registers through the dispatch
 * environment: its own (memberScoped), plus a legacy entry on a scope that
 * also has a member-scoped entry (the prefix resets that scope's global list,
 * which would otherwise hide it).
 */
export function gitRegisteredEntries(entries: VcsCredentialEntry[]): VcsCredentialEntry[] {
  const labeled = entries.filter(e => e.label !== undefined && e.scopeUrl !== undefined);
  const ownScopes = new Set(labeled.filter(e => e.memberScoped).map(e => e.scopeUrl!));
  // A legacy scope recorded before scope validation existed is skipped rather
  // than allowed to break the whole prefix.
  return labeled.filter(e => e.memberScoped || (ownScopes.has(e.scopeUrl!) && isSafeGitCredentialScope(e.scopeUrl!)));
}

/**
 * The provider that serves `url`: a known public host (github.com,
 * bitbucket.org, dev.azure.com, *.visualstudio.com and their ssh hosts), else
 * the provider of the member's own credentials scoped to that host (how a
 * self-hosted GitHub Enterprise / Bitbucket Server host is configured), else
 * null.
 */
export function providerForUrl(url: CredentialUrl, entries: VcsCredentialEntry[]): VcsProviderName | null {
  const known = detectVcsProviderFromRemoteUrl(url.display);
  if (known) return known;
  const providers = new Set<VcsProviderName>();
  for (const e of entries) {
    const s = e.scopeUrl ? parseCredentialUrl(e.scopeUrl) : null;
    if (s && s.host === url.host) providers.add(e.provider);
  }
  return providers.size === 1 ? [...providers][0] : null;
}

/** What a credential is, never its token. */
export interface ResolvedVcsCredential {
  label: string;
  scopeUrl: string | null;
  provider: VcsProviderName;
  /** null when the member records nothing for the label (provider default). */
  memberScoped: boolean | null;
  expiresAt: string | null;
}

export interface ConsideredCredential extends ResolvedVcsCredential {
  /** Why it was not chosen. */
  why: string;
}

export type VcsCredentialResolution =
  | (ResolvedVcsCredential & {
    ok: true;
    /** The URL resolved against, without userinfo. */
    url: string;
    /**
     * 'scope': the most specific matching scope. 'provider-default': the
     * member has no recorded labelled credential for the URL's provider, so
     * the provider-named label is read, as before URL resolution existed.
     */
    via: 'scope' | 'provider-default';
  })
  | {
    ok: false;
    reason: 'url_invalid' | 'provider_unknown' | 'no_matching_credential';
    url: string | null;
    provider: VcsProviderName | null;
    considered: ConsideredCredential[];
    /** The provision_vcs_auth call that would add a matching credential, when one can be named. */
    fix: string | null;
    message: string;
  };

function describe(e: VcsCredentialEntry): ResolvedVcsCredential {
  return {
    label: e.label!,
    scopeUrl: e.scopeUrl ?? null,
    provider: e.provider,
    memberScoped: e.memberScoped === true,
    expiresAt: e.expiresAt ?? null,
  };
}

/** One line naming a credential: label, scope, member-scoped, expiry. Never the token. */
export function describeVcsCredential(c: ResolvedVcsCredential, now: number = Date.now()): string {
  const exp = c.expiresAt
    ? (Date.parse(c.expiresAt) <= now ? `EXPIRED ${c.expiresAt}` : `expires ${c.expiresAt}`)
    : 'no recorded expiry';
  return `label '${c.label}' (scope ${c.scopeUrl ?? '(none)'}, ${c.memberScoped === null ? 'no record on the member' : c.memberScoped ? 'member-scoped' : 'machine-wide legacy helper'}, ${exp})`;
}

const LABEL_RE = /^[a-zA-Z0-9_-]{1,64}$/;

/**
 * The provision_vcs_auth call that adds a credential for `url`: scoped to the
 * URL's owner (the first path segment: the GitHub owner, the Bitbucket
 * workspace, the Azure DevOps org on dev.azure.com), or to the host itself
 * for a legacy <org>.visualstudio.com host.
 */
export function provisionFixFor(memberName: string, provider: VcsProviderName, url: CredentialUrl): string {
  // Only a plain segment is quoted into the fix text: a crafted remote must
  // not inject quotes or line breaks into it.
  const first = url.path[0];
  const owner = /\.visualstudio\.com$/.test(url.hostname) || !first || !/^[A-Za-z0-9._~-]{1,100}$/.test(first) ? undefined : first;
  const scope = `${url.scheme}://${url.host}${owner ? `/${owner}` : ''}`;
  const label = owner && LABEL_RE.test(owner) ? owner : provider;
  return `provision_vcs_auth(member_name="${memberName}", provider="${provider}", label="${label}", scope_url="${scope}", ...)`;
}

/**
 * Pick the member's credential for `url` (see the header). Never reads or
 * returns a token.
 */
export function resolveVcsCredential(agent: Agent, rawUrl: string): VcsCredentialResolution {
  const url = parseCredentialUrl(rawUrl);
  const entries = usableVcsCredentials(agent);
  if (!url) {
    return {
      ok: false, reason: 'url_invalid', url: null, provider: null, considered: [], fix: null,
      message: 'the URL is not an http(s), ssh or scp-like git remote URL, so no credential scope can match it',
    };
  }
  const provider = providerForUrl(url, entries);
  if (!provider) {
    return {
      ok: false, reason: 'provider_unknown', url: url.display, provider: null, considered: [], fix: null,
      message: `no VCS provider is known for host '${url.host}': it is not github.com, bitbucket.org, dev.azure.com or *.visualstudio.com, and member '${agent.friendlyName}' holds no credential scoped to that host (a self-hosted server is configured by provisioning a credential with scope_url on that host)`,
    };
  }
  const allLabeled = entries.filter(e => e.label !== undefined && e.scopeUrl !== undefined);
  const labeled = allLabeled.filter(e => e.provider === provider);
  if (labeled.length === 0) {
    // The only sign-in is one that waits for its removal: say so, and never read its file.
    const ending = listVcsCredentials(agent).find(e => e.provider === provider && e.cloudSecret?.removal);
    if (ending) {
      const fix = provisionFixFor(agent.friendlyName, provider, url);
      return {
        ok: false, reason: 'no_matching_credential', url: url.display, provider, considered: [], fix,
        message: `the ${provider} sign-in of member '${agent.friendlyName}' (label '${ending.label}') is no longer used: ${cloudSignInEndText(ending.cloudSecret!.removal!.why)}. Fix: ${fix}`,
      };
    }
  }
  if (allLabeled.length === 0 && (agent.vcsProvider === undefined || agent.vcsProvider === provider)) {
    // Back-compat: no recorded labelled credential at all (a member
    // registered before labels, or one whose helper was deployed out of
    // band). Read the provider-named label, exactly as callers did before.
    // Never for a member that records credentials (or a registered provider)
    // of its own but none for this provider: that would read a helper file
    // the member does not own.
    const rec = entries.find(e => e.label === provider);
    return {
      ok: true, url: url.display, via: 'provider-default',
      label: provider, scopeUrl: rec?.scopeUrl ?? null, provider,
      memberScoped: rec ? rec.memberScoped === true : null, expiresAt: rec?.expiresAt ?? null,
    };
  }
  if (labeled.length === 0) {
    const fix = provisionFixFor(agent.friendlyName, provider, url);
    return {
      ok: false, reason: 'no_matching_credential', url: url.display, provider, considered: [], fix,
      message: `member '${agent.friendlyName}' holds no ${provider} credential${allLabeled.length ? ` (it holds ${allLabeled.map(e => `'${e.label}' for ${e.provider}`).join(', ')})` : ''}, so none covers ${url.display}. Fix: ${fix}`,
    };
  }
  const memberScopedOnHost = labeled.some(e => e.memberScoped && parseCredentialUrl(e.scopeUrl!)?.host === url.host);
  const registered = new Set(gitRegisteredEntries(labeled));
  const considered: ConsideredCredential[] = [];
  const candidates: VcsCredentialEntry[] = [];
  for (const e of labeled) {
    const scope = parseCredentialUrl(e.scopeUrl!);
    if (!scope || !scopeMatchesUrl(scope, url)) {
      considered.push({ ...describe(e), why: 'its scope does not cover this URL' });
    } else if (memberScopedOnHost && !registered.has(e)) {
      considered.push({ ...describe(e), why: `machine-wide legacy helper, not used because the member has its own credential on ${url.host}` });
    } else {
      candidates.push(e);
    }
  }
  if (candidates.length === 0) {
    const fix = provisionFixFor(agent.friendlyName, provider, url);
    // Git still gets an excluded legacy helper from the global config for
    // this URL (the dispatch prefix resets only the member's own scopes), so
    // say so rather than let pushes and direct-token calls disagree silently.
    const legacyStillUsedByGit = considered.some((c) => {
      if (c.memberScoped !== false || !c.scopeUrl) return false;
      const scope = parseCredentialUrl(c.scopeUrl);
      return scope !== null && scopeMatchesUrl(scope, url);
    });
    return {
      ok: false, reason: 'no_matching_credential', url: url.display, provider, considered, fix,
      message: `member '${agent.friendlyName}' holds no ${provider} credential whose scope covers ${url.display}`
        + ` (considered: ${considered.map(c => `${describeVcsCredential(c)}: ${c.why}`).join('; ')}).`
        + (legacyStillUsedByGit
          ? ' Git on this member still falls back to that machine-wide legacy helper for this URL, so pushes may work while direct-token calls (PR, REST probes) are refused.'
          : '')
        + ` Fix: ${fix}`,
    };
  }
  // Exactly git's choice: the first helper of the LAST matching scope group in
  // git emission order (compareCredentialOrder, the order vcs-git-env uses).
  const ordered = [...candidates].sort(compareCredentialOrder);
  const lastScope = ordered[ordered.length - 1].scopeUrl;
  const best = ordered.find(e => e.scopeUrl === lastScope)!;
  return { ok: true, url: url.display, via: 'scope', ...describe(best) };
}
