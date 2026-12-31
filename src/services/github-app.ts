import crypto from 'node:crypto';
import fs from 'node:fs';
import { describeErrorCause, redactFreeText } from '../utils/describe-error-cause.js';

const GITHUB_API = 'https://api.github.com';

/**
 * Read and validate a PEM private key file.
 */
export function loadPrivateKey(keyPath: string): string {
  if (!fs.existsSync(keyPath)) {
    throw new Error(`Private key file not found: ${keyPath}`);
  }
  const key = fs.readFileSync(keyPath, 'utf-8').trim();
  if (!key.startsWith('-----BEGIN')) {
    throw new Error('Invalid private key: file does not start with -----BEGIN');
  }
  return key;
}

/**
 * Create a JWT for GitHub App authentication (RS256).
 * Valid for 10 minutes, backdated 60 seconds for clock skew.
 */
export function createAppJWT(appId: string, privateKey: string): string {
  const now = Math.floor(Date.now() / 1000);
  const header = Buffer.from(JSON.stringify({ alg: 'RS256', typ: 'JWT' })).toString('base64url');
  const payload = Buffer.from(JSON.stringify({ iat: now - 60, exp: now + 600, iss: appId })).toString('base64url');
  const signature = crypto.sign('sha256', Buffer.from(`${header}.${payload}`), privateKey).toString('base64url');
  return `${header}.${payload}.${signature}`;
}

async function githubGet(path: string, jwt: string): Promise<{ ok: boolean; status: number; data: any }> {
  try {
    const res = await fetch(`${GITHUB_API}${path}`, {
      headers: { Authorization: `Bearer ${jwt}`, Accept: 'application/vnd.github+json' },
    });
    const data = await res.json();
    return { ok: res.ok, status: res.status, data };
  } catch (err: any) {
    throw new Error(
      `GitHub request failed: ${redactFreeText(String(err?.message ?? err), [jwt])}${describeErrorCause(err, [jwt])}`,
    );
  }
}

/** The default branch of `owner/name`, asked with the App itself. Throws when it does not answer. */
export async function readDefaultBranch(appId: string, privateKey: string, installationId: number, repo: string): Promise<string | null> {
  const { token } = await mintGitToken(appId, privateKey, installationId, [repo], { metadata: 'read' });
  const r = await githubGet(`/repos/${repo}`, token);
  return r.ok && typeof r.data?.default_branch === 'string' && r.data.default_branch ? r.data.default_branch : null;
}

/**
 * Verify GitHub App connectivity: authenticate as the app, then check the installation exists.
 */
export async function verifyAppConnectivity(
  appId: string,
  privateKey: string,
  installationId: number,
): Promise<{ ok: boolean; error?: string; appName?: string; orgName?: string }> {
  const jwt = createAppJWT(appId, privateKey);

  const appRes = await githubGet('/app', jwt);
  if (!appRes.ok) {
    return { ok: false, error: `GET /app failed (${appRes.status}): ${appRes.data?.message ?? 'unknown error'}` };
  }

  const installRes = await githubGet(`/app/installations/${installationId}`, jwt);
  if (!installRes.ok) {
    return { ok: false, error: `Installation ${installationId} not found (${installRes.status}): ${installRes.data?.message ?? 'unknown error'}` };
  }

  return {
    ok: true,
    appName: appRes.data.name,
    orgName: installRes.data.account?.login,
  };
}

/**
 * Map fleet access levels to GitHub App installation token permissions.
 */
