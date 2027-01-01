<!-- llm-context: Design doc for fleet's git authentication system -- scoped token provisioning via GitHub Apps, PATs, Bitbucket, and Azure DevOps. Read when a user asks how to give members git access, how tokens are scoped, or how credentials are managed. -->
<!-- keywords: git auth, GitHub App, PAT, Bitbucket, Azure DevOps, token, scope, provision, revoke, credential, push, pull, clone -->
<!-- see-also: ../README.md (step-by-step git auth setup), design-vcs-auth-onboarding.md (onboarding flow) -->

# Design: Git Authentication for Fleet Members

## Problem

Fleet members need git access (clone, push, force-push, issue management) across multiple git hosts (GitHub, Azure DevOps, Bitbucket, GitLab). Without a standardized provisioning path, git credentials land on members ad hoc and cannot be scoped per member role.

Key requirements:
- **Multi-host**: Same abstraction across GitHub, Azure DevOps, Bitbucket, GitLab, self-hosted
- **Scoped permissions**: Read-only members shouldn't be able to push; dev members shouldn't force-push to main
- **Short-lived tokens**: Compromised member = limited blast radius
- **Zero user plumbing**: Users declare intent ("this member needs read access"), fleet handles the rest
- **Audit trail**: Every token mint logged with member name, scope, timestamp

## Design

### User-Facing Config

Members declare git access in their registration or member config:

```yaml
members:
  code-analyst:
    host: 192.168.1.13
    work_folder: /Users/akhil/git/ApraPipes
    git_access: read
    git_repos: [Apra-Labs/ApraPipes]

  feature-dev:
    host: 192.168.1.13
    work_folder: /Users/akhil/git/ApraPipes
    git_access: push
    git_repos: [Apra-Labs/ApraPipes]

  release-bot:
    host: 192.168.1.14
    work_folder: /home/deploy/releases
    git_access: admin
    git_repos: ["*"]

  project-mgr:
    host: local
    work_folder: C:\akhil\project-tracking
    git_access: issues
    git_repos: [Apra-Labs/ApraPipes, Apra-Labs/apra-lic-mgr]
```

### Access Levels

| Level | Git operations | Non-git |
|---|---|---|
| `read` | clone, pull, fetch, blame, log | - |
| `push` | read + push to branches (branch protection blocks main/force-push) | - |
| `admin` | read + push + force-push + tags + releases | CI/CD triggers |
| `issues` | - (no code access) | issues, PRs, projects, comments |
| `full` | admin + issues | Everything |

Any level that can push commits (`push`, `push+pr`, `admin`, `full`) also
requests the fine-grained `workflows` GitHub App permission, distinct from
`actions`, so a member with one of those levels can push a change under
`.github/workflows/**`. Without it, GitHub rejects the push outright
("refusing to allow a GitHub App to create or update workflow ... without
workflows permission") regardless of which of those levels minted the token
-- there is no level that grants push but withholds `workflows`. `issues`
stays code-access-only and never requests it. Like `discussions`
(also scoped to `issues`/`full`), requesting `workflows` only succeeds once
the App's own permission set (an org-admin action outside this codebase's
reach) has granted Workflows and the installation has accepted that grant --
this constraint holds independent of which fleet access level requests it.

A token-mint request for a permission the App's own permission set doesn't
grant fails with an HTTP 422 (not 403), distinguishable by GitHub's
"not granted to this installation" message text. On that specific failure,
`mintGitToken` surfaces an actionable operator referral naming the missing
permission(s) and the App/installation involved -- instead of the raw API
text -- and never silently retries with a reduced permission set: quietly
dropping a requested permission would mask the misconfiguration rather than
surface it. Any code that classifies a push rejection caused by a missing
fine-grained permission (as opposed to an expired/invalid credential) must
treat it as a **permission-scope** failure, not a re-mintable auth failure --
re-minting reproduces the exact same permission set and cannot fix it. See
`runner-error-classification.md` and `dispatch-reliability-hardening.md` for
how the fleet-sprint orchestrator's git-failure classifier and post-dispatch
handling route this case.

### VCS provider resolution

