# Trial deployment runbook: fleet supervisor behind fleet-gateway over Azure Relay

A first, end-to-end trial of the fleet supervisor reachable from the internet, signed in with Microsoft
Entra ID, in an Azure subscription you choose. Use it once in a test subscription, then repeat it unchanged
in the production one: only the input sheet (step 0) differs.

Who does what:

- **[YOU]**: a person. Decisions, browser sign-in, anything in a portal, and approving each change.
- **[AGENT]**: an assistant (or you) running commands in Git Bash on the supervisor machine.

Rules for the agent, for every step:

1. Run every deploy script **without** `--apply` first, show the output to [YOU], and only run it with
   `--apply` after [YOU] says yes. Every script is a dry run unless `--apply` is given, and none deletes
   anything.
2. Use only the isolated Azure CLI profile (`AZURE_CONFIG_DIR=$HOME/.azure-fleet-gateway`). Never run
   `az account set` and never change the machine's default Azure login.
3. Never read, print or copy secrets, tokens or private keys (`keys/gateway-private.pem` included).
4. Stop at the first unexpected result and report it; do not improvise a workaround that changes Azure.

## What you get

```
 browser --> https://<relay>.servicebus.windows.net/<hyco>/ --> Azure Relay --(outbound)--> fleet-gateway
                                                                                              |
                                      Microsoft Entra ID <-- sign-in page                     v
                                                                          supervisor 127.0.0.1:8787
```

- Azure: one resource group with an Azure Relay namespace, one hybrid connection, one role assignment.
- Entra ID: two app registrations (an API with roles `fleet.viewer`, `fleet.operator`, `fleet.admin`, and a
  sign-in app).
- On the supervisor machine: the supervisor in `trusted-front` mode and the gateway. No inbound port is
  opened; the gateway connects out to Azure.
- Cost: about USD 10 per month while the gateway is connected; nothing while it is stopped.

## Step 0. Input sheet [YOU]

Fill this in before starting. None of it is secret.

| Input | Example | Notes |
|---|---|---|
| Tenant ID | `<tenant-id>` | Directory (tenant) ID of the Entra tenant whose users will sign in |
| Subscription ID | `<subscription-id>` | Must belong to that tenant |
| Region | `westeurope` | Any Azure region |
| Name prefix | `myfleet` | 2-11 lowercase letters/digits; all names are derived from it |
| Hybrid connection name | `fleet` | Becomes the URL path `/<hyco>/` |
| Your sign-in name | `you@example.com` | Gets `fleet.admin` |
| Optional test users | `viewer@example.com` | To check that roles are enforced (one viewer, one with no role) |
| Supervisor machine | this laptop, or a fleet device | Runs the supervisor and the gateway; needs outbound HTTPS only |
| Beads project folder | `C:\path\to\project` | The project the supervisor tracks (any folder with `.beads`; a throwaway one is fine for this trial) |

Permissions you need: on the subscription **Owner** (or Contributor + User Access Administrator); in the
tenant, permission to register applications (the default for members) and to assign users to app roles.
If you cannot grant admin consent or assign roles, have a tenant administrator available for step 6.

## Step 1. Prepare the supervisor machine [AGENT]

1. Tools: Git for Windows (Git Bash), Node 22 or newer, Azure CLI 2.50 or newer.
2. Get the code: a checkout of apra-fleet that contains both the supervisor's `trusted-front` mode (merged
   in PR #853) and `packages/apra-fleet-gateway` (branch `feat/fleet-gateway` until it is merged):

   ```bash
   git clone https://github.com/Apra-Labs/apra-fleet && cd apra-fleet
   git checkout feat/fleet-gateway        # or main, once the gateway is merged
   npm ci && npm run build
   test -f packages/apra-fleet-se/src/supervisor/auth.mjs && echo "trusted-front: present"
   ```

3. Check that nothing else listens on the supervisor port: `netstat -ano | grep ":8787 "` must print
   nothing. If a supervisor already runs there, stop and ask [YOU]: either stop it for the trial or use
   another port (then set `SUPERVISOR_URL` in step 2 and `--port` in step 8).
4. Run the gateway's own tests once (offline, about 15 seconds):
   `npm test --workspace=@apralabs/apra-fleet-gateway` must end with `fail 0`.

Expected: all four pass. Report the commit (`git log -1 --oneline`) to [YOU].

## Step 2. Configure the deployment [AGENT]

```bash
cd packages/apra-fleet-gateway
cp deploy/azure/config.example.env deploy/azure/config.env
```

