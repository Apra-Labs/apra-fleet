// URL-based VCS credential resolution (src/services/vcs-credential-resolve.ts)
// and its agreement with the git helper order of src/services/vcs-git-env.ts.
// Pure: no registry, no member, no token. Hosts and orgs are placeholders.
import { describe, it, expect } from 'vitest';
import { makeTestAgent } from './test-helpers.js';
import {
  parseCredentialUrl, scopeMatchesUrl, resolveVcsCredential, describeVcsCredential, provisionFixFor,
} from '../src/services/vcs-credential-resolve.js';
import { vcsGitHelperRegistrations } from '../src/services/vcs-git-env.js';
import type { Agent, VcsCredentialRecord } from '../src/types.js';

function member(creds: Record<string, VcsCredentialRecord>, extra: Partial<Agent> = {}): Agent {
  return makeTestAgent({ friendlyName: 'm1', os: 'linux', vcsCredentials: creds, ...extra });
}

/**
 * The helper git actually uses for `url` given the env-prefix order: the
 * first helper of the LAST matching scope group (each group starts with a
 * reset that clears everything before it).
 */
function gitChoice(agent: Agent, url: string): string | null {
  const target = parseCredentialUrl(url)!;
  let chosen: string | null = null;
  let currentScope: string | null = null;
  for (const h of vcsGitHelperRegistrations(agent)) {
    const scope = parseCredentialUrl(h.scopeUrl)!;
    if (!scopeMatchesUrl(scope, target)) continue;
    if (h.scopeUrl !== currentScope) { currentScope = h.scopeUrl; chosen = h.label; }
  }
  return chosen;
}

describe('parseCredentialUrl', () => {
  it('normalises https remotes and drops userinfo from the display form', () => {
    const u = parseCredentialUrl('https://orga@dev.azure.com/orga/proj/_git/repo')!;
    expect(u).toMatchObject({ scheme: 'https', host: 'dev.azure.com', user: 'orga', path: ['orga', 'proj', '_git', 'repo'] });
    expect(u.display).toBe('https://dev.azure.com/orga/proj/_git/repo');
    expect(parseCredentialUrl('https://user:secret-value@github.com/o/r.git')!.display).not.toContain('secret-value');
  });
  it('maps ssh and scp-like remotes onto the https form of the same repository', () => {
    expect(parseCredentialUrl('git@github.com:owner/repo.git')!.display).toBe('https://github.com/owner/repo.git');
    expect(parseCredentialUrl('git@bitbucket.org:ws/repo.git')!.display).toBe('https://bitbucket.org/ws/repo.git');
    expect(parseCredentialUrl('git@ssh.dev.azure.com:v3/orga/proj/repo')!.display).toBe('https://dev.azure.com/orga/proj/_git/repo');
    expect(parseCredentialUrl('orga@vs-ssh.visualstudio.com:v3/orga/proj/repo')!.display).toBe('https://orga.visualstudio.com/proj/_git/repo');
    expect(parseCredentialUrl('ssh://git@ssh.github.com:443/owner/repo.git')!.display).toBe('https://github.com/owner/repo.git');
  });
  it('drops the default port and keeps a non-default one', () => {
    expect(parseCredentialUrl('https://git.example.com:443/a')!.host).toBe('git.example.com');
    expect(parseCredentialUrl('https://git.example.com:8443/a')!.host).toBe('git.example.com:8443');
  });
  it('refuses file URLs, local paths and garbage', () => {
    expect(parseCredentialUrl('file:///srv/repo.git')).toBeNull();
    expect(parseCredentialUrl('C:\\repos\\x')).toBeNull();
    expect(parseCredentialUrl('')).toBeNull();
  });
});