A member's VCS provider (`github` | `bitbucket` | `azure-devops` | `none`)
determines which credential backend `provision_vcs_auth` targets and which
PR-shaped command `fleet-sprint` builds for it. `register_member` accepts an
explicit `vcs_provider`; when omitted, registration reads the member's git
`origin` remote (best effort) and maps its host to a provider
(`github.com` -> `github`, `bitbucket.org` -> `bitbucket`, `dev.azure.com` /
`*.visualstudio.com` -> `azure-devops`). A GitHub Enterprise host has no
fixed domain and is never auto-detected -- register those members with an
explicit `vcs_provider`.

Auto-detection commonly fails at registration time, because the ordinary
flow is register-then-clone: the member's work folder has no git repo yet,
so there is no `origin` to read. Registration still succeeds in that case
(a missing VCS provider does not block onboarding), but emits a loud warning
that the member cannot push or open a PR until one is set. There are three
ways to resolve it after the fact: call `provision_vcs_auth` with an explicit
`provider` (this also records `vcsProvider` as a side effect of provisioning
credentials); call `update_member` with `vcs_provider` set, to record the
provider directly without provisioning credentials; or rely on
`fleet-sprint`'s dispatch-time fallback, which re-attempts the same
remote-based detection once a git remote exists and self-heals the
registry entry automatically. Re-registering the same folder path is
rejected as a duplicate registration, so it is never the remedy for a wrong
or missing auto-detect.

### Backend: GitHub App Token Minting

For GitHub-hosted repos, use a **GitHub App** installed on the org.

```
+---------------------------------------------+
|  apra-fleet-app (GitHub App)                |
|  Installed on: the org                      |
|  App private key stored on PM/master        |
|                                             |
|  Max permissions (app-level):               |
|  - contents: write                          |
|  - issues: write                            |
|  - pull_requests: write                     |
|  - actions: write                           |
|  - administration: write                    |
+--------------+------------------------------+
               |
  PM mints scoped tokens per member at runtime:
               |
               +--> code-analyst:  { contents: read,  repos: [ApraPipes] }
               +--> feature-dev:   { contents: write, repos: [ApraPipes] }
               +--> release-bot:   { contents: write, admin: write, repos: [*] }
               +--> project-mgr:   { issues: write, pull_requests: write }
```

**Token minting flow:**

```typescript
// Using @octokit/app
import { App } from "@octokit/app";

const app = new App({
  appId: FLEET_GITHUB_APP_ID,
  privateKey: FLEET_GITHUB_APP_KEY,
});

async function mintGitToken(agent: Agent): Promise<string> {
  const octokit = await app.getInstallationOctokit(installationId);

  const { token } = await octokit.request(
    "POST /app/installations/{installation_id}/access_tokens",
    {
      installation_id: installationId,
      repositories: agent.git_repos,          // scoped to specific repos
      permissions: mapAccessLevel(agent.git_access),  // scoped permissions
    }
  );

  return token;  // valid for 1 hour
}

function mapAccessLevel(level: string): Record<string, string> {
  switch (level) {
    case "read":   return { contents: "read" };
    case "push":   return { contents: "write" };
    case "admin":  return { contents: "write", administration: "write", actions: "write" };
    case "issues": return { issues: "write", pull_requests: "write" };
    case "full":   return { contents: "write", administration: "write", issues: "write", pull_requests: "write", actions: "write" };
  }
}
```

**Credential deployment to member:**

```typescript
async function provisionGitAuth(agent: Agent): Promise<void> {
  const token = await mintGitToken(agent);

  // Configure git credential helper on the member
  await agent.executeCommand(
    `git config --global credential.helper '!f() { echo "password=${token}"; }; f'`
  );

  // Or more robustly, write a credential helper script
  await agent.executeCommand(`cat > ~/.fleet-git-credential << 'EOF'
#!/bin/sh
echo "protocol=https"
echo "host=github.com"
echo "username=x-access-token"
echo "password=${token}"
EOF
chmod +x ~/.fleet-git-credential
git config --global credential.helper ~/.fleet-git-credential`);
}
```

