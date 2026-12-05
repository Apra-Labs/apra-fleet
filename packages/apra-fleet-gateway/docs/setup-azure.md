# Set up fleet-gateway on Azure

This guide publishes your fleet supervisor's dashboard to the internet, behind Microsoft Entra ID
sign-in, from a machine that keeps every inbound port closed. You need an Azure subscription and
apra-fleet 0.4.7 or newer installed on the supervisor machine. Nothing else from us.

To let people sign in with **Google accounts** instead (Google Workspace or personal Google accounts;
Azure Relay stays the transport), follow the same steps with the changes in
[Use Google sign-in instead of Microsoft Entra ID](#use-google-sign-in-instead-of-microsoft-entra-id).

The quickest way: open your coding agent (Claude Code, Codex, Copilot, ...) on the supervisor machine and
say **"set up my fleet gateway"**. `apra-fleet install` gave it the `fleet-gateway-setup` skill, which
follows this guide: it runs each script as a dry run, shows you the result, and changes something only
after you say yes. You can also follow the steps below by hand.

Steps are marked **[YOU]** (a person: decisions, sign-in, browser, portal) or **[AGENT]** (commands in a
terminal: your agent, or you).

## What you get

```
 browser --HTTPS--> https://<namespace>.servicebus.windows.net/<supervisor>/
                         |  Azure Relay (hybrid connection; anonymous senders, the gateway checks everyone)
                         v  outbound connection only, from your machine
                    fleet-gateway  --signed identity, per request-->  supervisor on 127.0.0.1:8787
                         |                                            (trusted-front mode: enforces roles)
                         v
                    Microsoft Entra ID sign-in (from the gateway's own sign-in page)
```

- People sign in with their Entra account and get one of three roles (see [Roles](#roles)).
- The gateway runs next to the supervisor and dials **out** to Azure Relay. No inbound firewall rule,
  no public IP, no web server, no storage account.
- Live views poll every few seconds instead of streaming (the relay buffers responses).

## What you need

| Need | Details |
|---|---|
| apra-fleet 0.4.7+ | Installed with the default `apra-fleet install` (it puts the gateway in `~/.apra-fleet/gateway`). `apra-fleet --version` shows the version. |
| Node.js 22 or newer | Already required by apra-fleet. |
| Azure CLI (`az`) 2.50 or newer | [Install](https://learn.microsoft.com/cli/azure/install-azure-cli). Only used in its own isolated profile (below). |
| bash and curl | Windows: Git for Windows (Git Bash). Linux and macOS: built in. |
| Azure subscription | In the Entra tenant whose users will sign in. |
| Role on the subscription | **Owner**, or **Contributor** plus **User Access Administrator** (01 creates one role assignment per supervisor). |
| Entra permissions | Permission to register applications (the default for tenant members; otherwise the Application Developer role). Assigning users to app roles may need a tenant administrator; the script tells you if so. |

Your default Azure CLI login is never used or changed: every script uses an isolated profile in
`~/.azure-fleet-gateway` and passes `--subscription` explicitly. No script runs `az account set`.

## What it creates, and what it costs

| Where | What | Cost |
|---|---|---|
| Your subscription | Resource group `rg-<prefix>-fleet-gateway` with one Azure Relay namespace (Standard) | none by itself |
| | One hybrid connection per supervisor, plus an *Azure Relay Listener* role assignment on it for the person (or identity) that runs the gateway | about **USD 10 per month per connected gateway** (USD 0.0134 per listener hour), plus data transfer above the monthly free allowance (5 GB at the time of writing) |
| Your Entra tenant | Two app registrations: `<prefix>-fleet-gateway-api` (app roles `fleet.viewer`, `fleet.operator`, `fleet.admin`) and `<prefix>-fleet-gateway-signin` (single-page application, one redirect URI per supervisor) | free |
| The supervisor machine | `~/.apra-fleet/gateway-home/`: your settings, Entra ids, and per supervisor a gateway config and the gateway's signing key | - |

Cost grows with the number of supervisors, not machines: one namespace serves them all. An organisation
with 10 machines running 20 supervisors needs one namespace, 20 hybrid connections and 20 gateways:
20 x USD 10 = about USD 200 per month while all are connected; a stopped gateway costs nothing.
Prices vary by region and change: check the Azure Relay pricing page.

## Choose your inputs [YOU]

None of these are secret.

| Input | Example | Notes |
|---|---|---|
| Tenant ID | `<tenant-id>` | Entra admin center > Overview > Tenant ID |
| Subscription ID | `<subscription-id>` | Must belong to that tenant |
| Region | `westeurope` | Any Azure region (`az account list-locations -o table`) |
| Name prefix | `myfleet` | 2-11 lowercase letters and digits, starting with a letter; every name is derived from it |
| Admin user | `you@example.com` | Gets `fleet.admin` |
| Beads project folder | `~/work/myproject`; on Windows in Git Bash `/c/work/myproject` | The project the supervisor tracks (in Git Bash write Windows paths with forward slashes, or quote them) |
| Optional test users | `viewer@example.com` | To see that roles are enforced |

## Set up the first supervisor (about 15 minutes)

All commands run in bash on the supervisor machine, including the ones you type yourself. On Windows
that is **Git Bash** (Start menu > Git Bash), not PowerShell, cmd or WSL: from PowerShell a bare `bash`
usually starts WSL, which has its own home folder and cannot see this install (the scripts refuse to
run there). An agent whose shell is PowerShell calls Git Bash explicitly:
`& "C:\Program Files\Git\bin\bash.exe" -lc '<command>'`. Set this once per terminal:

```bash
KIT=~/.apra-fleet/gateway/deploy/azure
```

Every script is a **dry run** unless you add `--apply`: it prints what it would do and changes nothing.
No script deletes anything.

### 1. Check the tools [AGENT]

```bash
apra-fleet --version; node -v; az version --query '"azure-cli"' -o tsv; ls "$KIT"
```

Expected: apra-fleet 0.4.7+, Node 22+, az 2.50+, and the scripts `00-prereqs.sh` to `04-verify.sh`. If
`$KIT` is missing, run `apra-fleet install` (the default install includes the gateway).

### 2. Write the configuration [AGENT]

```bash
mkdir -p ~/.apra-fleet/gateway-home
cp "$KIT/config.example.env" ~/.apra-fleet/gateway-home/config.env
```

Edit `~/.apra-fleet/gateway-home/config.env`: set `TENANT_ID`, `SUBSCRIPTION_ID`, `LOCATION` and
`NAME_PREFIX`; leave the rest empty. The relay namespace name is derived from the prefix plus a stable
5-character suffix and must be globally unique; if it is taken, set `NAME_SUFFIX`.

### 3. Check prerequisites and sign in [AGENT, then YOU]

1. [AGENT] `bash "$KIT/00-prereqs.sh"`. The first time it reports `[FAIL] not logged in` and prints a login
   command.
2. [YOU] Run that command yourself, in a terminal on this machine:

   ```bash
   AZURE_CONFIG_DIR="$HOME/.azure-fleet-gateway" az login --tenant <tenant-id> --use-device-code
   ```

   It prints a code; open https://microsoft.com/devicelogin in any browser, enter it and sign in. (Leave
   out `--use-device-code` to sign in with a browser on this machine instead.) This only affects the
   isolated profile.
3. [AGENT] `bash "$KIT/00-prereqs.sh"` again. Every line must be `[ OK ]`. If only `Microsoft.Relay` is not
   registered: show [YOU], then `bash "$KIT/00-prereqs.sh" --apply` registers it (a minute or two).

A `[FAIL]` on your subscription role or on app registrations means a permission from
[What you need](#what-you-need) is missing: stop and get it first.

### 4. Create the Azure resources [AGENT, YOU approve]

```bash
bash "$KIT/01-infra.sh"            # dry run: shows `az deployment sub what-if`
bash "$KIT/01-infra.sh" --apply    # after [YOU] approve
```

The what-if must show only `+ Create`: the resource group, the relay namespace, the hybrid connection
`fleet` and one role assignment (*Azure Relay Listener*, for you). Nothing marked `- Delete`.

### 5. Register the apps in Entra ID [AGENT, YOU approve]

```bash
bash "$KIT/02-entra.sh" --assign-role fleet.admin --user you@example.com            # dry run
bash "$KIT/02-entra.sh" --assign-role fleet.admin --user you@example.com --apply    # after [YOU] approve
```

Add more pairs for test users, e.g. `--assign-role fleet.viewer --user viewer@example.com` (every role
is given to every user listed in one run, so run once per role). The dry run shows the exact Microsoft
Graph requests, including the sign-in redirect URI `https://<namespace>.servicebus.windows.net/fleet/_gateway/login`.
`--apply` writes the app ids (no secrets) to `~/.apra-fleet/gateway-home/.state.env`.

### 6. Only if step 5 reported a refusal [YOU, or a tenant administrator]

In the Entra admin center (https://entra.microsoft.com):

- **Role assignment refused:** Enterprise applications > `<prefix>-fleet-gateway-api` > Users and groups
  > Add user/group > pick the user and the role.
- **Consent required** (`AADSTS65001` at sign-in, or user consent is disabled in your tenant): App
  registrations > `<prefix>-fleet-gateway-signin` > API permissions > Grant admin consent.
- **App creation blocked:** an administrator creates the two registrations as described in
  [identity-providers.md](identity-providers.md) (Microsoft Entra ID section), then you write
  `API_APP_ID`, `API_SCOPE` and `SPA_APP_ID` into `~/.apra-fleet/gateway-home/.state.env`.

Recommended: Enterprise applications > `<prefix>-fleet-gateway-api` > Properties > **Assignment
required = Yes**, so only users you assigned can get a token at all.

### 7. Write the gateway configuration and key [AGENT, YOU approve]

```bash
bash "$KIT/03-gateway-config.sh" --beads-dir <project folder>            # dry run
bash "$KIT/03-gateway-config.sh" --beads-dir <project folder> --apply
```

This writes `~/.apra-fleet/gateway-home/supervisors/fleet/` (`gateway.json`, `supervisor.env`, and start
scripts for a service manager) and prints the exact commands for the next step. Then create the
gateway's signing key with the `keys` command it printed:

```bash
node ~/.apra-fleet/gateway/bin/fleet-gateway.mjs keys --config ~/.apra-fleet/gateway-home/supervisors/fleet/gateway.json
```

The private key stays in `supervisors/fleet/keys/` and is never shown. The supervisor only reads the
public `keys/jwks.json`.

### 8. Start the supervisor and the gateway [AGENT, YOU approve]

**First, free the port.** A supervisor already running on port 8787 in its default mode would not check
anyone's identity, so the gateway refuses to forward to it (every page answers "Supervisor not ready",
HTTP 503). See what is there:

```bash
curl -s http://127.0.0.1:8787/api/whoami     # no answer: the port is free; "mode":"trusted-front": already right
curl -sS -X POST -H 'Content-Type: application/json' -d '{}' http://127.0.0.1:8787/api/shutdown   # [YOU approve] stops a supervisor in another mode
```

Also remove whatever starts that supervisor automatically, or it takes the port again at the next log-on:
a Task Scheduler task (`schtasks /Query /TN ApraFleetSupervisor`, then `schtasks /Delete /TN ApraFleetSupervisor /F`),
an NSSM service, a systemd unit or a launchd agent. The service scripts in
[Run as a service](#run-as-a-service) replace it.

Then two long-running processes, each in its own terminal (or as a service). Use the commands step 7
printed; they look like this:

```bash
# supervisor, trusted-front mode, loopback only, attached to this terminal
FLEET_SUPERVISOR_AUTH=trusted-front \
FLEET_SUPERVISOR_FRONT_JWKS=~/.apra-fleet/gateway-home/supervisors/fleet/keys/jwks.json \
FLEET_SUPERVISOR_FRONT_ISSUER=fleet-gateway \
node ~/.apra-fleet/workflows/fleet-sprint/bin/serve.mjs --foreground --beads-dir <project folder>

# gateway (uses the isolated profile's login for its relay token)
AZURE_CONFIG_DIR="$HOME/.azure-fleet-gateway" \
node ~/.apra-fleet/gateway/bin/fleet-gateway.mjs run --config ~/.apra-fleet/gateway-home/supervisors/fleet/gateway.json
```

(Without `--foreground` the supervisor detaches from an interactive terminal and logs to its own log
file instead.) Expected output: `[supervisor] auth: trusted-front (...)` from the supervisor;
`[gateway] supervisor http://127.0.0.1:8787 is in trusted-front mode` and
`[azure-relay] control channel connected` from the gateway. Then check both from the machine itself:

```bash
node ~/.apra-fleet/gateway/bin/fleet-gateway.mjs check --config ~/.apra-fleet/gateway-home/supervisors/fleet/gateway.json
```

Every line must be `[ OK ]`, including `supervisor auth mode: trusted-front`.
(`apra-fleet gateway <run|keys|check> ...` is the same as `node ~/.apra-fleet/gateway/bin/fleet-gateway.mjs ...`.)

### 9. Verify from the outside [AGENT]

```bash
bash "$KIT/04-verify.sh"            # shows the four checks
bash "$KIT/04-verify.sh" --apply    # runs them: read-only, anonymous HTTPS requests
```

Expected: health `200`, an anonymous page load redirected (`302`) to the sign-in page, sign-in page
`200`, sign-in configuration `200`. A `404` in the first minutes usually means the role from step 4 has
not propagated yet: wait 5 minutes, restart the gateway, run it again.

### 10. Sign in [YOU]

Open `https://<namespace>.servicebus.windows.net/fleet/` (step 4 printed it) on any device.

| Do | Expected |
|---|---|
| Open the URL | The gateway's sign-in page, then Microsoft sign-in |
| Sign in as the admin user | The supervisor dashboard, "Signed in as <you> (admin)" |
| Sign in as a viewer test user (private window) | "(viewer)": no launch or stop controls |
| Sign in as a user with no fleet role | "No access" from the gateway |

## Use Google sign-in instead of Microsoft Entra ID

Everything above stays the same except who signs people in: the relay, the hybrid connections, the
isolated `az` profile and the gateway are unchanged, and **no Entra app registrations are made** (step 5
and step 6 are skipped). People sign in with a Google account; you decide who gets which role by email
address (Google tokens carry no roles or groups), optionally for a whole Google Workspace domain.

How it differs inside: Google's token endpoint wants the **client secret** of a "Web application" OAuth
client, even with PKCE. A browser cannot keep a secret, so with Google the sign-in page sends the
authorization code to the gateway, and the **gateway** redeems it at Google with the secret (still with
PKCE, `state` and `nonce`), checks the ID token and sets the session cookie. The secret stays on the
supervisor machine in a file only you can read; it is never in `gateway.json`, never shown to the browser
and never logged. Details: [security.md](security.md), "Google sign-in: the client secret".

What you need on top of [What you need](#what-you-need): a Google account that may create a project in
Google Cloud Console (or an existing project), and, to admit only your organisation, a Google Workspace
domain. The Entra permission to register applications is **not** needed; the tenant id is still needed
because the relay and your `az` sign-in live in it.

### G1. Steps 1 to 4 as above, with Google in config.env [AGENT]

Do steps 1 and 2 (tools, `config.env`). Then switch `config.env` to Google sign-in (the OAuth client id
is added in step G2, once the client exists):

```bash
echo 'IDENTITY_PROVIDER=google' >> ~/.apra-fleet/gateway-home/config.env
```

Optional, to admit only accounts of your Google Workspace domain (the verified `hd` claim of the ID token
must equal it), and to give every account of that domain a role (`viewer`, `operator` or `admin`; leave
`GOOGLE_DOMAIN_ROLE` out to give roles only by address):

```bash
cat >> ~/.apra-fleet/gateway-home/config.env <<'EOF'
GOOGLE_HOSTED_DOMAIN=<your-domain>
GOOGLE_DOMAIN_ROLE=viewer
EOF
```

Then who gets which role, by email address, one role per line followed by one or more addresses (matched
without regard to case; a person listed nowhere and not covered by the domain role sees "No access"):

```bash
cat > ~/.apra-fleet/gateway-home/google-roles.txt <<'EOF'
admin    you@example.com
operator ops@example.com
viewer   viewer@example.com
EOF
```

Then steps 3 and 4 exactly as above. `00-prereqs.sh` reports the Entra app registrations as "not needed":

```bash
bash "$KIT/00-prereqs.sh"
bash "$KIT/01-infra.sh"
bash "$KIT/01-infra.sh" --apply
```

(The sign-in at step 3 and the approval of the what-if at step 4 are yours, as above.) **Skip steps 5
and 6**: with `IDENTITY_PROVIDER=google`, `02-entra.sh` refuses to run.

### G2. Create the OAuth client in Google Cloud Console [YOU]

The redirect URI to register is your supervisor's sign-in page:
`https://<namespace>.servicebus.windows.net/<hyco>/_gateway/login` (for the first supervisor `<hyco>`
is `fleet`). This dry run prints it exactly, as "authorised redirect URI to register on the OAuth
client"; while the client id is not set it then stops with `OAuth client id : [TODO] not set yet` and
writes nothing:

```bash
bash "$KIT/03-gateway-config.sh"
```

1. Open https://console.cloud.google.com, sign in, and create a project (top bar > project picker > New
   project, for example `fleet-gateway`) or pick an existing one.
2. Open **APIs & Services > OAuth consent screen** (in newer consoles **Google Auth Platform**; the first
   time it asks you to **Get started**). Enter an app name (for example `Fleet supervisor`), a support
   email and a contact email.
   - **Audience Internal**: only users of your Google Workspace organisation can sign in. Choose it when
     you have a Workspace domain.
   - **Audience External**: any Google account can reach the Google sign-in. Leave the app in **Testing**
     and add each person under **Test users** (at most 100), or publish it. The gateway still admits only
     the addresses and domain you configure.
   - Scopes: the gateway asks only for `openid`, `email` and `profile`, which need no verification by
     Google.
3. Open **APIs & Services > Credentials > Create credentials > OAuth client ID** (newer consoles:
   **Google Auth Platform > Clients > Create client**). Application type **Web application**, any name.
   Leave **Authorised JavaScript origins** empty. Under **Authorised redirect URIs** add the redirect URI
   above, exactly (https, the namespace host, the `<hyco>` path, `/_gateway/login`, no trailing slash).
   Create.
4. Copy the **Client ID** (`<number>-<id>.apps.googleusercontent.com`; not secret) into `config.env`
   (the command after this list).
5. Copy the **Client secret** only into the secret file in step G4, yourself. Newer consoles show the
   secret only once, at creation; if you lose it, add a new secret to the same client and delete the old
   one. Never paste it into chat, an agent prompt, an issue or email.

```bash
echo 'GOOGLE_CLIENT_ID=<client-id>' >> ~/.apra-fleet/gateway-home/config.env
```

### G3. Write the gateway configuration [AGENT, YOU approve]

```bash
bash "$KIT/03-gateway-config.sh" --beads-dir <project folder>
bash "$KIT/03-gateway-config.sh" --beads-dir <project folder> --apply
```

The dry run shows `gateway.json` with `"preset": "google"`, your client id, domain and role assignments
(no `roleMap`, no secret) and the redirect URI to register. Instead of `config.env` and
`google-roles.txt` you can pass everything as flags: `--identity google --client-id <client-id>
[--hosted-domain <domain> --domain-role viewer] [--roles-file <file>] [--admin <email>] [--operator <email>]
[--viewer <email>]` (repeatable; merged with the roles file). A malformed address, an unknown role or an
address listed under two roles stops the script with the reason.

### G4. Put the client secret in place [YOU, never the agent]

Type this yourself in a terminal on the supervisor machine (Git Bash on Windows). It reads the secret
without showing it and writes it to a file only your account can read; paste the client secret from
step G2 at the prompt and press Enter:

```bash
mkdir -p ~/.apra-fleet/gateway-home/supervisors/fleet
( umask 077; read -rs -p 'Client secret: ' S; printf '%s' "$S" > ~/.apra-fleet/gateway-home/supervisors/fleet/client-secret ); echo
```

- The gateway reads it at start and refuses to start without it, naming this file. On Linux and macOS it
  also refuses a file other accounts can read (`chmod 600` fixes that). On Windows the file has the
  permissions of its folder: keep the gateway home in your own user profile (the default) and check with
  `icacls`.
- Instead of the file, a service manager can provide the secret in the environment variable
  `FLEET_GATEWAY_CLIENT_SECRET` (it wins over the file). Do not write it into the start scripts.
- An agent following this guide never asks for, reads, prints or writes the secret: this step is yours.

Then create the gateway's signing key (as in step 7):

```bash
node ~/.apra-fleet/gateway/bin/fleet-gateway.mjs keys --config ~/.apra-fleet/gateway-home/supervisors/fleet/gateway.json
```

### G5. Start, verify and sign in

Steps 8, 9 and 10 as above. `fleet-gateway check` also prints `[ OK ] OAuth client secret: file ...
(value not shown)`; the gateway log says `server-side code exchange; client secret from the file ...` and
how many addresses have roles. `04-verify.sh` checks that the sign-in configuration says the gateway
redeems the code itself. At step 10 you see Google's account chooser instead of Microsoft's sign-in.

### Roles with Google sign-in

- A person's fleet role is the role listed for their verified email address, plus the domain role when
  their account belongs to `GOOGLE_HOSTED_DOMAIN`; roles are cumulative as described in [Roles](#roles).
- The address must be verified at Google (`email_verified`); an unverified address is refused.
- To change roles, edit `google-roles.txt` (or the flags) and run `03-gateway-config.sh --apply` again for
  each supervisor, then restart its gateway; people get the new role at their next sign-in. Sessions last
  as long as Google's ID token, one hour, after which the page signs people in again (usually without a
  prompt).
- Google groups are not looked up (yet): list addresses, or use the domain role.

### Domain restriction

With `GOOGLE_HOSTED_DOMAIN` (`identity.hostedDomain`), the gateway admits only accounts whose ID token has
`hd` equal to that domain, even when their address is listed with a role. Consumer accounts (no `hd`) and
other domains get "This account is not in the organisation this fleet supervisor admits". The audience
setting of the consent screen (Internal) restricts the Google sign-in itself; the gateway's check is what
counts, because the Google side can be changed without the gateway knowing.

### Add another supervisor (Google)

The same OAuth client serves every supervisor: add one more **Authorised redirect URI** to it,
`https://<namespace>.servicebus.windows.net/<hyco>/_gateway/login` for the new `<hyco>` (03 prints it).
Then, as in [Add another supervisor](#add-another-supervisor) but without 02:

```bash
bash "$KIT/01-infra.sh" --hyco build2
bash "$KIT/01-infra.sh" --hyco build2 --apply
bash "$KIT/03-gateway-config.sh" --hyco build2 --supervisor-url http://127.0.0.1:8788 --beads-dir <its project> --apply
```

and give the new supervisor the secret file too (you, as in G4; on the same machine a copy keeps the
permissions):

```bash
cp -p ~/.apra-fleet/gateway-home/supervisors/fleet/client-secret ~/.apra-fleet/gateway-home/supervisors/build2/client-secret
```

On another machine, copy `config.env` and `google-roles.txt` (identifiers only) into its gateway home and
write the secret file there yourself.

### Troubleshooting (Google)

| Symptom | Cause | Fix |
|---|---|---|
| Google: `Error 400: redirect_uri_mismatch` | The redirect URI on the OAuth client differs from the supervisor's sign-in page (another `<hyco>`, a trailing slash, http) | Add the exact URI 03 printed under Authorised redirect URIs (G2, step 3). Changes can take a few minutes at Google |
| Sign-in page: `Sign-in did not complete (HTTP 401: invalid_client)`; gateway log `code exchange refused by the provider: HTTP 401 invalid_client` | Wrong client secret, a secret of another client, or a deleted secret | Write the right secret again (G4) and restart the gateway |
| Gateway does not start: `needs an OAuth client secret and there is none` | No secret file and no `FLEET_GATEWAY_CLIENT_SECRET` | G4 |
| Gateway does not start: `can be read by other accounts` | The secret file is readable by others (Linux, macOS) | `chmod 600 <file>` |
| Sign-in page: `This account is not in the organisation this fleet supervisor admits`; log `sign-in refused (hosted_domain_mismatch)` | The account is not in `GOOGLE_HOSTED_DOMAIN` (a personal account, or another domain) | Use an account of the domain, or change the domain setting |
| Sign-in page: `This account has no verified email address`; log `sign-in refused (email_not_verified)` | The Google account's address is not verified | Verify it at Google, or use another account |
| "No access" for someone who should have access; log `sign-in refused (no fleet role assigned)` | Their address is in no role and not covered by the domain role (a typo, another address of the same person) | Add the address the "No access" page shows to `google-roles.txt`, run 03 `--apply` again, restart the gateway |
| Google: `Error 403: access_denied` / "has not completed the Google verification process" | External audience in Testing and the person is not a test user | Add them under Test users, or publish the app |
| Google: `Error 403: org_internal` | Internal audience and the account is outside the organisation | Use an account of the organisation, or make the audience External |
| `02-entra.sh` refuses: `IDENTITY_PROVIDER=google` | Expected: no Entra apps with Google sign-in | Skip it |

## Roles

The gateway maps the Entra app roles to supervisor roles; the supervisor enforces them on every request.
Roles are cumulative (operator includes viewer, admin includes operator).

| Role | Entra app role | Can |
|---|---|---|
| viewer | `fleet.viewer` | Read-only dashboard: sprint list and state, live views (including activity output), history, health. Cannot see raw sprint or supervisor logs, the beads backlog, or the member list, and cannot change anything. |
| operator | `fleet.operator` | Everything a viewer can, plus launch, stop, pause and resume sprints, answer operator decisions, run sprint actions, save logs, read raw logs, the backlog and the member list. |
| admin | `fleet.admin` | Everything, plus shutting the supervisor down and force-releasing member reservations. |

Roles belong to the deployment (the two app registrations), not to one supervisor: a `fleet.admin` is
admin on every supervisor of the deployment. If different teams need different rights per supervisor,
use a separate deployment (another `NAME_PREFIX`, so other app registrations) for each team.
With Google sign-in, roles are per supervisor instead: each `gateway.json` holds its own role
assignments (see "Roles with Google sign-in").

## Add another supervisor

One namespace and one pair of app registrations serve every supervisor. Each supervisor gets its own
hybrid connection (its URL path), its own gateway, and on a shared machine its own loopback port. Pick a
name (letters, digits, `. _ ~ -`), e.g. `build2`, and run the same steps with `--hyco build2`:

```bash
bash "$KIT/01-infra.sh" --hyco build2              # what-if: + Create for the hybrid connection build2 and its role assignment only
bash "$KIT/01-infra.sh" --hyco build2 --apply
bash "$KIT/02-entra.sh" --hyco build2              # adds .../build2/_gateway/login to the SAME sign-in app; existing URIs are kept
bash "$KIT/02-entra.sh" --hyco build2 --apply
bash "$KIT/03-gateway-config.sh" --hyco build2 --supervisor-url http://127.0.0.1:8788 --beads-dir <its project> --apply
node ~/.apra-fleet/gateway/bin/fleet-gateway.mjs keys --config ~/.apra-fleet/gateway-home/supervisors/build2/gateway.json
# start its supervisor and gateway with the commands 03 printed, then:
bash "$KIT/04-verify.sh" --hyco build2 --apply
```

- 01 lists the hybrid connections already in the namespace and adds only the new one; it never changes
  or deletes the others (the deployment is incremental).
- 03 refuses a port another supervisor in this gateway home already uses and suggests a free one. For an
  added supervisor it also sets `FLEET_SE_DATA_DIR` (its own sprint history and member reservations).
  Do not let two supervisors use the same fleet members.
- Users keep their roles (see [Roles](#roles)); the new URL is `https://<namespace>.servicebus.windows.net/build2/`.

**On another machine:** install apra-fleet there, copy `config.env` and `.state.env` from
`~/.apra-fleet/gateway-home/` (identifiers only; never copy a `keys/` folder) into the same place there,
sign in to the isolated profile there (step 3), then run the commands above on that machine. Each
gateway gets its own key.

## Run as a service

Run the gateway as the same user who signed in to the isolated profile: its relay token comes from that
user's `~/.azure-fleet-gateway`. Step 7 (`03-gateway-config.sh --apply`) wrote start scripts into
`~/.apra-fleet/gateway-home/supervisors/<name>/` and printed the exact commands for your OS:

- **Windows (Task Scheduler):** `start-gateway.cmd` and `start-supervisor.cmd` restart their process 10
  seconds after it exits and log to `gateway.log` / `supervisor.log` next to them. Register each at log-on:

  ```bat
  schtasks /Create /TN "FleetGateway-fleet" /SC ONLOGON /RL LIMITED /TR "\"<home>\supervisors\fleet\start-gateway.cmd\""
  schtasks /Create /TN "FleetSupervisor-fleet" /SC ONLOGON /RL LIMITED /TR "\"<home>\supervisors\fleet\start-supervisor.cmd\""
  ```

  Remove with `schtasks /Delete /TN "FleetGateway-fleet" /F`. To run with nobody logged on, see the
  NSSM option in the fleet-supervisor skill (`~/.claude/skills/fleet-supervisor/SKILL.md` or your
  agent's skills folder), using these same scripts.
- **Linux (systemd user unit):** `~/.config/systemd/user/fleet-gateway-fleet.service`:

  ```ini
  [Unit]
  Description=fleet-gateway (fleet)
  [Service]
  ExecStart=%h/.apra-fleet/gateway-home/supervisors/fleet/start-gateway.sh
  Restart=always
  RestartSec=10
  [Install]
  WantedBy=default.target
  ```

  `systemctl --user daemon-reload && systemctl --user enable --now fleet-gateway-fleet`; the same with
  `start-supervisor.sh` for the supervisor. `loginctl enable-linger $USER` starts user units at boot.
- **macOS (launchd):** `~/Library/LaunchAgents/com.apra-fleet.gateway.fleet.plist` with `Label`
  `com.apra-fleet.gateway.fleet`, `ProgramArguments` `[/bin/bash, <home>/supervisors/fleet/start-gateway.sh]`,
  `RunAtLoad` true and `KeepAlive` true, then `launchctl load -w <that plist>`; the same for the
  supervisor.

`start-supervisor.*` is written only when you pass `--beads-dir` to 03. The supervisor scripts use
`--foreground`, so the service manager owns the process. launchd and systemd start them with a minimal
`PATH`, so the `.sh` scripts run node by its absolute path and put node's and az's folders on `PATH`;
`start-supervisor.sh` also keeps the whole `PATH` of the terminal that ran 03 (the supervisor runs `bd`,
`git`, `dolt` and the members' tools). If you later move or upgrade node (nvm, asdf and volta paths change
with the version) or install those tools elsewhere, run 03 `--apply` again.

## Run the gateway as a less privileged user

By default the always-on gateway gets its relay token from the sign-in of the person who ran the setup,
usually a subscription Owner. The gateway only needs *Azure Relay Listener* on its own hybrid connection.
To run it on an account that has nothing else:

1. [YOU] Pick or create an Entra user for the gateway (no subscription roles, no fleet role needed) and
   look up its object id: Entra admin center > Users > the user > Object ID, or
   `AZURE_CONFIG_DIR="$HOME/.azure-fleet-gateway" az ad user show --id <its sign-in name> --query id -o tsv`.
2. [AGENT] Give that user the listener role instead of yourself (dry run, then `--apply` after [YOU] approve):

   ```bash
   bash "$KIT/01-infra.sh" --listener-principal-id <object id> --listener-principal-type User
   ```

   For an added supervisor add `--hyco <name>`.
3. [YOU] On the gateway machine, as the OS account that runs the gateway service, sign the isolated
   profile in as that user (it has no subscription, hence the extra flag):

   ```bash
   AZURE_CONFIG_DIR="$HOME/.azure-fleet-gateway" az login --tenant <tenant-id> --allow-no-subscriptions --use-device-code
   ```

   You (the Owner) are then no longer signed in to that profile on this machine; to run 01 or 02 again
   later, sign in as yourself again, then sign the gateway user back in.

A service principal (no person at all) can hold the role too (`--listener-principal-type ServicePrincipal`),
but the gateway cannot get a token for one yet (see [known gaps](#what-has-been-verified-and-known-gaps)).

## Updating apra-fleet

`apra-fleet install` (or `apra-fleet update`) replaces `~/.apra-fleet/gateway` and never touches
`~/.apra-fleet/gateway-home`: your settings and keys stay. Restart the gateways and supervisors
afterwards so they run the new code. `apra-fleet uninstall` removes the gateway package and keeps the
gateway home (it says so).

If you used the kit before this layout existed, the scripts find `config.env`, `.state.env`,
`gateway.json` or `keys/` next to themselves, say so, and print the commands to move them into the gateway
home. They never use those files silently.

## Troubleshooting

| Symptom | Cause | Fix |
|---|---|---|
| Sign-in: `AADSTS50011` (redirect URI mismatch) | The supervisor's sign-in URL was not registered (an added supervisor without its 02 run, or a changed namespace) | `bash "$KIT/02-entra.sh" --hyco <name> --apply` merges the right URI |
| 04-verify: health `404`, or the browser shows a relay error | No listener: the gateway is not running, its relay token failed, or the role is not effective yet | Check the gateway log. Right after step 4, wait 5 minutes (role assignments propagate slowly) and restart the gateway. `401` in the gateway log: the user in the isolated profile lacks *Azure Relay Listener* on this hybrid connection (run 01 for it while signed in as that user) |
| Gateway log: `az` / token errors after a reboot or weeks later | The isolated profile's sign-in expired or the service runs as another user | Sign in again (step 3) as the user the service runs as |
| "No access" for someone who should have access | No `fleet.*` role, or assigned after they signed in | Assign the role (step 5 or 6), then sign out and in again |
| Sign-in: `AADSTS65001` (consent) | User consent is disabled in your tenant | Step 6, Grant admin consent |
| Sign-in: `AADSTS9002326` or a CORS error on the token request | The sign-in app is not a single-page application | Re-run step 5; or in the portal: App registrations > sign-in app > Authentication, platform "Single-page application" |
| `az login --use-device-code` refused (an error about the device code flow, or Conditional Access) | Your tenant blocks the device-code flow | Run `az login` without `--use-device-code` in a terminal on the machine (opens a browser) |
| Browser: "Supervisor not ready" (HTTP 503 `supervisor_not_trusted_front`); `fleet-gateway check`: `supervisor auth mode is "none"` or `no /api/whoami` | The supervisor on that port was started without trusted-front mode (for example by an older auto-start task), or is older than 0.4.7. The gateway refuses to forward to it | Step 8: stop it, remove its auto-start, start it with the step 7 command |
| Scripts: `this is WSL running the kit of a Windows install` | `bash` from PowerShell or cmd started WSL | Use Git Bash (see the start of the steps) |
| Supervisor exits at start mentioning the JWKS | `keys/jwks.json` missing: the `keys` command was not run | Run the `keys` command from step 7, then start the supervisor |
| 03: `supervisor '<name>' already uses port ...` | Two supervisors on one port | Pass `--supervisor-url http://127.0.0.1:<free port>` as suggested |
| Scripts: `refusing to continue: .../config.env exists but ... does not` | Files from an older kit layout | Move them as the message says (or pass `--config`) |
| Pages load but do not update live | Expected over Azure Relay: pages poll every few seconds | none |

## Teardown (destructive; [YOU] decide and run it by hand)

Stop the gateways and supervisors (and remove their scheduled tasks or units) first. Then, with the names
from `config.env` and the ids from `.state.env` in `~/.apra-fleet/gateway-home/`:

```bash
export AZURE_CONFIG_DIR="$HOME/.azure-fleet-gateway"
az group delete --subscription <subscription-id> --name rg-<prefix>-fleet-gateway --yes   # relay, hybrid connections, role assignments
az ad app delete --id <API_APP_ID>
az ad app delete --id <SPA_APP_ID>
az logout; rm -rf "$HOME/.azure-fleet-gateway"
rm -rf ~/.apra-fleet/gateway-home          # settings and signing keys; deleting a keys/ folder ends that gateway's sessions
```

To remove only one supervisor: stop its gateway, delete its hybrid connection
(`az relay hyco delete --subscription <subscription-id> --resource-group rg-<prefix>-fleet-gateway --namespace-name <namespace> --name <hyco>`),
and delete `~/.apra-fleet/gateway-home/supervisors/<hyco>/`. Its redirect URI stays on the sign-in app
until you remove it in the portal (harmless).

With Google sign-in there are no app registrations to delete (leave out the two `az ad app delete`
lines): delete the OAuth client in Google Cloud Console (APIs & Services > Credentials, or Google Auth
Platform > Clients) or remove the supervisor's redirect URI from it. The secret files go with the gateway
home.

## What has been verified, and known gaps

Verified live in a real tenant: Entra sign-in through Azure Relay to the gateway and on to a trusted-front
supervisor; the admin and viewer roles; launching a sprint and answering an operator decision from the
dashboard; one relay connection held for more than 4 hours (the listener token renews past the first
hour). Every script also runs offline in the test suite as a dry run against a fake `az`, including adding
a second supervisor and the old-layout check.

Known gaps:

- The listener token always comes from a user's `az` sign-in (you, or a dedicated low-privilege user:
  [Run the gateway as a less privileged user](#run-the-gateway-as-a-less-privileged-user)). 01 can give the
  role to a service principal, but the gateway's token provider for one is not built yet.
- Adding supervisors (`--hyco`) and the gateway home layout are tested in dry runs, not yet against Azure.
- The scripts were used live with Git Bash on Windows; Linux and macOS bash are expected to work but
  have not been run against Azure.
- Live views poll; server-sent events and relayed WebSockets are not supported over the relay
  (see [transports.md](transports.md)).
- Google sign-in is tested offline only so far: end to end against a fake Google (whose token endpoint
  requires the client secret and checks PKCE) over the listen transport and a fake relay, the kit in dry
  runs, and the commands of [Use Google sign-in instead of Microsoft Entra ID](#use-google-sign-in-instead-of-microsoft-entra-id)
  followed in a test. It has not yet been run against Google itself.
- Other identity providers: see [identity-providers.md](identity-providers.md) (Amazon Cognito is untested).

More: [security.md](security.md) (what is reachable anonymously, keys, cookies),
[../deploy/azure/README.md](../deploy/azure/README.md) (script reference), [../README.md](../README.md)
(configuration reference).