Edit `deploy/azure/config.env` with the step 0 inputs: `TENANT_ID`, `SUBSCRIPTION_ID`, `LOCATION`,
`NAME_PREFIX`, and `HYCO_NAME`. Leave the rest empty. The file holds identifiers only and is git-ignored.

## Step 3. Check prerequisites and sign in [AGENT, then YOU]

1. [AGENT] `deploy/azure/00-prereqs.sh`. The first time it reports `[FAIL] not logged in` and prints the
   login command.
2. [YOU] In the same Git Bash window, sign in with your account from step 0 (a browser window opens):

   ```bash
   AZURE_CONFIG_DIR="$HOME/.azure-fleet-gateway" az login --tenant <tenant-id>
   ```

3. [AGENT] `deploy/azure/00-prereqs.sh` again. Every line must be `[OK]`, except the relay provider, which
   may need registering: show [YOU] the output, then `deploy/azure/00-prereqs.sh --apply`.

Expected: all `[OK]`. A `[FAIL]` on your role or on app registration means step 0 permissions are missing:
stop and tell [YOU].

## Step 4. Create the Azure resources [AGENT]

1. `deploy/azure/01-infra.sh` (dry run). Show [YOU] the what-if: it must list only `+ Create` for the
   resource group, the relay namespace, the hybrid connection and one role assignment (Azure Relay Listener,
   for you), and no `- Delete` or `~ Modify` of anything else.
2. After [YOU] approves: `deploy/azure/01-infra.sh --apply`.

Expected: `Succeeded`. If the namespace name is taken, set `NAME_SUFFIX` in `config.env` and repeat.

## Step 5. Register the apps in Entra ID [AGENT]

1. Dry run, with your sign-in name (add test users as extra `--user`/`--assign-role` pairs if wanted):

   ```bash
   deploy/azure/02-entra.sh --assign-role fleet.admin --user you@example.com
   ```

   Show [YOU] the plan: two app registrations to create, the redirect URI
   `https://<relay host>/<hyco>/_gateway/login`, and the role assignment.
2. After [YOU] approves: the same command with `--apply`. It writes ids (no secrets) to
   `deploy/azure/.state.env`.

Expected: both apps created, role assigned. If it reports that the role assignment or consent was refused,
go to step 6; otherwise skip it.

## Step 6. Only if step 5 reported a refusal [YOU, or a tenant administrator]

In the Entra admin center:

- Role assignment refused: Enterprise applications > `<prefix>-fleet-gateway-api` > Users and groups > Add
  user/group > pick yourself > role `fleet.admin`.
- Admin consent required: App registrations > `<prefix>-fleet-gateway-signin` > API permissions > Grant
  admin consent.
- App creation blocked: an administrator creates the two registrations as described in
  docs/identity-providers.md (section B), then the agent writes `API_APP_ID`, `API_SCOPE` and `SPA_APP_ID`
  into `deploy/azure/.state.env`.

Optional but recommended: Enterprise applications > `<prefix>-fleet-gateway-api` > Properties > Assignment
required = Yes, so only assigned users can get a token at all.

## Step 7. Write the gateway configuration and keys [AGENT]

```bash
deploy/azure/03-gateway-config.sh            # dry run: shows the file and the start commands
deploy/azure/03-gateway-config.sh --apply    # writes deploy/azure/gateway.json
node bin/fleet-gateway.mjs keys --config deploy/azure/gateway.json
```

The last command creates the gateway's signing key in `deploy/azure/keys/` and prints the exact supervisor
command line (with the path of `keys/jwks.json` and the issuer). Keep that output for step 8. The private
key never leaves this folder.

## Step 8. Start the supervisor and the gateway [AGENT]

Two long-running processes; start each in its own Git Bash window (or as a background job), from the
apra-fleet checkout.

