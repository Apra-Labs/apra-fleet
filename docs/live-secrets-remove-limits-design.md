# Live secrets: removing the two temporary limits (design)

Status: design, for review before any implementation builds on it.

Two limits are described in [secret-variables.md](secret-variables.md#live-secrets),
LIMITS items 1 and 2:

1. A live secret works only in `execute_command` and the KB. Every other
   `{{secret.NAME}}` field refuses it.
2. `apra-fleet secret --live` is refused on a remote member's install.

The owner requires both limits to go: a live secret must work like a static secret
everywhere. Section 1 covers limit 1, section 2 covers limit 2. Each section ends with
the tests the implementation must add and an implementation plan.

Terms used below:

- **Mint**: run the live secret's helper through the live token cache
  (`getLiveTokenDetail` in `src/services/live-secret-cache.ts`). A cached token is
  handed out while its remaining lifetime is at least T (`liveRefreshAt`); below T a
  new one is minted first. Failed runs back off (10 s doubling to 5 min). A failed
  mint is a `LiveSecretError`, whose message is leak-free by contract.
- **Resolve per use**: the caller saves only the secret NAME and mints each time it
  needs the value. Nothing holding the value is written anywhere.
- **Store plus renewal**: the value has to sit in a file the fleet server does not
  read itself (a file on a member). The caller records the NAME and the token's
  `refreshAt`, and the fleet server writes a new value before the old one runs out.
- **Refuse with a reason**: the field keeps refusing a live secret, with a text that
  says why and what to use instead.

---

## 1. Every `{{secret.NAME}}` caller

### 1.1 How the list was made

Reproduce the caller list with:

```bash
grep -rnE "credentialResolve\(|resolveCommandSecret\(|lookupLiveSecret\(|findSecretTokens\(|hasSecretToken\(" src --include=*.ts
```

Every place that turns a `{{secret.NAME}}` placeholder (or a secret NAME given in
another form) into a value goes through one of these functions. Lines were read at
commit `f3570b5dd` of this branch. Rows that are not consumers of a value (the token
grammar itself, the live secret machinery, listing and status tools) are in 1.3 so
the grep output is fully accounted for.

The refusal every non-live-aware caller hits today is in `credentialResolveLocal`,
`src/services/credential-store.ts:1634-1635`: `credentialResolve` returns
`{ denied: "... is a live secret: only execute_command and the KB provider can use
it ..." }` for a live record.

### 1.2 Consumers and the chosen approach

The rule that decides the approach for each caller:

- The value is used inside the fleet server at the moment of use (an SSH connect, a
  JWT signature, an e-mail send): **resolve per use**. This is what a static secret
  already behaves like from the user's side, and nothing expiring is ever saved.
- The value must sit in a file on a member that the member's programs read without
  asking the fleet server (the git credential helper): **store plus renewal**, driven
  by the fleet server, because a remote member has no way to call back for a value
  (remote members have no secret store on the orchestrator side).
- The llm kind: **refuse with a reason**, as the owner already decided (see 1.2.9).

| # | Caller (file:line) | Field | What it does with the value today | Saved? | Approach |
|---|---|---|---|---|---|
| 1 | `src/tools/execute-command.ts:152`, `:161` (via `resolveCommandSecret`, `src/services/live-secret-cache.ts:405-410`) | `command`, `restart_command` | Substitutes it, shell-escaped, into the command run on the member | No (only a long_running task's owner-only command files while it runs) | Already works: keep |
| 2 | `src/services/knowledge/http-provider.ts:648`, `src/services/knowledge/kb-config.ts:326`, `src/tools/kb-setup.ts:226-245` | KB config `token` | Sends it as the bearer token of each KB call; kb_setup only checks policy | No | Already works: keep |
| 3 | `src/services/provision-auth-kinds.ts:229`, `:243` (`readSecret`, `resolveValue`) | `provision_kb_auth` `secret` (a NAME) | Mints and pushes a copy with its expiry to a remote member; fleet-sprint renews it on a timer | Copy on the member, with expiry | Already works: keep |
| 4 | `src/tools/register-member.ts:293`, `:298` (explicit live refusal), `:301` | `password` | Resolves, then stores the password encrypted in the member registry (`encryptedPassword`); `src/services/ssh.ts:98-99` decrypts it at each SSH connect | Yes, registry | Resolve per use |
| 5 | `src/tools/update-member.ts:163`, `:168` | `password` | Same as 4 | Yes, registry | Resolve per use |
| 6 | `src/tools/provision-vcs-auth.ts:39`, `:46` (`resolveSecretField`, called at `:406`) | `token`, `api_token` | Writes it into the per-member, per-label git credential helper file on the member | Yes, file on the member | Store plus renewal |
| 7 | `src/tools/setup-git-app.ts:31`, `:33` | `private_key_path` | PEM content or a path; the key is copied to the fleet dir (`STORED_KEY_PATH`) and read back by `loadPrivateKey` at `src/services/vcs/github.ts:109`, `src/cli/operator-auth.ts:177`, `src/services/cloud-order-device.ts:101` | Yes, key file on the orchestrator | Resolve per use |
| 8 | `src/providers/email/index.ts:44` (`resolveSecret`, called from `src/tools/send-email.ts:150`) | e-mail provider credential | Used as the provider API credential for one send | No | Resolve per use |
| 9 | `src/tools/provision-auth.ts:701`, `:707` | `provision_llm_auth` `api_key` | Writes the key on the member (credential file or env profile) | Yes, on the member | Refuse with a reason (owner decision, kept) |
| 10 | `src/cli/auth.ts:108` | `apra-fleet auth --oauth/--api-key` `secret.NAME` / `--secret NAME` | Writes the LLM token into the provider credential file or shell profiles | Yes, on this machine or a member | Refuse with a reason (same rule as 9) |
| 11 | `src/services/cloud-order-device.ts:85` (`mayRenewAccess`) | stored `bitbucket_api_token` / `azdevops_pat` (a fixed NAME) | Only checks that a usable value exists (`'plaintext' in stored`); the value is not used | No | Resolve per use, without a mint (existence check) |

#### 1.2.1 execute_command, the KB, provision_kb_auth (rows 1-3)

Unchanged. They are the reference behaviour: allowedMembers is checked before a
mint, the network check runs before a mint, and a failed mint is `E-LIVE-SECRET`.

#### 1.2.2 register_member and update_member `password` (rows 4, 5)

Today: resolved once, stored encrypted in the registry, decrypted by
`getSSHConfig` (`src/services/ssh.ts:83-103`) at each connect.

Chosen: **resolve per use**. When the password field names a live secret, the
member record stores the NAME (a new optional field, for example
`passwordSecret: string`) and no `encryptedPassword`. `getSSHConfig` becomes async
(its callers `getConnection`, `execStream` and `testAuthConnection` in
`src/services/ssh.ts` are already async) and, for a member with `passwordSecret`,
mints the value with the member's friendly name as the calling member.

Reasons:

- An SSH password is only used at connect time; a pooled connection keeps working
  after the token expires, and a reconnect mints again (cheap: the cache hands out
  the current token while it is fresh).
- Storing the minted value would be a value that expires with no renewal: exactly
  the limit being removed.
- Nothing needs to reach a member: the fleet server is the SSH client.

Rules:

- A live secret must be the whole field: `{{secret.NAME}}` and nothing else. The
  mixed form (text around a placeholder) stays static-only, because it would need
  the surrounding text stored next to the name. The refusal says so. This follows
  the precedent of cloud secrets in `provision_vcs_auth` (`:50-54`).
- The helper contract forbids whitespace in a token, so a password with whitespace
  cannot come from a live secret; it stays a static secret. Documented, not coded
  around.
- register_member still tests the connection before it saves the member: that test
  mints once. A failed mint refuses the registration with `E-LIVE-SECRET` and saves
  nothing.
- allowedMembers is checked before the mint (the member's friendly name). `deny` is
  not applied, exactly as for a static SSH password (secret-variables.md: `deny`
  does not cover sign-ins a person sets up by naming the secret).
- The explicit refusal at `register-member.ts:298` is removed.
- Switching a member from a live password to a static one (or to key auth) clears
  `passwordSecret`, and the reverse clears `encryptedPassword`, so a member never
  has both.

Failure and expiry: a failed mint at connect time fails the connect with the
leak-free `E-LIVE-SECRET` text. It is reported wherever a connect failure is
reported today (the tool's error, `fleet_status` showing the member offline with
that reason). There is no fallback value. An expired token is never handed out: the
cache mints first.

#### 1.2.3 provision_vcs_auth `token` / `api_token` (row 6)

Today: the value is written into the git credential helper file of that member and
label (`gitCredentialHelperWrite`). git on the member runs the helper itself; the
fleet server registers it per dispatch through `GIT_CONFIG_PARAMETERS`
(`vcsGitEnvPrefix`, `src/services/vcs-git-env.ts:73`), so git outside a fleet
dispatch does not see it.

Chosen: **store plus renewal, driven by the fleet server, at dispatch start and
while a dispatch runs**.

- `provision_vcs_auth` mints, deploys as today, and records on the label's
  `VcsCredentialRecord` a new `liveSecret: { name, refreshAt }` field;
  `expiresAt` is the token's expiry (so `checkVcsTokenExpiry` and `member_detail`
  keep working unchanged).
- **Dispatch start**: before `execute_command`, `execute_prompt` and
  `vcs_credential_exec` build their command with `vcsGitEnvPrefix(agent)`, a new
  `renewLiveVcsSignIns(agent)` is awaited. For each label of that member with
  `liveSecret` whose `refreshAt` has passed, it mints and rewrites the helper file
  through the same write path `provision_vcs_auth` uses (the secret channel, no
  value on a command line), then updates `refreshAt` and `expiresAt`. No
  connectivity check and no label reshuffle: only the helper file changes.
- **While a dispatch runs**: a server-side timer per member and label fires at
  `refreshAt` and renews the same way, while an `execute_prompt` to that member is
  running or a `long_running` task started by `execute_command` on it is registered
  as running. It stops when the last of them ends. Delays beyond what a timer can
  hold are capped and an early wake-up only re-arms (the pattern of the KB timer in
  fleet-sprint, docs/knowledge-layer.md "Keeping it fresh during a sprint").
- **Idle members are not written to.** A member with no dispatch gets its new token
  at its next dispatch start. This is enough because git on the member only sees
  the helper inside a fleet dispatch.

Reasons:

- A remote member cannot ask the orchestrator for a value, so the value must be on
  the member before git needs it: resolve per use is impossible here.
- A static token keeps working for a whole dispatch, so the live one must too: that
  is why dispatch-start renewal alone is not enough for long prompts and
  long_running tasks.
- Renewing only around dispatches keeps the fleet from writing to members nobody is
  using and avoids a retry storm against offline members.
- It reuses two existing patterns: the cloud-secret sign-in upkeep
  (`src/services/cloud-secret-signins.ts`, which already rewrites a helper file on a
  member when the value changes) and the KB token timer.

Rules:

- A live secret must be the whole field value, as cloud secrets already must be
  (`provision-vcs-auth.ts:50-54`): only a whole value can be written again.
- allowedMembers is checked before each mint; `deny` is not applied (a sign-in a
  person set up, as for a static token).
- A renewal counts only once the write was confirmed; otherwise `refreshAt` is not
  moved.
- Renewals for one member and label are serialized; concurrent dispatches share one
  mint through the cache.
- `revoke_vcs_auth` and `remove_member` drop the record, which stops its timer and
  any later renewal. A new `provision_vcs_auth` of the label replaces the record.

How a renewed token reaches a member: only by the fleet server rewriting the
member's helper file for that label, over the existing secret-channel write, at
dispatch start or from the dispatch timer. The member never runs the helper and
never sees the live secret's script or bound secrets.

Failure and expiry:

- A failed mint or write at dispatch start does not block the dispatch (it may not
  need git). The tool result carries one warning line:
  `VCS sign-in <label> could not be renewed: <leak-free reason>; git on the member
  may fail once the current token expires at <time>.` The fleet log gets the same
  line.
- A failed timer renewal is logged and retried one minute later while the dispatch
  runs, and left to the next dispatch start after that.
- A live secret that was deleted on the orchestrator fails renewal with its
  not-found text; the record stays until the label is provisioned again or revoked,
  so `member_detail` still shows the sign-in and its expiry.
- A token that expires anyway (member unreachable for longer than its lifetime)
  makes git fail with an auth error on the member, as a static token that expired
  would. fleet-sprint's existing preflight and self-heal re-provision it.

#### 1.2.4 setup_git_app `private_key_path` (row 7)

Today: the PEM is copied into the fleet dir and read back by `loadPrivateKey` at
every GitHub App token mint.

Chosen: **resolve per use**. When `private_key_path` is `{{secret.NAME}}` naming a
live secret, the GitHub App config stores the NAME (for example `privateKeySecret`)
and no key file is written. The three readers (`src/services/vcs/github.ts:109`,
`src/cli/operator-auth.ts:177`, `src/services/cloud-order-device.ts:101`) go
through one new async reader of the App key that mints when the config names a
secret and reads the file otherwise. The calling member is `'*'`, as today.

The token is the **base64 of the PEM text**. The helper contract requires a token
with no whitespace, and a PEM is several lines, so it cannot be returned as is.
setup_git_app and the reader decode the token and require the result to start with
`-----BEGIN`; otherwise the use fails with a fixed text
(`live secret NAME did not return a base64-encoded PEM private key`), which never
quotes the token. A live secret is never taken as a path: a path is not a secret
that expires.

Reasons: the key is only used inside the fleet server to sign a JWT, so nothing
needs saving. The base64 form keeps the documented helper contract unchanged
instead of relaxing it for one caller. A vault-fetched key that the helper renews
on a schedule then rotates without anyone re-running setup_git_app.

Failure: a failed mint fails that GitHub App token mint with the leak-free
`E-LIVE-SECRET` text, in the caller's existing error path (provision, operator
auth, cloud order default-branch lookup, which already logs without quoting the
cause). setup_git_app mints once to verify and saves nothing on failure.

#### 1.2.5 E-mail provider credential (row 8)

Today: `resolveSecret` uses `credentialResolve`, checks the network policy, returns
the value for one send.

Chosen: **resolve per use**. `resolveSecret` resolves through
`resolveCommandSecret` (which already checks allowedMembers before a mint and
covers cloud, live and static secrets), keeps its `deny` check on the returned
`meta.network_policy`, and maps a `failed` result to a thrown leak-free error.
Reason: the value is used once inside the server; this is the same shape as
execute_command. The `deny` check must run before the mint: check the live
record's effective policy (`lookupLiveSecret`) first, as execute_command does, so
a denied secret never causes a mint.

#### 1.2.6 cloud-order-device `mayRenewAccess` (row 11)

Today: `credentialResolve` only to learn whether a usable token exists. With a live
secret it returns `denied`, so the answer is "cannot renew".

Chosen: a live secret shared with the member (`lookupLiveSecret` plus
`liveSecretAllowsMember`) counts as present, **without minting**. The function is a
cheap yes/no; the real use goes through `provision_vcs_auth` (row 6), which mints.
Reason: running a helper to answer a yes/no question would spend a mint and could
block on the helper's timeout.

#### 1.2.7 provision_llm_auth `api_key` (row 9) -- kept as decided

The parent feature's notes (2026-11-22) are authoritative: for the llm kind the
limit is met by resolving the credential per dispatch into the staged env file
(`execute_prompt` `llm_auth_secret_name`), so a live secret works there with no
renewal machinery and nothing saved. `provision_llm_auth api_key` with a live
secret **stays refused** because it stores a value. This design records that and
does not redesign it.

Change: today the refusal is the generic `credentialResolve` text ("only
execute_command and the KB provider can use it"), which becomes wrong once this
work lands. It is replaced with a specific refusal:
`[FAIL] '<name>' is a live secret: provision_llm_auth stores the key on the member,
where a short-lived token would expire. Name the secret per dispatch instead
(execute_prompt llm_auth_secret_name).` Reason code: `secret_variable_denied`, as
today.

Note for the implementation: at the time of writing the per-dispatch resolver
(`llm_auth_secret_name`) is still open work of its own. The refusal text names it;
if it has not landed when this is implemented, the text must still be true, so
name it only once it exists, and until then say that live LLM credentials are not
supported through this tool.

#### 1.2.8 `apra-fleet auth` CLI (row 10)

Same kind and same rule as 1.2.7: it writes the LLM token into a credential file or
shell profile, which a short-lived token would outlive. **Refuse with a reason**,
with the same wording adapted to the CLI, exit 1, writing nothing. The check runs
before `credentialResolve` (with `isLiveSecret`), so the output never depends on
the generic text.

### 1.3 Grep rows that are not value consumers

| File:line | Why it is not a consumer | Action |
|---|---|---|
| `src/services/secret-token.ts:25`, `:36` | The placeholder grammar itself | None |
| `src/services/live-secret-cache.ts:405-410` | `resolveCommandSecret`, the live-aware resolver the approaches above reuse | None |
| `src/services/credential-store.ts:657`, `:1272` | Definitions of `lookupLiveSecret` and `credentialResolve` | None |
| `src/services/credential-store.ts:792`, `:832`, `:841`, `:853` | Parsing a live secret's own script and `--env` bindings; a live secret cannot be bound to another helper (documented rule) | None |
| `src/tools/execute-command.ts:430-432` | Reads live records for the long_running expiry notice, not a value | None |
| `src/tools/execute-prompt.ts:1025` | Refuses any placeholder in a prompt: secrets never reach an LLM prompt | None, by design |
| `src/tools/credential-store-update.ts:30` | Management tool; already refuses a live name (managed through the CLI) | None |
| `src/tools/credential-store-list.ts:25`, `src/tools/check-status.ts:621` | Show live secret metadata, never a value | None |

Callers outside `src` (for example fleet-sprint passing `{{secret.NAME}}` from
`vcs_auth_secret_name` into `provision_vcs_auth`) reach a value only through the
tools above, so they are covered by rows 6 and 9.

### 1.4 Common failure rules

- Every new mint path maps a `LiveSecretError` to its message and anything else to
  a fixed text; helper stdout and stderr never reach a tool result or a log.
- allowedMembers is always checked before a mint, so a refused member never causes
  a helper run.
- Backoff is shared: a helper in backoff fails at once everywhere with the time of
  the next run.
- Every minted token is already masked in logs (`liveTokensForRedaction`).
- The mixed-text form (a placeholder inside other text) stays static-only where the
  approach stores a reference (rows 4, 5, 6, 7), with a refusal that says the live
  secret must be the whole field.

### 1.5 Tests the implementation must add

Each uses a fake helper registered in a temp data dir (no real IdP), a token with a
short `expires_at`, and the existing test sandbox.

1. register_member with a live password: the registry gets `passwordSecret`, no
   `encryptedPassword`; the connection test minted once; a failing helper refuses
   registration with `E-LIVE-SECRET` and saves nothing; mixed text around a live
   placeholder is refused.
2. update_member switching static -> live and live -> static clears the other field.
3. SSH connect for a live-password member mints, and a reconnect after the token
   passed `refreshAt` mints a new one (counted helper runs); a failing mint fails the
   connect with the leak-free text.
4. provision_vcs_auth with a live token: deploys, records `liveSecret` and the
   token's `expiresAt`; a mixed field is refused; a denied member causes no helper
   run.
5. Dispatch-start renewal: with `refreshAt` in the past, execute_command,
   execute_prompt and vcs_credential_exec each rewrite the helper file before the
   command runs (assert the write precedes the exec); a fresh record causes no
   write; a failed renewal adds the warning line and still runs the command.
6. Dispatch timer: renews at `refreshAt` while a dispatch runs, retries after a
   minute on failure, stops when the last dispatch ends (mock timers).
7. revoke_vcs_auth and remove_member stop renewals for the label.
8. setup_git_app with a live secret returning base64 PEM: no key file written, the
   three readers mint; a non-PEM token fails with the fixed text and never quotes
   the token.
9. send_email with a live credential: mints per send; `deny` refuses before any
   helper run.
10. mayRenewAccess with a live stored token shared with the member returns true
    with no helper run.
11. provision_llm_auth and `apra-fleet auth` with a live secret: refused with the
    specific text, nothing written.
12. A guard test that runs the grep in 1.1 and fails when a new consumer appears
    that is not listed in an allow-list kept next to the test, so a future caller
    cannot silently bring back the generic refusal.
13. docs/secret-variables.md: the LIMITS box loses item 1, the Supported Fields
    table says which fields take a live secret and the whole-field rule.

### 1.6 Implementation plan (section 1)

- **Group A -- member sign-ins written on a member or used to sign:**
  `provision_vcs_auth` (store plus renewal, record field, dispatch-start renewal,
  dispatch timer) and `setup_git_app` (resolve per use, base64 PEM, one async key
  reader for its three readers).
- **Group B -- the remaining callers:** `register_member` and `update_member`
  (reference field, async `getSSHConfig`), the e-mail provider, `mayRenewAccess`,
  and the specific refusals in `provision_llm_auth` and `apra-fleet auth`. The
  generic text in `credentialResolveLocal` is reworded so it no longer claims that
  only execute_command and the KB accept a live secret; it stays the refusal for
  any caller that did not opt in.
- **Group C -- tests and docs:** the tests in 1.5 that are not already part of A
  or B, the guard test (1.5 item 12), and the docs update (1.5 item 13).

A and B are independent of each other; C closes after both.

