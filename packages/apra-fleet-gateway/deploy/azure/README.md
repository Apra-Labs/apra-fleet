# Deploy fleet-gateway with Azure Relay and Microsoft Entra ID

This kit publishes a fleet supervisor to the internet from a machine behind a firewall, in **any** Azure
subscription and Microsoft Entra tenant:

- an Azure Relay namespace with one hybrid connection (the public endpoint browsers use, client
  authorization off: the gateway validates every request);
- two Entra app registrations: an API app with the app roles `fleet.viewer`, `fleet.operator`,
  `fleet.admin`, and a sign-in app (single-page application) whose redirect URI is the gateway's sign-in page;
- the gateway config file for the machine that runs the gateway and the supervisor.

No storage account and no website: the gateway serves its own sign-in page. Users open
`https://<relay namespace>.servicebus.windows.net/<hybrid connection>/`.

Every script defaults to a **dry run** that prints what it would change and the exact commands; nothing
changes until you add `--apply`. No script deletes anything (teardown is at the end, for you to run by hand).
No script reads or prints keys, connection strings or tokens: everything uses Entra sign-in (RBAC).

Placeholders: `<tenant-id>`, `<subscription-id>`, `myfleet`, `example.com`. Replace them with your own.

## Overview

```
 00-prereqs -> 01-infra -> 02-entra -> 03-gateway-config -> (start supervisor + gateway) -> 04-verify
 checks        RG, Relay,   API + sign-in  gateway.json,         you run them                 health, redirect,
               role         app regs,      start commands                                     sign-in page
                            roles
```

Scripts are run from `packages/apra-fleet-gateway` in Git Bash (Windows) or any bash:
`deploy/azure/00-prereqs.sh`. Each step below is **[AUTOMATED: script]** (dry run first) or **[MANUAL]**.

## Prerequisites

| Need | Why |
|---|---|
| Azure CLI (`az`) 2.50 or newer | all Azure calls, and the gateway's relay token |
| Node 22+ | the gateway |
| Git Bash (or another bash), `curl` | the scripts |
| An Azure subscription in the Entra tenant of your users | the relay |

Permissions: on the subscription `Owner`, or `Contributor` plus `User Access Administrator` (01 creates one
role assignment). In Entra: users may register applications (the tenant default), or you hold `Application
Developer` / `Application Administrator` / `Cloud Application Administrator`. Assigning users to app roles
from the script needs a role that can manage app role assignments; otherwise 02 prints the portal steps.

## The isolated Azure CLI profile

Every script sets

```
AZURE_CONFIG_DIR="${AZURE_CONFIG_DIR:-$HOME/.azure-fleet-gateway}"
MSYS_NO_PATHCONV=1
```

so `az login` for this kit lives in its own profile and the machine's default Azure account is never touched.
Every subscription-scoped command passes `--subscription` explicitly; no script runs `az account set`.
`MSYS_NO_PATHCONV=1` stops Git Bash from rewriting arguments that start with `/`. The gateway gets its relay
token from the same profile (start it with `AZURE_CONFIG_DIR` set, as 03 prints).

## Step by step

1. **[MANUAL]** `cp deploy/azure/config.example.env deploy/azure/config.env` and set `TENANT_ID`,
   `SUBSCRIPTION_ID`, `LOCATION`, `NAME_PREFIX`. Names are derived from the prefix and a stable 5-character
   suffix; the relay namespace name is globally unique (set `NAME_SUFFIX` if it is taken). `HYCO_NAME`
   (default `fleet`) is also the URL path and the gateway's published prefix. `config.env` holds no secrets.
2. **[AUTOMATED: 00-prereqs.sh]** `deploy/azure/00-prereqs.sh`. Read-only. The first time it reports
   `[FAIL] not logged in` and prints the login command.
3. **[MANUAL]** Sign in to the isolated profile: `AZURE_CONFIG_DIR="$HOME/.azure-fleet-gateway" az login --tenant <tenant-id>`.
4. **[AUTOMATED: 00-prereqs.sh]** Again, then `--apply` to register `Microsoft.Relay` if needed. Fix every
   `[FAIL]` first.
5. **[AUTOMATED: 01-infra.sh]** Dry run shows `az deployment sub what-if` (`+ Create` for the resource group,
   namespace, hybrid connection, role assignment; no `- Delete`). `--apply` deploys `infra/main.json`. The
   listener role goes to you by default; pass `--listener-principal-id` (and `--listener-principal-type
   ServicePrincipal`) for another identity.
6. **[AUTOMATED: 02-entra.sh]** `deploy/azure/02-entra.sh --assign-role fleet.admin --user you@example.com`
   (dry run shows the exact Graph bodies), then with `--apply`. It registers
   `https://<relay host>/<HYCO_NAME>/_gateway/login` as the sign-in redirect URI (a mismatch gives AADSTS50011)
   and writes ids only to `deploy/azure/.state.env`.