describe('scopeMatchesUrl (git credential.<url> semantics)', () => {
  const m = (s: string, u: string) => scopeMatchesUrl(parseCredentialUrl(s)!, parseCredentialUrl(u)!);
  it('matches a host scope and a path prefix at a segment boundary only', () => {
    expect(m('https://dev.azure.com', 'https://dev.azure.com/orga/p/_git/r')).toBe(true);
    expect(m('https://dev.azure.com/orga', 'https://dev.azure.com/orga/p/_git/r')).toBe(true);
    expect(m('https://dev.azure.com/orga/', 'https://dev.azure.com/orga/p/_git/r')).toBe(true);
    expect(m('https://dev.azure.com/org', 'https://dev.azure.com/orga/p/_git/r')).toBe(false);
    expect(m('https://dev.azure.com/orgb', 'https://dev.azure.com/orga/p/_git/r')).toBe(false);
  });
  it('requires the same scheme, host and port, and the scope user when it names one', () => {
    expect(m('http://github.com', 'https://github.com/o/r')).toBe(false);
    expect(m('https://github.com', 'https://github.com.evil.example/o/r')).toBe(false);
    expect(m('https://git.example.com:8443', 'https://git.example.com/o/r')).toBe(false);
    expect(m('https://orga@dev.azure.com', 'https://dev.azure.com/orga/p/_git/r')).toBe(false);
    expect(m('https://dev.azure.com', 'https://orga@dev.azure.com/orga/p/_git/r')).toBe(true);
  });
});

