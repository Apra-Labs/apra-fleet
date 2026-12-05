---
name: fleet-gateway-setup
description: Set up fleet-gateway on Azure so people can sign in to a fleet supervisor dashboard from anywhere (Microsoft Entra ID sign-in, Azure Relay, no inbound port), add another supervisor to an existing gateway deployment, or run the gateway as a service. Drives the installed deploy kit dry run first, applies only after the operator approves, and never reads secrets or key files. Trigger on "set up my fleet gateway", "publish the supervisor", "remote access to the fleet dashboard", "add a supervisor to the gateway".
---

# fleet-gateway-setup

You help an operator publish a fleet supervisor through **fleet-gateway** on Azure. The full
procedure, with explanations, is `~/.apra-fleet/gateway/docs/setup-azure.md`: read it before you start
and follow it step by step. This skill is the short form plus the rules you must keep.

## Rules (always)

1. **Dry run, show, ask, then apply.** Every deploy script is a dry run unless `--apply` is given. Run
   it without `--apply`, show the operator the relevant output (what will be created or changed), and
   run it with `--apply` only after the operator says yes. Never pass `--apply` on your own judgement.
2. **Isolated Azure CLI profile only.** The kit uses `AZURE_CONFIG_DIR=$HOME/.azure-fleet-gateway`.
   Never run `az login` for the operator, never use or change the default Azure profile, never run
   `az account set`, and never run any other `az` command that changes Azure. The operator signs in
   themselves.
3. **Never read or print secrets or key files.** Do not open, cat, copy, upload or print anything in a
   `keys/` folder (`gateway-private.pem` above all), tokens, or `az` token caches. You may read and
   write the gateway home's `config.env` (identifiers only); `.state.env`, `gateway.json` and
   `supervisor.env` hold identifiers only and the scripts write them, so you do not need to open them.
4. **Stop at the first unexpected result** (a `[FAIL]`, an error, a what-if showing `- Delete` or
   `~ Modify` of something you did not expect) and report it with the exact text. Do not improvise a
   workaround that changes Azure or Entra.
5. **Human-only steps stay human:** signing in, granting tenant-admin consent, assigning roles in the
   portal when the script was refused, opening the browser to test, deciding to delete anything.
6. **Teardown is destructive and manual.** Show the commands from setup-azure.md; never run them.

## Paths

| What | Where |
|---|---|
| Deploy kit (replaced on every `apra-fleet install`) | `~/.apra-fleet/gateway/deploy/azure/` (call it `$KIT`) |
| Gateway CLI | `node ~/.apra-fleet/gateway/bin/fleet-gateway.mjs` (or `apra-fleet gateway`) |
| Gateway home: the operator's files (kept across installs) | `~/.apra-fleet/gateway-home/` (`FLEET_GATEWAY_HOME`) |
| One supervisor's files | `~/.apra-fleet/gateway-home/supervisors/<hyco>/` |

Run the scripts with bash (Git Bash on Windows). If `~/.apra-fleet/gateway` is missing, the operator
must run `apra-fleet install` (apra-fleet 0.4.7 or newer; not with `--workflows none`).

## Procedure (first supervisor)

1. **Inputs.** Ask the operator for: tenant id, subscription id, Azure region, a name prefix (2-11
   lowercase letters/digits, e.g. `myfleet`), the admin user's sign-in name, and the beads project
   folder the supervisor tracks. Optional: test users for the viewer role. Confirm they have the
   permissions in setup-azure.md, section "What you need".
2. **Tools.** Check `node -v` (22+), `az version` (2.50+), `bash`, `curl`, and that
   `$KIT/00-prereqs.sh` exists.
3. **Config.** `mkdir -p ~/.apra-fleet/gateway-home && cp $KIT/config.example.env ~/.apra-fleet/gateway-home/config.env`,
   then set `TENANT_ID`, `SUBSCRIPTION_ID`, `LOCATION`, `NAME_PREFIX` in it. Show it to the operator.
4. **Prerequisites.** `$KIT/00-prereqs.sh`. The first time it reports `not logged in` and prints a
   command: ask the operator to run it themselves in their own terminal
   (`AZURE_CONFIG_DIR=... az login --tenant <tenant-id> --use-device-code`) and tell you when done.
   Run `00-prereqs.sh` again. If only the `Microsoft.Relay` provider is not registered, show that and,
   after approval, `00-prereqs.sh --apply`. Any other `[FAIL]` is a permissions problem: stop.
5. **Azure resources.** `$KIT/01-infra.sh` (dry run). Show the what-if; expect `+ Create` only.
   After approval: `$KIT/01-infra.sh --apply`.
6. **Entra apps.** `$KIT/02-entra.sh --assign-role fleet.admin --user <admin sign-in name>` (add more
   `--assign-role`/`--user` pairs for test users). Show the plan; after approval, the same with
   `--apply`. If it says a role assignment or consent was refused, hand the operator the portal steps
   it printed (or setup-azure.md, step 6) and wait.
7. **Gateway config.** `$KIT/03-gateway-config.sh --beads-dir <project>` (dry run), then with
   `--apply`. Then run the `keys` command it printed (creates the signing key; do not read the key).
8. **Start.** Ask the operator before starting long-running processes. Start the supervisor and the
   gateway with the commands 03 printed, each as its own background process or terminal. If a
   supervisor already runs on that port without trusted-front mode, ask the operator before stopping
   it. Expected: supervisor log `[supervisor] auth: trusted-front (...)`; gateway log
   `[azure-relay] control channel connected`.
9. **Verify.** `$KIT/04-verify.sh`, then `$KIT/04-verify.sh --apply` (read-only HTTP checks). A `404`
   right after step 5 usually means the role has not propagated yet: wait 5 minutes, restart the
   gateway, check again.
10. **Browser check [operator].** Ask the operator to open `https://<relay host>/<hyco>/` and sign in:
    expect the dashboard with "Signed in as <name> (admin)". A user with no role sees "No access".

## Add another supervisor

One relay namespace and one pair of Entra apps serve every supervisor; each supervisor gets its own
hybrid connection, gateway and loopback port. Use the same steps 5-9 with `--hyco <name>` on every
script (and `--supervisor-url http://127.0.0.1:<free port>` on 03; it refuses a port another
supervisor uses and suggests one). 01 adds only the new hybrid connection and its role assignment;
02 only adds the new redirect URI to the same sign-in app. On another machine: install apra-fleet
there, copy `config.env` and `.state.env` (identifiers only) into its gateway home, have the operator
sign in to the isolated profile there, then do steps 5-10 there with `--hyco <name>`.
Each always-connected gateway costs about USD 10 per month.

## Run as a service

03 `--apply` writes `start-gateway.sh`/`.cmd` (and with `--beads-dir`, `start-supervisor.*`) into the
supervisor's folder and prints the exact Task Scheduler / systemd / launchd commands for this
machine. Show them; the operator decides. The gateway must run as the user who signed in to the
isolated profile.

## Teardown

Point the operator at setup-azure.md, section "Teardown". Do not run it.