7. **[MANUAL, only if 6 reported a refusal]** Role assignment refused: Entra admin center > Enterprise
   applications > `<prefix>-fleet-gateway-api` > Users and groups > Add. Admin consent needed: App registrations >
   `<prefix>-fleet-gateway-signin` > API permissions > Grant admin consent. App creation blocked: ask an
   administrator to create the two registrations exactly as described in docs/identity-providers.md, section
   B1, then write `API_APP_ID`, `API_SCOPE`, `SPA_APP_ID` into `.state.env` by hand.
8. **[AUTOMATED: 03-gateway-config.sh]** `--apply` writes `deploy/azure/gateway.json` (Entra preset, relay
   namespace and hybrid connection, supervisor address) and prints the start commands.
9. **[MANUAL]** On the machine that runs the supervisor (copy `gateway.json` there if needed; sign in to the
   isolated profile there too, step 3):
   1. `node bin/fleet-gateway.mjs keys --config deploy/azure/gateway.json` creates the gateway key in
      `deploy/azure/keys/` and prints the supervisor command;
   2. start the supervisor with the command 03 printed (it uses the supervisor from this apra-fleet checkout
      when that has trusted-front mode, otherwise the installed one, which must be a build that includes it), e.g.
      `FLEET_SUPERVISOR_AUTH=trusted-front FLEET_SUPERVISOR_FRONT_JWKS=<keys>/jwks.json
      FLEET_SUPERVISOR_FRONT_ISSUER=fleet-gateway node ~/.apra-fleet/workflows/fleet-sprint/bin/serve.mjs --beads-dir <project>`;
   3. start the gateway: `AZURE_CONFIG_DIR=<profile> node bin/fleet-gateway.mjs run --config deploy/azure/gateway.json`.
      Expected log: `[azure-relay] control channel connected`.
10. **[AUTOMATED: 04-verify.sh]** `--apply`: health `200`, anonymous page load `302` to the sign-in page,
    sign-in page `200`, sign-in config `200`.
11. **[MANUAL]** Open `https://<relay host>/<HYCO_NAME>/` and sign in with a user holding a `fleet.*` role. A
    user without one sees "No access". Live views update by polling (server-sent events are not relayed).

| 04-verify result | Meaning |
|---|---|
| health `404` | no listener: gateway not running, no relay token (not signed in to the isolated profile, or no *Azure Relay Listener* role yet; role assignments can take minutes), or wrong `HYCO_NAME` |
| config `503` | the gateway cannot reach the provider's discovery document |
| no response (`000`) | wrong relay host or network |

## Running the gateway as a service (text only, nothing is scripted)

Run it as the same Windows user who ran `az login` for the isolated profile (the token cache lives in that
user's profile). Task Scheduler: trigger "At log on" (or "At startup" with the user's password), program
`C:\Program Files\Git\bin\bash.exe`, arguments
`-lc "cd /c/path/to/apra-fleet/packages/apra-fleet-gateway && AZURE_CONFIG_DIR=<profile> exec node bin/fleet-gateway.mjs run --config deploy/azure/gateway.json >> gateway.log 2>&1"`,
and "If the task fails, restart every 1 minute". The gateway exits non-zero on a fatal error so the task
restarts it.

## Cost

Azure Relay Standard: about $0.0134 per hour while a listener is connected (roughly $10 per month for one
always-on gateway) plus message charges beyond the free allowance (5 GB per month at the time of writing).
Entra app registrations are free. Prices vary by region and change.

## Security notes

- The hybrid connection accepts **anonymous senders**; the gateway is the only gate (see docs/security.md).
- `deploy/azure/keys/gateway-private.pem` can impersonate any user towards the supervisor: keep it on the
  machine, never copy or commit it (on Windows restrict the folder's ACL to the gateway's user). Only
  `jwks.json` is given to the supervisor. `keys/`, `config.env`, `.state.env` and `gateway.json` are listed in
  the package's `.gitignore`.
- The relay listener token comes from the operator's `az` login. For production use a dedicated identity
  holding only *Azure Relay Listener* on the one hybrid connection (not scripted yet).
- Enable "Assignment required" on the API's enterprise application to limit who can get a token at all.

## Not verified live

The Entra sign-in page (authorization code + PKCE from the browser) against a real tenant, and listener token
renewal beyond the first hour. The kit itself is exercised offline only (`test/deploy-dry-run.test.mjs`, dry
runs against a fake `az`); the first `--apply` is the first time the commands meet Azure.

## Teardown (DESTRUCTIVE: not scripted, run by hand only if you are sure)

Use the isolated profile (`export AZURE_CONFIG_DIR="$HOME/.azure-fleet-gateway"`) and check the names first.

```
az group delete --subscription <subscription-id> --name <resource-group> --yes   # relay and role assignment
az ad app delete --id <api-app-id>                                                # ids are in .state.env
az ad app delete --id <spa-app-id>
az logout; rm -rf "$HOME/.azure-fleet-gateway"                                    # the isolated profile
# local files: deploy/azure/config.env, .state.env, gateway.json, keys/ (deleting keys/ ends every session)
```

Stop the gateway (and any scheduled task) before deleting the relay.
