#!/usr/bin/env bash
# 03-gateway-config.sh - write one supervisor's gateway config file (and start scripts for a service
# manager), and print the start commands for that gateway and its supervisor.
#
# Usage: deploy/azure/03-gateway-config.sh [--apply] [--config FILE] [--hyco NAME]
#          [--supervisor-url http://127.0.0.1:PORT] [--beads-dir PATH] [--out FILE]
#   (no flag)  DRY RUN: prints the config file that would be written and the start commands.
#   --apply    writes, in <gateway home>/supervisors/<hyco>/: gateway.json, supervisor.env (the
#              supervisor's address), start-gateway.sh (and start-gateway.cmd on Windows) and, with
#              --beads-dir, start-supervisor.sh (and .cmd). Existing keys/ there are kept.
#   --hyco     the supervisor (hybrid connection); default: HYCO_NAME in config.env, else "fleet".
#   --supervisor-url  this supervisor's loopback address. Each supervisor on one machine needs its own
#              port. Default: what an earlier --apply recorded for this supervisor, else (first
#              supervisor) SUPERVISOR_URL in config.env, else http://127.0.0.1:8787.
#   --beads-dir the project folder this supervisor tracks (used in the printed commands and in
#              start-supervisor.*). Without it the commands show <project>.
#   --out FILE write only the config file, to FILE.
#
# The files hold identifiers and paths only: the Entra preset (tenant, API app, sign-in app), the
# relay namespace and hybrid connection, the supervisor's loopback address and the gateway issuer.
# The gateway creates its PRIVATE signing key on first start in the "keys" folder next to
# gateway.json (never commit or copy it); the supervisor only needs keys/jwks.json.
# Run this on the machine that runs the gateway and the supervisor. It starts NOTHING.

set -euo pipefail
. "$(dirname "${BASH_SOURCE[0]}")/lib.sh"

OUT="" BEADS_DIR=""
while [ $# -gt 0 ]; do
  if parse_shared_opt "$@"; then shift "$SHIFT_N"; continue; fi
  case "$1" in
    --out) [ $# -ge 2 ] || die "--out needs a file"; OUT="$2"; shift ;;
    --supervisor-url) [ $# -ge 2 ] || die "--supervisor-url needs a URL"; SUPERVISOR_URL_ARG="$2"; shift ;;
    --beads-dir) [ $# -ge 2 ] || die "--beads-dir needs a folder"; BEADS_DIR="$2"; shift ;;
    *) die "unknown argument: $1 (try --help)" ;;
  esac
  shift
done
load_config
load_state
banner

WRITE_EXTRAS=1
if [ -n "$OUT" ]; then WRITE_EXTRAS=0; else OUT="$SUPERVISOR_DIR/gateway.json"; fi
OUT_DIR="$(dirname "$OUT")"
OUT_W="$(winpath "$OUT")"
DIR_W="$(winpath "$OUT_DIR")"
JWKS_W="$(winpath "$OUT_DIR/keys/jwks.json")"
BIN_W="$(winpath "$PKG_DIR/bin/fleet-gateway.mjs")"
SUP_PORT="${SUPERVISOR_URL##*:}"
PORT_FLAG=""; [ "$SUP_PORT" = 8787 ] || PORT_FLAG=" --port $SUP_PORT"
IS_WINDOWS=0; command -v cygpath >/dev/null 2>&1 && IS_WINDOWS=1
if [ -n "$BEADS_DIR" ]; then
  [ -d "$BEADS_DIR" ] || die "--beads-dir: no such folder: $BEADS_DIR"
  BEADS_W="$(winpath "$(cd "$BEADS_DIR" && pwd)")"
  BEADS_ARG="'$BEADS_W'"
else
  BEADS_W="" BEADS_ARG="<project>"
fi

