# deploy/azure: script reference

The step-by-step guide is **[docs/setup-azure.md](../../docs/setup-azure.md)**. This page only describes
the scripts. An installed apra-fleet has them in `~/.apra-fleet/gateway/deploy/azure/`.

Every script is a **dry run** unless `--apply` is given, and no script deletes anything. Run them with
bash (Git Bash on Windows). `--help` prints a script's own usage.

## Common behaviour

- **Isolated Azure CLI profile:** `AZURE_CONFIG_DIR` defaults to `~/.azure-fleet-gateway`, so the kit's
  `az login` never touches the machine's default profile. Every subscription-scoped command passes
  `--subscription`; no script runs `az account set`. `MSYS_NO_PATHCONV=1` stops Git Bash rewriting
  arguments that start with `/`.
- **Gateway home** (`FLEET_GATEWAY_HOME`, default `~/.apra-fleet/gateway-home`): the operator's files,
  outside the install directory so installs and updates never delete them.

  | File | Written by | Holds |
  |---|---|---|
  | `config.env` | you (from `config.example.env`) | tenant, subscription, region, name prefix (shell `KEY=value` syntax) |
  | `.state.env` | 02 | app registration ids (shared by every supervisor) |
  | `supervisors/<hyco>/supervisor.env` | 03 | this supervisor's loopback address |
  | `supervisors/<hyco>/gateway.json` | 03 | this supervisor's gateway config |
  | `supervisors/<hyco>/start-*.sh`, `start-*.cmd` | 03 | start scripts for a service manager |
  | `supervisors/<hyco>/keys/` | the gateway (`keys` / `run`) | the gateway's private signing key and public `jwks.json` |
  | `google-roles.txt` | you (Google sign-in only) | `<role> <email> ...` lines, read by 03 |
  | `supervisors/<hyco>/client-secret` | you (Google sign-in only; never a script) | the Google OAuth client secret (mode 0600) |

  None holds a secret except `keys/gateway-private.pem` and `client-secret`; no script reads either. `CONFIG_FILE=...` / `--config FILE` and
  `STATE_FILE=...` name other files explicitly.
- **Older layout:** `config.env`, `.state.env`, `gateway.json` or `keys/` next to the scripts are reported
  with the commands to move them; they are never used. A script refuses to continue when the old
  `config.env` (or `.state.env`) exists and the gateway home has none, unless the file is named explicitly.
- **Identity provider:** `IDENTITY_PROVIDER` in `config.env`: `entra` (default) or `google`. With `google`,
  00 skips the app-registration check, 02 refuses to run, 03 writes the google preset (`--identity google`
  does the same for one run) and 04 checks for the server-side exchange. The relay is Azure either way.
- **Supervisors:** one hybrid connection = one supervisor = one gateway. `--hyco NAME` (every script)
  selects the supervisor; default `HYCO_NAME` from `config.env`, else `fleet`. The name is the URL path
  `https://<namespace>.servicebus.windows.net/<hyco>/` and the folder `supervisors/<hyco>/`.

## Scripts

| Script | Dry run (default) | `--apply` | Other options |
|---|---|---|---|
| `00-prereqs.sh` | Read-only checks: az and Node versions, sign-in to the isolated profile (prints the `az login --use-device-code` command), subscription visible in the tenant, `Microsoft.Relay` provider, your role on the subscription, whether you may create app registrations | also registers `Microsoft.Relay` | |
| `01-infra.sh` | Lists the hybrid connections already in the namespace; `az deployment sub what-if` of `infra/main.json` | `az deployment sub create`: resource group, Relay namespace (Standard), the hybrid connection (client authorization off) and *Azure Relay Listener* on it. Incremental: other hybrid connections are untouched | `--listener-principal-id ID`, `--listener-principal-type User\|ServicePrincipal` (default: the signed-in user) |
| `02-entra.sh` | Looks up the two app registrations by display name; prints every Microsoft Graph body | creates or updates the API app (identifier URI, v2 tokens, scope `access_as_user`, app roles `fleet.viewer`/`fleet.operator`/`fleet.admin`) and the sign-in app (single-page application; this supervisor's redirect URI merged in, existing ones kept), pre-authorizes the sign-in app, creates the service principals, writes `.state.env` | `--assign-role ROLE --user UPN\|OBJECT-ID` (repeatable; every role to every user) |
| `03-gateway-config.sh` | Prints `gateway.json`, the start commands, and the service commands for this OS; checks the port against the other supervisors in the gateway home. Google: also the redirect URI to register and how to write the secret file | writes the files of `supervisors/<hyco>/` listed above (keys and the secret file are left alone) | `--supervisor-url http://127.0.0.1:PORT`, `--beads-dir PATH` (also writes `start-supervisor.*`), `--out FILE` (only the config file); `--identity entra\|google`, Google: `--client-id`, `--hosted-domain`, `--domain-role`, `--roles-file`, `--admin`/`--operator`/`--viewer EMAIL` |
| `04-verify.sh` | Prints the four checks and their curl commands | runs them (anonymous, read-only): health `200` through the relay, anonymous page `302` to the sign-in page, sign-in page `200`, sign-in config `200` | |

Helpers: `lib.sh` (sourced by every script), `google-identity.mjs` (builds and validates the google identity
section with the gateway's own rules; never sees a secret), `entra-bodies.mjs` (builds the Graph bodies; keeps existing
scope and role ids so re-runs never invalidate tokens or assignments), `infra/main.json` (the
subscription-scope template; no secrets created or output).

## Tests

`test/deploy-dry-run.test.mjs` runs every script in dry run against a fake `az` (`test/azure-deploy/`):
first deployment, existing apps with explicit `CONFIG_FILE`/`STATE_FILE`, adding a second supervisor,
and the old-layout check. It fails if any changing `az` call is executed or a dry run writes a file.
`test/deploy-google.test.mjs` (`test/azure-deploy/dry-run-google.sh`) does the same for Google sign-in, including a
second supervisor and the refusals; `test/docs-google-walkthrough.test.mjs` runs the Google section of
setup-azure.md literally.