> As implemented, the helper is NOT registered in the global (or any) git config:
> several members can run as one OS user on one host, and a global entry was shared
> and overwritten by each of them. `provision_vcs_auth` writes one helper file per
> member AND label (`.fleet-git-credential-<label>.<member id>` in the member home)
> and records it on the member (`vcsCredentials`). Every fleet dispatch to the member
> (execute_command, execute_prompt, vcs_credential_exec) prepends a statement that
> sets `GIT_CONFIG_PARAMETERS` for that one command, registering exactly that
> member's helpers per scope URL, so every git it starts -- in the clone, a worktree,
> or bd/dolt's own cache repository -- finds them. See `src/services/vcs-git-env.ts`.
>
> When a token's recorded expiry passes, the server removes the helper and its record. A
> GitHub App token leaves a mark on the member (`expiredAppSignIns`: label, scope, expiry; no
> token), so a sprint launch can tell it from a token a person deployed and mint a new one.
> The mark is not a credential; a new sign-in for that scope or label, or a revoke, removes it.
>
> The `gh` CLI is different: it keeps one login per OS user, so a GitHub deploy
> runs `gh auth login` only for label `github` on a remote member no other
> registered member shares, unless the caller passes `gh_login: true` (or never,
> with `false`). A local member's gh login is the operator's own and is left
> alone by default. A different access level or repo set is provisioned under
> its own label and used per call through `vcs_credential_exec`, which changes
> no host-wide identity. See `ghLoginDecision` in `src/services/vcs/github.ts`.
>
> Consequence: because nothing is in git config, a git command run on a member
> host OUTSIDE a fleet dispatch (an interactive shell, cron, another tool) gets no
> fleet credential. Run it through `execute_command` or `vcs_credential_exec`.
> Each helper value is `!'<home>/<file>'` with the home expanded by the member
> shell and single-quote-escaped for both the helper shell and
> `GIT_CONFIG_PARAMETERS`, so a home holding an apostrophe or a space works.
> A legacy entry (deployed by an older release, still in the member's record) is
> registered too, from its shared legacy file, on a scope that also has a
> member-scoped helper: the prefix resets that scope's global list, which would
> otherwise hide it. Scope groups go from the least to the most specific scope
> URL (each group starts with a reset, and git applies every matching
> credential.<url> entry in order, so the most specific matching scope wins);
> within one scope, the provider-named label first, then alphabetical, either
> kind.
>
> Choosing a credential by URL: `vcs_credential_exec` takes `url` instead of
> `label` and picks, server-side, the credential git uses for that URL -- the
> member's credentials for the URL's provider (github.com, bitbucket.org,
> dev.azure.com, *.visualstudio.com, or a self-hosted host the member holds a
> credential scoped to) whose scope covers it, the most specific scope first,
> then the order above. Git and this resolver share one matcher and one
> ordering (`src/services/vcs-credential-resolve.ts`), so they cannot pick
> different credentials. A machine-wide legacy helper is never chosen when the
> member has its own credential on that host; with no covering credential the
> call is refused (`no_matching_credential`) naming the provision_vcs_auth
> call that adds one. The sprint engine (Publish PR, the VCS preflight probe,
> the CI gate) passes the origin URL it acts on and logs the credential used
> (label, scope, member-scoped, expiry -- never the token).

#### Upgrading from 0.4.5 or older

Releases up to 0.4.5 registered the helper in the per-OS-user global git config
(`credential.<scope>.helper` = `""` then `<home>/.fleet-git-credential-<label>[.bat]`),
so plain git anywhere on that user got the fleet token. After the upgrade:

- Fleet dispatches keep working; nothing to do.
- The first re-provision of each such label (a sprint preflight does this
  automatically) removes from that global key ONLY fleet's own value, and the
  empty `""` entry when no other value is left. Any other value on the key (for
  example `!gh auth git-credential`) and every other key stay as they are. When
  another registered member runs as the same host user, nothing is removed:
  the key is kept for that member, but fleet no longer refreshes the file it
  points at, so a GitHub App token in it expires within about an hour.
- `provision_vcs_auth` says which happened: a `[WARN] Upgrade:` line and
  `structuredContent.legacyGlobalHelper.outcome` (`removed`, `kept_for_member`,
  `not_present`, `failed`). `revoke_vcs_auth` prints the same line;
  `remove_member` and the expiry cleanup log it.
- gh: a local member, and a member sharing its host user, no longer logs gh in by
  default (`metadata.ghCliAuth` says so); pass `gh_login: true` to opt in.

To keep host git and dolt (your shell, cron, hooks) authenticated, run the
supported command once:

```bash
apra-fleet operator-auth github
```

It replaces fleet's stale legacy helper value on the global key with a
refreshing on-demand helper (`apra-fleet git-credential`), mints a fresh App
token whenever git asks, and is idempotent. No hourly 401.

Design notes for `operator-auth github` / `git-credential`:

- `git-credential` needs no running server: it mints from the stored GitHub App
  config and PEM. The token is cached owner-only (mode 0600) and re-minted inside
  a 5-minute expiry margin. Only `get` for github.com HTTPS answers; `store`,
  `erase` and other hosts are no-ops, and the token goes only to stdout.
- The key is rewritten to: empty reset value, then the quoted
  `!<self> git-credential --label <label>` helper, then any other values (inner
  reset values dropped). git uses the first helper that answers, so a stale
  foreign value can no longer answer ahead of it. The reset means GCM and system
  helpers are turned off for all github.com HTTPS for that OS user, not just for
  fleet repositories. Run `operator-auth github --remove` to undo it.
- Members never use it. Once it is set up, every dispatch to a local member
  (which shares this global config) resets the `https://github.com` helper list
  first, unless the member has its own helper for exactly that scope. A local
  member with no GitHub credential of its own then fails to authenticate
  instead of pushing with the operator's token: give it one with
  `provision_vcs_auth`.
- With no `--repos`, the token covers the whole installation (the repositories
  field is omitted from the mint request).
- Fleet never hands the token to a caller: `operator-auth exec` puts it only in
  its child's environment and redacts it from the child's output, and
  `git-credential` answers only git.
- Trust boundary: a member process runs as the same OS user as the operator, so
  it can still read the App key under the fleet data dir or run
  `git-credential` / `operator-auth exec` itself. The member reset above stops
  silent fallthrough to the operator token, not a deliberate same-user read.
  For a hard boundary, run members as another OS user or on another host.

#### Operator credentials

`gh` has no helper hook. For gh in your shell or unattended automation, run it
through fleet, which sets a fresh `GH_TOKEN` in gh's environment only. gh's
output is piped back with that token redacted (so `exec -- gh auth token`
prints only the marker), the exit code is gh's, and no shell parses the
command: on Windows a `.cmd` shim such as npm needs an explicit `cmd /c`.

```bash
apra-fleet operator-auth exec -- gh pr list
```

A gh login made by `provision_vcs_auth` is a snapshot and is not refreshed, except
when the token comes from a live secret: each renewal that writes a new token to the
member also logs gh in with it. `revoke_vcs_auth` does not sign gh out: gh keeps the
last token until that token expires.

Alternative (manual, not refreshing beyond the member's own 1-hour token file):
register a member's own helper file in the global config yourself. Fleet rewrites
the file in place on every re-provision, but it only holds the member's token,
which for a GitHub App expires after about 1 hour, so this recipe stops working
between re-provisions. Fleet never touches this entry. POSIX (Linux, macOS):

```bash
git config --global --add credential.https://github.com.helper \
  '!'"'$HOME/.fleet-git-credential-github.<member id>'"
```

Windows (PowerShell; Git Bash is the same with `$(cygpath -m "$HOME")`):

```powershell
git config --global --add credential.https://github.com.helper `
  ("!'" + ($env:USERPROFILE -replace '\\','/') + "/.fleet-git-credential-github.<member id>.bat'")
```

Use the member's id (`member_detail`), the credential's scope URL and label. If
the home path contains an apostrophe, write it as `'\''` inside the quotes.
`revoke_vcs_auth` and `remove_member` delete that file; then remove the entry
too (`git config --global --edit`).

### Backend: Azure DevOps

Use an **Azure AD App Registration** (Service Principal):

```typescript
// Using @azure/identity + azure-devops-node-api
const credential = new ClientSecretCredential(tenantId, clientId, clientSecret);
const token = await credential.getToken("499b84ac-1321-427f-aa17-267ca6975798/.default");

// Deploy to member as PAT-style credential
await agent.executeCommand(
  `git config --global credential.helper '!f() { echo "password=${token.token}"; }; f'`
);
```

### Backend: Bitbucket

Use a **Bitbucket OAuth Consumer** or **Repository Access Token**:
- OAuth Consumer: org-level, token minting via client_credentials grant
- Repository Access Token: per-repo, created via Bitbucket API, scoped permissions

### Backend: Self-hosted / GitLab

- GitLab: **Project Access Tokens** or **Group Access Tokens** via API
- Self-hosted: SSH keys (fallback -- no token API available)

### Token Lifecycle

```
Member startup / first git operation
        |
        v
  PM mints scoped token (1hr TTL)
        |
        v
  Deploy credential to member via execute_command
        |
        v
  Member uses git normally (clone/push/etc)
        |
        v
  Token nearing expiry? Auto-refresh before next git operation
        |
        v
  Member deregistered? Token expires naturally (1hr max)
```

Each provision schedules a cleanup timer for its label at the token expiry.
Timers live in the fleet server process that provisioned, while the member
registry is shared on disk by every server process on the host. A timer
therefore revokes only when the label's record still holds the expiry it was
scheduled for: after a re-provision from another process the record carries
the newer token's expiry and the stale timer leaves that token in place
(`src/services/credential-cleanup.ts`). Re-provisioning never revokes the
replaced token at GitHub; it stays valid until it expires.

### MCP Tool Interface

The tool is `provision_vcs_auth` (`src/tools/provision-vcs-auth.ts`), with
`revoke_vcs_auth` as its counterpart. Its input carries a member identifier
plus a `provider` (`github` | `bitbucket` | `azure-devops`), an optional
credential `label` and `scope_url`, and a per-provider credential group:

- **GitHub**: `github_mode` (`github-app` | `pat`), `token`, and the
  `git_access` / `repos` overrides for the GitHub App path.
- **Bitbucket**: `api_token`, `workspace`. No email is needed; git uses the fixed username `x-bitbucket-api-token-auth`. Store the token under the FIXED secret name `bitbucket_api_token` (not configurable, no fallback).
- **Azure DevOps**: `org_url`, `pat`, `pat_expires_at`.

Secret-bearing fields accept a `{{secret.NAME}}` token, resolved from the
credential store server-side so no secret passes through a model's context.

### Structured provisioning responses

`provision_vcs_auth`, `provision_auth` (the LLM-credential counterpart) and
`member_reservation` all return a structured MCP result (an `ok`/`failed`
discriminator, a machine-readable `reason` code, and tool-specific fields)
rather than emoji-prefixed prose. This matters for any orchestrator-side
consumer: `reason` values include benign-but-not-fully-successful outcomes
(for example `provision_auth`'s `skipped_local_member`) that still report
`ok: true`, so a consumer that only checks `ok` cannot distinguish "actually
provisioned" from "correctly skipped." Always branch on `reason` before
falling back to the generic `ok`/`failed` split. Any caller that stubs these
tools in a test must stub the structured shape (`{ text, structuredContent }`),
not the old string return -- a stub still shaped like the old prose return
passes type-checking (both are just objects) but throws at the first
`.structuredContent.ok` read, and if that call site is wrapped in a
best-effort `catch`, the throw is silently swallowed and the mismatch never
surfaces as a test failure.

### Server-side credential handoff (`vcs_credential_exec`)

Before this tool existed, the only way an orchestrator-side caller could run
a credential-requiring git/VCS command was to first learn the token itself:
dispatch the deployed git-credential-helper as a member command and parse
`password=<token>` out of the captured stdout. Even dispatched with a
silent flag, the plaintext token still round-trips through a command result
the orchestrator process reads.

`vcs_credential_exec` (`src/tools/vcs-credential-exec.ts`) removes that
round-trip. The caller sends a command containing one of two literal
placeholders where the credential belongs, and the server performs the
whole handoff in one call:

- `{{vcs_token}}` -- a **bare** reference, never inside the caller's own
  quotes. The substituted value arrives already shell-escaped and fully
  quoted for the member's shell, the same convention `execute_command`'s
  `{{secret.NAME}}` tokens use.
- `{{vcs_token_inline}}` -- for a placement **inside the caller's own single
  quotes** (e.g. `'Authorization: Bearer {{vcs_token_inline}}'`). The
  substituted value here is the bare interior escaping only, not the fully
  quoted form -- using `{{vcs_token}}` in that position would double-escape
  the token and produce a broken command. Callers pick whichever placeholder
  matches the syntactic position the token needs to land in.

The handoff itself:

1. Runs the member's deployed credential helper through `strategy.execCommand`
   -- that output is consumed in-process and is never part of this tool's
   result.
2. Substitutes `{{vcs_token}}` with the token, shell-escaped per
   `isPosixShell(agentOs, agentShell)` -- never assumed to be POSIX.
3. Dispatches the substituted command.
4. Redacts any occurrence of the token from stdout/stderr before returning,
   the same defense `execute-command.ts`'s output redaction applies.

The tool refuses any command containing **neither** placeholder, so it
cannot degrade into a second, unguarded `execute_command`. The plaintext
token appears in no field of any result an orchestrator-side caller can
read. `readMemberVcsCredentialToken` (the old prose-scraping path that
dispatched the credential helper as a plain member command and parsed the
token out of its stdout) has been retired from production entirely -- every
caller now routes through `vcs_credential_exec`. `buildCredentialReadCommand`
(the per-shell command string builder `readMemberVcsCredentialToken` used to
call) is kept: it is still `vcs_credential_exec`'s own in-process building
block for constructing the credential-read step of the handoff, so it stays
exported and tested even though nothing outside this tool calls it as a
standalone helper anymore.

An OS/shell combination with no credential-read implementation is a hard
failure, not a soft warning: the tool reports `reason: "unsupported_member_os"`
and refuses to run rather than falling through to a credential-less dispatch
that would silently fail downstream for a less diagnosable reason. Dialect
selection for the substituted command routes through the same
`isPosixShell(agentOs, agentShell)` helper the rest of the codebase uses, so
a Windows member on Git Bash correctly gets POSIX-style escaping rather than
being assumed cmd/PowerShell just because its OS is Windows.

Redaction must cover every exit path the substituted command can take, not
just its successful stdout/stderr -- a dispatch failure that throws (the
`dispatch_failed` catch branch) can still carry the token verbatim inside
the thrown error's own message (many transport layers echo the failed
command back into the error text). A redaction pass applied only to the
success path leaves that throw path as an unguarded leak of exactly the
secret the tool exists to protect.

### Security Properties

| Property | How it's achieved |
|---|---|
| **Least privilege** | Token scoped to declared repos + access level |
| **Short-lived** | 1hr tokens, auto-refreshed |
| **Auditable** | Token minting logged with member, scope, timestamp |
| **Revocable** | Remove member = token expires naturally; revoke app installation for emergency |
| **No secrets on members** | Members never see the app private key, only short-lived tokens |
| **Compromised member** | Max 1hr window, scoped to declared repos only |

### Comparison with Alternatives

| | SSH Keys | PATs | GitHub App (this design) |
|---|---|---|---|
| Per-member scoping | No | Manual | Automatic |
| Token lifetime | Forever | Days-years | 1 hour |
| Multi-host | Same key everywhere | Different per host | Abstracted |
| User effort | Generate + register keys | Generate + distribute tokens | Declare `git_access: push` |
| Revocation | Manual key removal | Manual token revocation | Auto-expires |
| Audit | SSH logs | None built-in | Full mint log |

## Delivery pieces

1. **GitHub App setup** -- create app, install on org, store private key in fleet config (`setup_git_app`, `src/services/github-app.ts`)
2. **`provision_vcs_auth` tool** -- mints scoped token, deploys credential to member; `revoke_vcs_auth` tears it down
3. **Auto-provisioning** -- mint token on member startup or first git operation
4. **Auto-refresh** -- check token expiry before git operations, refresh if needed
5. **Multi-host backends** -- GitHub, Bitbucket, and Azure DevOps adapters behind the same `provision_vcs_auth` interface (`src/services/vcs/`); GitLab is not implemented
6. **Member config** -- `git_access` and `git_repos` fields on `register_member` / `update_member`

## Bitbucket and credential-handling invariants

- **Fixed identity.** Bitbucket auth is an API token only. The deployed git
  helper always uses the username `x-bitbucket-api-token-auth`; REST calls
  (including the fleet-sprint PR create/find/update builders) use
  `Authorization: Bearer` with no username. `email` is optional metadata.
  The secret name is fixed at `bitbucket_api_token`.
- **Two-channel verification.** A deploy is `verified` only if both an
  authenticated REST read of the origin repository and a non-interactive
  `git ls-remote` succeed. Each channel fails with its own named reason. On
  POSIX the token is piped to curl (`-H @-`), so it is not on curl's argv;
  on Windows the GET runs in-process (`Invoke-WebRequest`). In both cases
  the whole command string, token included, is briefly on the argv of the
  outer `bash -c` / `powershell` process that runs it for the length of the
  request -- the same exposure as the credential-helper write itself.
- **Host recognition.** `bitbucket.org` and `ssh.bitbucket.org` are both
  recognised as Bitbucket (anchored matches) for detection and repo parsing.
- **Validate before asking.** Non-secret required fields are validated before
  a missing secret is reported. A missing secret always returns a typed
  `credential_missing` result with the store-it instruction; `non_interactive`
  is accepted and ignored because nothing waits for a secret any more.
- **Probe before provisioning.** For members whose credential cannot be
  re-minted (Bitbucket, Azure DevOps) and for local members, the sprint
  preflight probes the existing credential with a non-interactive
  `git ls-remote` (prompts disabled), caches the result per member per run,
  and logs one typed error. A local member of such a provider shares the
  host's credentials and is never provisioned or self-healed by the sprint;
  if member_detail cannot say whether a member is local, nothing is
  provisioned (typed error `vcs_member_lookup_failed`). GitHub App members,
  local or not, keep the mint-and-refresh path. Azure DevOps members take the
  same probe-first path: they are no longer re-provisioned on every bracket,
  so a PAT rotated in the credential store is picked up only once the old one
  fails its probe -- re-run `provision_vcs_auth` to deploy it sooner.
- **GitHub without an App.** When no GitHub App is configured on the fleet
  server (`reason: app_not_configured`), the sprint uses the GitHub credential
  already deployed on the member (e.g. a personal access token, with
  [these permissions](github-app-setup.md#personal-access-token-instead-of-an-app)) for its push
  and its pull request. Any failure to open the pull request with it is a
  skipped pull request; the sprint keeps its verdict. A configured App whose
  mint fails never falls back to another credential.
- **Upgrading from 0.4.4.**
  - Secret name: the secret is `bitbucket_api_token`. Users who followed the
    older skill doc stored it as `bitbucket_token`; store it again under
    `bitbucket_api_token` (`apra-fleet secret --set bitbucket_api_token`),
    or provisioning fails with a typed error naming the missing entry.
  - Remote members with an HTTPS origin: the first sprint after the upgrade
    probes the old helper (email username), the probe fails, and the member
    is re-provisioned once with the fixed username. With an SSH origin the
    probe passes and the helper is left as is; REST still works because it
    uses only the token.
  - Local members: never rewritten automatically. Re-provision each one by
    hand, once: `provision_vcs_auth member_name=MEMBER provider=bitbucket
    workspace=WORKSPACE api_token={{secret.bitbucket_api_token}}`.
- **Redaction on every path.** `provision_vcs_auth` masks the token in its
  raw, URL-encoded, base64 `user:token` and quote-escaped forms, plus
  Authorization values and GitHub token literals, in both the text and the
  structured message of every result. Known limitation: the generic
  Basic/Bearer pattern also masks plain prose such as "HTTP Basic".
- **PR relaunch is idempotent.** With find-before-create, the open PR for the
  branch is looked up first and updated via PUT; no second PR is created. The
  PR URL is logged on open and update.
- **Failure vocabulary.** A transient read failure is distinguished from an
  absent credential; remedy text follows the target remote's provider; 410 and
  403 responses carry hints; a no-op self-heal does not retry.