step "Supervisors in this gateway home"
CLASH="" MAXPORT=8787
if [ -d "$FLEET_GATEWAY_HOME/supervisors" ]; then
  for ENVF in "$FLEET_GATEWAY_HOME"/supervisors/*/supervisor.env; do
    [ -f "$ENVF" ] || continue
    NAME="$(basename "$(dirname "$ENVF")")"
    URL="$(sed -n 's/^SUPERVISOR_URL=//p' "$ENVF" | tail -1 | tr -d "\"'\r")"
    P="${URL##*:}"
    say "  - $NAME: $URL"
    if [[ "$P" =~ ^[0-9]+$ ]] && [ "$P" -gt "$MAXPORT" ]; then MAXPORT="$P"; fi
    if [ "$NAME" != "$HYCO_NAME" ] && [ "$P" = "$SUP_PORT" ]; then CLASH="$NAME"; fi
  done
fi
say "  this one: $HYCO_NAME -> $SUPERVISOR_URL"
if [ -n "$CLASH" ]; then
  die "supervisor '$CLASH' already uses port $SUP_PORT on this machine. Give '$HYCO_NAME' its own port, e.g.:
    $0 --hyco $HYCO_NAME --supervisor-url http://127.0.0.1:$((MAXPORT + 1))"
fi

CONTENT="$(cat <<EOF
{
  "\$comment": "Written by deploy/azure/03-gateway-config.sh for supervisor '$HYCO_NAME'. Identifiers only. The private signing key is created in ./keys on first start.",
  "supervisor": { "url": "$SUPERVISOR_URL" },
  "gateway": {
    "keyDir": "keys",
    "issuer": "$GATEWAY_ISSUER",
    "roleMap": { "fleet.admin": "admin", "fleet.operator": "operator", "fleet.viewer": "viewer" }
  },
  "identity": {
    "preset": "entra",
    "tenantId": "$TENANT_ID",
    "apiAppId": "$API_APP_ID",
    "clientId": "$SPA_APP_ID"
  },
  "transport": {
    "type": "azure-relay",
    "namespace": "$RELAY_HOST",
    "hybridConnection": "$HYCO_NAME",
    "tokenMode": "azcli",
    "tenant": "$TENANT_ID"
  }
}
EOF
)"

# trusted-front mode exists only in apra-fleet builds that include it. Prefer the supervisor from the
# same apra-fleet checkout (when this kit runs from one), then the installed one next to this kit
# (~/.apra-fleet/workflows/fleet-sprint), then the default install location.
SERVE_JS="" SERVE_NOTE=""
for SE in "$PKG_DIR/../apra-fleet-se" "$PKG_DIR/../workflows/fleet-sprint" "$HOME/.apra-fleet/workflows/fleet-sprint"; do
  if [ -f "$SE/bin/serve.mjs" ] && [ -f "$SE/src/supervisor/auth.mjs" ]; then
    SERVE_JS="$(cd "$SE" && pwd)/bin/serve.mjs"; break
  fi
done
if [ -z "$SERVE_JS" ]; then
  SERVE_JS="$HOME/.apra-fleet/workflows/fleet-sprint/bin/serve.mjs"
  SERVE_NOTE="     NOTE: no supervisor with trusted-front mode was found. Install apra-fleet 0.4.7 or newer (apra-fleet install), which puts it at $SERVE_JS."
fi
SERVE_W="$(winpath "$SERVE_JS")"
DATA_DIR_W=""
if [ "$HYCO_NAME" != "$DEFAULT_HYCO" ]; then
  # An added supervisor on the same machine keeps its own ledger, history and liveness file.
  DATA_DIR_W="$(winpath "$HOME/.apra-fleet-se-$HYCO_NAME")"
fi
DATA_ENV=""; [ -n "$DATA_DIR_W" ] && DATA_ENV="FLEET_SE_DATA_DIR='$DATA_DIR_W' "

# Service managers (launchd above all, also systemd) start with a minimal PATH that has neither node
# nor az: the .sh start scripts use node's absolute path and put node's and az's folders on PATH.
NODE_BIN="$(command -v node || true)"; AZ_BIN="$(command -v az || true)"
[ -n "$NODE_BIN" ] || die "node not found on PATH"
[ -n "$AZ_BIN" ] || die "az not found on PATH (the gateway uses it for its relay token)"
SVC_PATH="$(dirname "$NODE_BIN"):$(dirname "$AZ_BIN")"
# The supervisor also runs bd, git, dolt and the members' tools: its script keeps this shell's whole
# PATH (single quotes escaped), so it finds them under a service manager too.
SUP_PATH_Q="$(printf '%s' "$PATH" | sed "s/'/'\\\\''/g")"

GW_SH="$(cat <<EOF
#!/usr/bin/env bash
# Written by deploy/azure/03-gateway-config.sh: runs the gateway of supervisor '$HYCO_NAME' in the
# foreground (by hand, or from systemd / launchd). Paths and identifiers only.
export AZURE_CONFIG_DIR='$AZURE_CONFIG_DIR'
export PATH='$SVC_PATH':"\$PATH"
exec '$NODE_BIN' '$BIN_W' run --config '$OUT_W'
EOF
)"
GW_CMD="$(cat <<EOF
@echo off
rem Written by deploy/azure/03-gateway-config.sh: runs the gateway of supervisor '$HYCO_NAME' and
rem starts it again 10 seconds after it exits. Output: gateway.log next to this file.
set "AZURE_CONFIG_DIR=$AZURE_CONFIG_DIR"
:loop
node "$BIN_W" run --config "$OUT_W" >> "$DIR_W\\gateway.log" 2>&1
ping -n 11 127.0.0.1 >nul
goto loop
EOF
)"
SUP_FLAGS="--foreground --auth trusted-front --front-jwks '$JWKS_W' --front-issuer '$GATEWAY_ISSUER'$PORT_FLAG --beads-dir '$BEADS_W'"
SUP_SH="$(cat <<EOF
#!/usr/bin/env bash
# Written by deploy/azure/03-gateway-config.sh: runs supervisor '$HYCO_NAME' in trusted-front mode, in
# the foreground (by hand, or from systemd / launchd).
$( [ -n "$DATA_DIR_W" ] && printf "export FLEET_SE_DATA_DIR='%s'" "$DATA_DIR_W" )
export PATH='$SVC_PATH:$SUP_PATH_Q':"\$PATH"
exec '$NODE_BIN' '$SERVE_W' $SUP_FLAGS
EOF
)"
SUP_CMD="$(cat <<EOF
@echo off
rem Written by deploy/azure/03-gateway-config.sh: runs supervisor '$HYCO_NAME' in trusted-front mode
rem and starts it again 10 seconds after it exits. Output: supervisor.log next to this file.
$( [ -n "$DATA_DIR_W" ] && printf 'set "FLEET_SE_DATA_DIR=%s"' "$DATA_DIR_W" )
:loop
node "$SERVE_W" ${SUP_FLAGS//\'/\"} >> "$DIR_W\\supervisor.log" 2>&1
ping -n 11 127.0.0.1 >nul
goto loop
EOF
)"

step "Gateway config file"
say "  target: $OUT"
[ ! -f "$OUT" ] || say "  (exists: it is replaced; keys/ next to it is kept)"
printf '%s\n' "$CONTENT" | sed 's/^/    | /'
FILES=()
if [ "$WRITE_EXTRAS" = 1 ]; then
  FILES+=("supervisor.env" "start-gateway.sh")
  [ "$IS_WINDOWS" = 0 ] || FILES+=("start-gateway.cmd")
  if [ -n "$BEADS_W" ]; then
    FILES+=("start-supervisor.sh"); [ "$IS_WINDOWS" = 0 ] || FILES+=("start-supervisor.cmd")
  fi
  say "  also in $OUT_DIR: ${FILES[*]}$( [ -n "$BEADS_W" ] || printf ' (start-supervisor.* needs --beads-dir)')"
fi
if [ "$APPLY" = 1 ]; then
  (
    umask 077
    mkdir -p "$OUT_DIR"
    printf '%s\n' "$CONTENT" > "$OUT"
    if [ "$WRITE_EXTRAS" = 1 ]; then
      printf '# Written by 03-gateway-config.sh. The loopback address of supervisor %s.\nSUPERVISOR_URL=%s\n' "$HYCO_NAME" "$SUPERVISOR_URL" > "$SUPERVISOR_ENV"
      printf '%s\n' "$GW_SH" > "$OUT_DIR/start-gateway.sh"; chmod 700 "$OUT_DIR/start-gateway.sh"
      # .cmd files get CRLF line ends.
      [ "$IS_WINDOWS" = 0 ] || printf '%s\n' "$GW_CMD" | sed 's/$/\r/' > "$OUT_DIR/start-gateway.cmd"
      if [ -n "$BEADS_W" ]; then
        printf '%s\n' "$SUP_SH" > "$OUT_DIR/start-supervisor.sh"; chmod 700 "$OUT_DIR/start-supervisor.sh"
        [ "$IS_WINDOWS" = 0 ] || printf '%s\n' "$SUP_CMD" | sed 's/$/\r/' > "$OUT_DIR/start-supervisor.cmd"
      fi
    fi
  )
  say "  written."
else
  say "  (dry run: not written)"
fi

step "Start (run these yourself, on this machine)"
say "  0) sign in to the isolated Azure CLI profile, as the user that holds 'Azure Relay Listener' (once per machine):"
say "       AZURE_CONFIG_DIR='$AZURE_CONFIG_DIR' az login --tenant $TENANT_ID --use-device-code"
say "  1) create this gateway's signing key and see the matching supervisor settings:"
say "       node '$BIN_W' keys --config '$OUT_W'"
say "  2) start the supervisor in trusted-front mode, on loopback ($SUPERVISOR_URL), in its own terminal"
say "     (first stop any supervisor already on that port that is not in trusted-front mode, and remove its auto-start;"
say "     curl -s $SUPERVISOR_URL/api/whoami shows the mode, curl -sS -X POST -H 'Content-Type: application/json' -d '{}' $SUPERVISOR_URL/api/shutdown stops it):"
say "       ${DATA_ENV}FLEET_SUPERVISOR_AUTH=trusted-front FLEET_SUPERVISOR_FRONT_JWKS='$JWKS_W' FLEET_SUPERVISOR_FRONT_ISSUER='$GATEWAY_ISSUER' node '$SERVE_W' --foreground$PORT_FLAG --beads-dir $BEADS_ARG"
[ -z "$SERVE_NOTE" ] || say "$SERVE_NOTE"
say "     (FLEET_SUPERVISOR_FRONT_AUDIENCE keeps its default, fleet-supervisor, which is also the gateway's default.)"
[ -z "$DATA_ENV" ] || say "     (FLEET_SE_DATA_DIR: an added supervisor keeps its own sprint history and member reservations; do not let two supervisors use the same fleet members.)"
say "  3) start the gateway (it dials out to Azure Relay with the isolated profile's login), in its own terminal:"
say "       AZURE_CONFIG_DIR='$AZURE_CONFIG_DIR' node '$BIN_W' run --config '$OUT_W'"
say "     optional first: node '$BIN_W' check --config '$OUT_W'"
say ""
say "  Expected gateway log: '[azure-relay] control channel connected'."
say "  Then open https://$RELAY_HOST/$HYCO_NAME/ in a browser: you are sent to the sign-in page, then to the dashboard."
say "  Users need one of the app roles fleet.viewer, fleet.operator or fleet.admin (02-entra.sh --assign-role)."

if [ "$WRITE_EXTRAS" = 1 ]; then
  step "Run as a service, later (optional; as this same user, after the steps above work)"
  SUFFIX_NAME="$HYCO_NAME"
  if [ "$IS_WINDOWS" = 1 ]; then
    say "  Windows Task Scheduler, at your log-on (each .cmd restarts its process 10 seconds after it exits):"
    say "    schtasks /Create /TN \"FleetGateway-$SUFFIX_NAME\" /SC ONLOGON /RL LIMITED /TR \"\\\"$DIR_W\\start-gateway.cmd\\\"\""
    if [ -n "$BEADS_W" ]; then
      say "    schtasks /Create /TN \"FleetSupervisor-$SUFFIX_NAME\" /SC ONLOGON /RL LIMITED /TR \"\\\"$DIR_W\\start-supervisor.cmd\\\"\""
    else
      say "    (re-run with --apply --beads-dir <project> to get start-supervisor.cmd for the supervisor's task)"
    fi
    say "  Remove: schtasks /Delete /TN \"FleetGateway-$SUFFIX_NAME\" /F"
  elif [ "$(uname -s 2>/dev/null)" = Darwin ]; then
    say "  macOS launchd: create ~/Library/LaunchAgents/com.apra-fleet.gateway.$SUFFIX_NAME.plist with"
    say "    Label com.apra-fleet.gateway.$SUFFIX_NAME, ProgramArguments [/bin/bash, $OUT_DIR/start-gateway.sh],"
    say "    RunAtLoad true, KeepAlive true; then: launchctl load -w ~/Library/LaunchAgents/com.apra-fleet.gateway.$SUFFIX_NAME.plist"
    say "  (the same with start-supervisor.sh for the supervisor; see docs/setup-azure.md, Run as a service)"
  else
    say "  Linux systemd user unit ~/.config/systemd/user/fleet-gateway-$SUFFIX_NAME.service:"
    say "    [Unit]"
    say "    Description=fleet-gateway ($SUFFIX_NAME)"
    say "    [Service]"
    say "    ExecStart=$OUT_DIR/start-gateway.sh"
    say "    Restart=always"
    say "    RestartSec=10"
    say "    [Install]"
    say "    WantedBy=default.target"
    say "  then: systemctl --user daemon-reload && systemctl --user enable --now fleet-gateway-$SUFFIX_NAME"
    say "  (the same with start-supervisor.sh for the supervisor; loginctl enable-linger \$USER to start at boot)"
  fi
fi
say ""
say "  Next: 04-verify.sh$( [ "$HYCO_NAME" = "$DEFAULT_HYCO" ] || printf ' --hyco %s' "$HYCO_NAME" ) (dry run first)."