export function mapAccessLevel(level: string): Record<string, string> {
  // 'discussions' is a fine-grained GitHub App permission (like 'issues' or
  // 'pull_requests') that gates the Discussions GraphQL API (gh api graphql,
  // the github-discussions-faq skill). Requesting it here only succeeds once
  // the App's OWN permission set (github.com App settings -> Permissions,
  // an org-admin action outside this codebase's reach) includes Discussions
  // and the installation has accepted that grant -- otherwise mintGitToken's
  // POST /access_tokens call 422s. Scoped to 'issues' and 'full' since those
  // are the community/collaboration-oriented levels; 'read'/'push'/'push+pr'/
  // 'admin' stay code-access-only.
  //
  // 'workflows' is likewise a fine-grained GitHub App permission (distinct
  // from 'actions') that gates pushing changes to .github/workflows/**.
  // Requesting it here only succeeds once the App's own permission set
  // includes Workflows and the installation has accepted that grant --
  // same constraint as 'discussions' above. Granted on 'push', 'push+pr',
  // 'admin' and 'full' (any level that can push commits), since without it
  // GitHub rejects any push touching workflow files with "refusing to allow
  // a GitHub App to create or update workflow ... without workflows
  // permission", regardless of git_access level.
  //
  // 'vulnerability_alerts' (Dependabot alerts) and 'security_events' (code
  // scanning alerts) are fine-grained App permissions too; same constraint as
  // above: the App must hold BOTH or the mint 422s. Granted on 'security' and
  // 'full' only. Secret scanning is deliberately not requested by any level.
  //
  // 'actions' on 'push+pr' lets the agent re-run failed CI jobs
  // (gh run rerun --failed) on its own PRs.
  const levels: Record<string, Record<string, string>> = {
    read: { contents: 'read', metadata: 'read' },
    push: { contents: 'write', metadata: 'read', workflows: 'write' },
    'push+pr': { contents: 'write', pull_requests: 'write', metadata: 'read', workflows: 'write', actions: 'write' },
    admin: { contents: 'write', administration: 'write', actions: 'write', metadata: 'read', workflows: 'write' },
    issues: { issues: 'write', pull_requests: 'write', discussions: 'write', metadata: 'read' },
    review: { contents: 'read', pull_requests: 'write', issues: 'write', checks: 'write', metadata: 'read' },
    security: { vulnerability_alerts: 'write', security_events: 'write', metadata: 'read' },
    full: { contents: 'write', administration: 'write', issues: 'write', pull_requests: 'write', actions: 'write', discussions: 'write', metadata: 'read', workflows: 'write', vulnerability_alerts: 'write', security_events: 'write' },
  };
  return levels[level] ?? levels.read;
}

/**
 * Mint a scoped, short-lived installation access token.
 */
export async function mintGitToken(
  appId: string,
  privateKey: string,
  installationId: number,
  repos: string[],
  permissions: Record<string, string>,
): Promise<{ token: string; expiresAt: string }> {
  const jwt = createAppJWT(appId, privateKey);

  if (repos.some(r => r !== '*' && !/^[\w.-]+\/[\w.-]+$/.test(r))) {
    throw new Error('Invalid repo name format');
  }

  // repos are "owner/name" — GitHub API wants just the name part
  const repoNames = repos.filter(r => r !== '*').map(r => r.split('/').pop()!);

  const body: Record<string, unknown> = { permissions };
  if (repoNames.length > 0) {
    body.repositories = repoNames;
  }

  let res: Response;
  let data: any;
  try {
    res = await fetch(`${GITHUB_API}/app/installations/${installationId}/access_tokens`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${jwt}`,
        Accept: 'application/vnd.github+json',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(body),
    });
    data = await res.json();
  } catch (err: any) {
    // Node's fetch hides the real reason (ECONNRESET, ENOTFOUND, cert...) in err.cause.
    const secrets = [jwt, privateKey];
    throw new Error(
      `Token mint request failed: ${redactFreeText(String(err?.message ?? err), secrets)}${describeErrorCause(err, secrets)}`,
    );
  }
  if (!res.ok) {
    // GitHub returns 422 (not 403) when the installation token request asks
    // for a permission the App's own permission set doesn't grant -- e.g.
    // "The permission 'workflows' is not granted to this installation" or
    // the generic "The permissions requested are not granted to this
    // installation.". Surface an actionable, operator-facing referral naming
    // the requested permission(s) and the App/installation involved, instead
    // of the raw API text -- and do NOT retry with a reduced permission set;
    // silently dropping permissions would mask the misconfiguration.
    if (res.status === 422 && typeof data?.message === 'string' && /permission/i.test(data.message)) {
      const requested = Object.keys(permissions).join(', ');
      throw new Error(
        `GitHub App ${appId} (installation ${installationId}) is not granted one or more of the requested ` +
        `permissions [${requested}]: ${data.message} An org admin must grant these permissions under the ` +
        `App's settings (GitHub -> Settings -> Developer settings -> GitHub Apps -> [this app] -> Permissions & events), ` +
        `then accept the resulting installation permission-update request, before this operation can succeed.`,
      );
    }
    const clock = res.status === 401 && /exp|iat|clock|time/i.test(String(data?.message ?? ''))
      ? ' Hint: the JWT expiry/issued-at was rejected; check the host clock is in sync (NTP).'
      : '';
    throw new Error(`Token mint failed (${res.status}): ${data?.message ?? 'unknown error'}${clock}`);
  }

  return { token: data.token, expiresAt: data.expires_at };
}