describe('resolveVcsCredential', () => {
  it('reported case: a provider-named legacy credential on the bare host loses to the member-scoped org credential', () => {
    const a = member({
      'azure-devops': { provider: 'azure-devops', scopeUrl: 'https://dev.azure.com', expiresAt: '2020-01-01T00:00:00.000Z' },
      orga: { provider: 'azure-devops', scopeUrl: 'https://dev.azure.com/orga', memberScoped: true },
    });
    const url = 'https://orga@dev.azure.com/orga/proj/_git/repo';
    const r = resolveVcsCredential(a, url);
    expect(r).toMatchObject({ ok: true, label: 'orga', scopeUrl: 'https://dev.azure.com/orga', memberScoped: true, via: 'scope' });
    expect(gitChoice(a, url)).toBe('orga');
  });

  it('two Azure DevOps orgs on one host: each URL resolves to its own org, for git and direct-token alike', () => {
    const a = member({
      orga: { provider: 'azure-devops', scopeUrl: 'https://dev.azure.com/orga', memberScoped: true },
      orgb: { provider: 'azure-devops', scopeUrl: 'https://dev.azure.com/orgb', memberScoped: true },
    });
    for (const org of ['orga', 'orgb']) {
      const url = `https://dev.azure.com/${org}/proj/_git/repo`;
      expect(resolveVcsCredential(a, url)).toMatchObject({ ok: true, label: org });
      expect(gitChoice(a, url)).toBe(org);
    }
    const none = resolveVcsCredential(a, 'https://dev.azure.com/orgc/proj/_git/repo');
    expect(none).toMatchObject({ ok: false, reason: 'no_matching_credential' });
  });

  it('the legacy <org>.visualstudio.com host resolves to the credential scoped to it', () => {
    const a = member({
      'azure-devops': { provider: 'azure-devops', scopeUrl: 'https://dev.azure.com', memberScoped: true },
      legacyorg: { provider: 'azure-devops', scopeUrl: 'https://orga.visualstudio.com', memberScoped: true },
    });
    expect(resolveVcsCredential(a, 'https://orga.visualstudio.com/proj/_git/repo')).toMatchObject({ ok: true, label: 'legacyorg' });
    expect(resolveVcsCredential(a, 'orga@vs-ssh.visualstudio.com:v3/orga/proj/repo')).toMatchObject({ ok: true, label: 'legacyorg' });
    expect(resolveVcsCredential(a, 'https://dev.azure.com/orga/proj/_git/repo')).toMatchObject({ ok: true, label: 'azure-devops' });
  });

  it('GitHub: the most specific owner scope wins; the bare-host credential covers other owners', () => {
    const a = member({
      github: { provider: 'github', scopeUrl: 'https://github.com', memberScoped: true },
      'gh-contoso': { provider: 'github', scopeUrl: 'https://github.com/contoso', memberScoped: true },
    });
    expect(resolveVcsCredential(a, 'git@github.com:contoso/app.git')).toMatchObject({ ok: true, label: 'gh-contoso' });
    expect(resolveVcsCredential(a, 'https://github.com/fabrikam/app.git')).toMatchObject({ ok: true, label: 'github' });
    expect(gitChoice(a, 'https://github.com/contoso/app.git')).toBe('gh-contoso');
  });

  it('a provider-named label with a LONGER scope is not shadowed by a shorter-scoped label (git order fixed too)', () => {
    const a = member({
      github: { provider: 'github', scopeUrl: 'https://github.com/contoso', memberScoped: true },
      aaa: { provider: 'github', scopeUrl: 'https://github.com', memberScoped: true },
    });
    const url = 'https://github.com/contoso/app.git';
    expect(resolveVcsCredential(a, url)).toMatchObject({ ok: true, label: 'github' });
    expect(gitChoice(a, url)).toBe('github');
    expect(vcsGitHelperRegistrations(a).map(h => h.label)).toEqual(['aaa', 'github']);
  });

  it('same scope: the provider-named label first, then alphabetical, exactly like git', () => {
    const a = member({
      zeta: { provider: 'bitbucket', scopeUrl: 'https://bitbucket.org', memberScoped: true },
      bitbucket: { provider: 'bitbucket', scopeUrl: 'https://bitbucket.org', memberScoped: true },
      alpha: { provider: 'bitbucket', scopeUrl: 'https://bitbucket.org', memberScoped: true },
    });
    const url = 'https://bitbucket.org/ws/repo.git';
    expect(resolveVcsCredential(a, url)).toMatchObject({ ok: true, label: 'bitbucket' });
    expect(gitChoice(a, url)).toBe('bitbucket');
    const b = member({
      zeta: { provider: 'bitbucket', scopeUrl: 'https://bitbucket.org', memberScoped: true },
      alpha: { provider: 'bitbucket', scopeUrl: 'https://bitbucket.org', memberScoped: true },
    });
    expect(resolveVcsCredential(b, url)).toMatchObject({ ok: true, label: 'alpha' });
    expect(gitChoice(b, url)).toBe('alpha');
  });

  it('isolation: a machine-wide legacy helper is never used when the member has its own credential on the host', () => {
    const a = member({
      github: { provider: 'github', scopeUrl: 'https://github.com' },
      'gh-contoso': { provider: 'github', scopeUrl: 'https://github.com/contoso', memberScoped: true },
    });
    const r = resolveVcsCredential(a, 'https://github.com/fabrikam/app.git');
    expect(r.ok).toBe(false);
    if (r.ok) return;
    expect(r.reason).toBe('no_matching_credential');
    expect(r.message).toContain('machine-wide legacy helper, not used');
    expect(r.fix).toBe('provision_vcs_auth(member_name="m1", provider="github", label="fabrikam", scope_url="https://github.com/fabrikam", ...)');
  });

  it('a legacy entry on a scope the member also holds member-scoped stays eligible (git registers it too)', () => {
    const a = member({
      'azure-devops': { provider: 'azure-devops', scopeUrl: 'https://dev.azure.com' },
      'az-issues': { provider: 'azure-devops', scopeUrl: 'https://dev.azure.com', memberScoped: true },
    });
    const url = 'https://dev.azure.com/orga/p/_git/r';
    expect(resolveVcsCredential(a, url)).toMatchObject({ ok: true, label: 'azure-devops', memberScoped: false });
    expect(gitChoice(a, url)).toBe('azure-devops');
  });

  it('back-compat: a member with only the provider-named credential resolves to it', () => {
    const legacyOnly = member({ 'azure-devops': { provider: 'azure-devops', scopeUrl: 'https://dev.azure.com' } });
    expect(resolveVcsCredential(legacyOnly, 'https://dev.azure.com/orga/p/_git/r')).toMatchObject({ ok: true, label: 'azure-devops', via: 'scope' });
    const scoped = member({ github: { provider: 'github', scopeUrl: 'https://github.com', memberScoped: true } });
    expect(resolveVcsCredential(scoped, 'https://github.com/o/r')).toMatchObject({ ok: true, label: 'github' });
  });

  it('back-compat: no recorded labelled credential for the provider reads the provider-named label', () => {
    const preLabel = makeTestAgent({ friendlyName: 'm0', vcsProvider: 'bitbucket' });
    expect(resolveVcsCredential(preLabel, 'https://bitbucket.org/ws/r.git')).toMatchObject({ ok: true, label: 'bitbucket', via: 'provider-default', memberScoped: null });
  });

  it('three members on one machine (Bitbucket, GitHub, Azure DevOps) each resolve only their own credential', () => {
    const bb = member({ bitbucket: { provider: 'bitbucket', scopeUrl: 'https://bitbucket.org', memberScoped: true } }, { friendlyName: 'bb' });
    const gh = member({ github: { provider: 'github', scopeUrl: 'https://github.com', memberScoped: true } }, { friendlyName: 'gh' });
    const az = member({ 'azure-devops': { provider: 'azure-devops', scopeUrl: 'https://dev.azure.com/orga', memberScoped: true } }, { friendlyName: 'az' });
    const urls = { bb: 'https://bitbucket.org/ws/r.git', gh: 'https://github.com/o/r.git', az: 'https://dev.azure.com/orga/p/_git/r' };
    expect(resolveVcsCredential(bb, urls.bb)).toMatchObject({ ok: true, label: 'bitbucket' });
    expect(resolveVcsCredential(gh, urls.gh)).toMatchObject({ ok: true, label: 'github' });
    expect(resolveVcsCredential(az, urls.az)).toMatchObject({ ok: true, label: 'azure-devops' });
    // No member ever reads a credential for another provider's URL: it holds
    // none, so the read is refused (never the shared per-OS-user file).
    for (const [a, other] of [[bb, urls.gh], [gh, urls.az], [az, urls.bb]] as const) {
      expect(resolveVcsCredential(a, other)).toMatchObject({ ok: false, reason: 'no_matching_credential' });
    }
    const preLabelBb = makeTestAgent({ friendlyName: 'old-bb', vcsProvider: 'bitbucket' });
    expect(resolveVcsCredential(preLabelBb, urls.gh)).toMatchObject({ ok: false, reason: 'no_matching_credential' });
  });

  it('code and beads remotes on different providers each get their own credential', () => {
    const a = member({
      bitbucket: { provider: 'bitbucket', scopeUrl: 'https://bitbucket.org', memberScoped: true },
      github: { provider: 'github', scopeUrl: 'https://github.com', memberScoped: true },
    });
    expect(resolveVcsCredential(a, 'https://bitbucket.org/ws/code.git')).toMatchObject({ ok: true, label: 'bitbucket', provider: 'bitbucket' });
    expect(resolveVcsCredential(a, 'https://github.com/o/beads.git')).toMatchObject({ ok: true, label: 'github', provider: 'github' });
  });

  it('a self-hosted host is attributed to the provider of the member credential scoped to it', () => {
    const a = member({
      github: { provider: 'github', scopeUrl: 'https://github.com', memberScoped: true },
      ghes: { provider: 'github', scopeUrl: 'https://git.example.com', memberScoped: true },
      bbs: { provider: 'bitbucket', scopeUrl: 'https://scm.example.org/scm', memberScoped: true },
    });
    expect(resolveVcsCredential(a, 'https://git.example.com/o/r.git')).toMatchObject({ ok: true, label: 'ghes', provider: 'github' });
    expect(resolveVcsCredential(a, 'https://scm.example.org/scm/proj/r.git')).toMatchObject({ ok: true, label: 'bbs', provider: 'bitbucket' });
    expect(resolveVcsCredential(a, 'https://unknown.example.net/o/r.git')).toMatchObject({ ok: false, reason: 'provider_unknown' });
  });

  it('an unparseable URL is refused, never guessed', () => {
    expect(resolveVcsCredential(member({}), '/srv/repos/x')).toMatchObject({ ok: false, reason: 'url_invalid' });
  });
});