1. Supervisor, in `trusted-front` mode (values from step 7's output):

   ```bash
   FLEET_SUPERVISOR_AUTH=trusted-front \
   FLEET_SUPERVISOR_FRONT_JWKS="<abs path>/packages/apra-fleet-gateway/deploy/azure/keys/jwks.json" \
   FLEET_SUPERVISOR_FRONT_ISSUER=fleet-gateway \
   node packages/apra-fleet-se/bin/serve.mjs --beads-dir "<beads project folder>"
   ```

   Expected log: `[supervisor] auth: trusted-front (...)` and no error. It refuses to start if the key file
   is missing or invalid; then re-run step 7.
2. Local check (still on the machine): `curl -s http://127.0.0.1:8787/api/whoami` returns
   `"sub":"local"` and `"mode":"trusted-front"`.
3. Gateway:

   ```bash
   cd packages/apra-fleet-gateway
   node bin/fleet-gateway.mjs check --config deploy/azure/gateway.json
   AZURE_CONFIG_DIR="$HOME/.azure-fleet-gateway" node bin/fleet-gateway.mjs run --config deploy/azure/gateway.json
   ```

   `check` must pass (supervisor reachable, provider discovery reachable). Expected `run` log:
   `[azure-relay] control channel connected`. If it reports 401 from the relay, the role from step 4 has
   not propagated yet: wait 5 minutes and restart it.

## Step 9. Verify from the outside [AGENT]

```bash
deploy/azure/04-verify.sh            # shows the checks
deploy/azure/04-verify.sh --apply    # runs them (read-only, anonymous)
```

Expected: health `200`, anonymous page load `302` to the sign-in page, sign-in page `200`, sign-in config
`200`.

## Step 10. Sign in and test [YOU]

Open `https://<relay host>/<hyco>/` in a browser (any device, any network).

| # | Do | Expected |
|---|---|---|
| 1 | Open the URL | Redirected to the sign-in page, then to Microsoft sign-in |
| 2 | Sign in as yourself (`fleet.admin`) | The supervisor dashboard, "Signed in as <you> (admin)" |
| 3 | Open a sprint's live view (if any is running) | It loads and refreshes every few seconds (polling) |
| 4 | Sign out, sign in as the viewer test user | Dashboard shows "(viewer)"; no launch/stop buttons |
| 5 | Sign in as the user with no fleet role | "No access" page from the gateway |
| 6 | (Agent) supervisor log | `[audit]` lines name the users for every write attempt |

Report to the agent anything that differs, with the URL and the exact error text.

## Step 11. Optional: launch a toy sprint [YOU + AGENT]

Only if the supervisor machine has fleet members registered for the beads project. As admin, use the
dashboard's launch form with a small open bead. Expected: the sprint appears in the list, its live view
updates by polling, and the ledger records `launchedBy` as you.

## Troubleshooting

| Symptom | Likely cause | Fix |
|---|---|---|
| 04-verify health `404` | No listener: gateway not running, no relay token, role not propagated, wrong `HYCO_NAME` | Check the gateway log; wait 5 minutes after step 4; restart the gateway |
| Sign-in: `AADSTS50011` (redirect URI mismatch) | The relay host or hyco differs from what step 5 registered | Re-run step 5 (it merges the correct URI) |
| Sign-in: `AADSTS9002326` / `9002327`, or a CORS error on the token request | The sign-in app is not registered as a Single-page application | Check App registrations > sign-in app > Authentication: platform must be "Single-page application" |
| Sign-in: `AADSTS65001` (consent) | Consent not granted | Step 6, admin consent |
| "No access" for a user who should have access | No `fleet.*` role assigned, or assigned after the user signed in | Assign the role (step 6), sign out and in again |
| Supervisor exits at start | JWKS file missing or invalid, or non-loopback `--host` | Re-run step 7; do not pass `--host` |
| Gateway `check` fails on discovery | No outbound HTTPS to login.microsoftonline.com | Network/proxy |
| Pages load but never refresh | Expected over Azure Relay: live updates use polling, not streaming | None needed |

## Stopping, and leaving it in place

- Stop: Ctrl-C both processes (gateway first). The public URL then answers 404; nothing is reachable.
- Restart: step 8 again. Keys and configuration are kept.
- For a longer trial, run both as scheduled tasks (see deploy/azure/README.md, "Running the gateway as a
  service").

## Teardown (DESTRUCTIVE, [YOU] decides, run by hand)

Stop both processes first. With the isolated profile (`export AZURE_CONFIG_DIR="$HOME/.azure-fleet-gateway"`),
and the names from `deploy/azure/config.env` and ids from `deploy/azure/.state.env`:

```bash
az group delete --subscription <subscription-id> --name <resource-group> --yes
az ad app delete --id <api-app-id>
az ad app delete --id <spa-app-id>
az logout; rm -rf "$HOME/.azure-fleet-gateway"
```

Then delete `deploy/azure/config.env`, `.state.env`, `gateway.json` and `keys/` (deleting `keys/` ends every
session).

## Known gaps in this trial

- First time the sign-in page meets a real tenant; steps 9-10 are the test of it.
- The relay token comes from your own `az` sign-in and has been exercised only for short runs; a run longer
  than an hour tests token renewal (watch the gateway log).
- Live views poll instead of streaming over the relay.