describe('describeVcsCredential / provisionFixFor', () => {
  it('names label, scope, member-scoped and expiry, flags an expired token', () => {
    const s = describeVcsCredential({ label: 'orga', scopeUrl: 'https://dev.azure.com/orga', provider: 'azure-devops', memberScoped: true, expiresAt: '2020-01-01T00:00:00.000Z' });
    expect(s).toBe("label 'orga' (scope https://dev.azure.com/orga, member-scoped, EXPIRED 2020-01-01T00:00:00.000Z)");
  });
  it('scopes the fix to the owner, or to the host for a visualstudio.com host', () => {
    expect(provisionFixFor('m', 'azure-devops', parseCredentialUrl('https://orga.visualstudio.com/p/_git/r')!))
      .toBe('provision_vcs_auth(member_name="m", provider="azure-devops", label="azure-devops", scope_url="https://orga.visualstudio.com", ...)');
    expect(provisionFixFor('m', 'bitbucket', parseCredentialUrl('https://bitbucket.org/ws/r.git')!))
      .toBe('provision_vcs_auth(member_name="m", provider="bitbucket", label="ws", scope_url="https://bitbucket.org/ws", ...)');
  });
});

describe('review hardening', () => {
  it('a scheme-less user:secret@host/path is refused, never displayed', () => {
    expect(parseCredentialUrl('user:fake-secret@github.com/o/r.git')).toBeNull();
    const r = resolveVcsCredential(member({}), 'user:fake-secret@github.com/o/r.git');
    expect(r).toMatchObject({ ok: false, reason: 'url_invalid' });
    expect(JSON.stringify(r)).not.toContain('fake-secret');
  });

  it('the fix text never quotes an unsafe path segment', () => {
    const fix = provisionFixFor('m', 'github', parseCredentialUrl('https://github.com/a%22b%0Ac/r.git')!);
    expect(fix).toBe('provision_vcs_auth(member_name="m", provider="github", label="github", scope_url="https://github.com", ...)');
  });

  it('two scope strings for one path (trailing slash): the resolver picks exactly what git uses', () => {
    const a = member({
      aa: { provider: 'github', scopeUrl: 'https://github.com/contoso', memberScoped: true },
      zz: { provider: 'github', scopeUrl: 'https://github.com/contoso/', memberScoped: true },
    });
    const url = 'https://github.com/contoso/app.git';
    // Git emits 'https://github.com/contoso' before 'https://github.com/contoso/'
    // (same specificity, string order), so the later group ('zz') wins -- not
    // the alphabetically first label.
    expect(gitChoice(a, url)).toBe('zz');
    expect(resolveVcsCredential(a, url)).toMatchObject({ ok: true, label: 'zz' });
  });

  it('a legacy helper excluded for isolation is named as still used by git', () => {
    const a = member({
      'azure-devops': { provider: 'azure-devops', scopeUrl: 'https://dev.azure.com' },
      orgb: { provider: 'azure-devops', scopeUrl: 'https://dev.azure.com/orgb', memberScoped: true },
    });
    const r = resolveVcsCredential(a, 'https://dev.azure.com/orga/p/_git/r');
    expect(r.ok).toBe(false);
    if (r.ok) return;
    expect(r.message).toContain('Git on this member still falls back to that machine-wide legacy helper');
    expect(gitChoice(a, 'https://dev.azure.com/orga/p/_git/r')).toBeNull();
  });

  it('the provider default reports no record rather than a legacy helper', () => {
    const r = resolveVcsCredential(makeTestAgent({ friendlyName: 'm0', vcsProvider: 'github' }), 'https://github.com/o/r');
    expect(r).toMatchObject({ ok: true, memberScoped: null });
    if (r.ok) expect(describeVcsCredential(r)).toContain('no record on the member');
  });
});
