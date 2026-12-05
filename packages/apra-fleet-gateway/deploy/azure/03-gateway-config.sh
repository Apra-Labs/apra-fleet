#!/usr/bin/env bash
# 03-gateway-config.sh - write the gateway's config file for this deployment and print the start
# commands for the gateway and the supervisor.
#
# Usage: deploy/azure/03-gateway-config.sh [--apply] [--config FILE] [--out FILE]
#   (no flag)  DRY RUN: prints the config file that would be written and the start commands.
#   --apply    writes it (default deploy/azure/gateway.json; keep it out of version control).
#   --out FILE write to FILE instead.
#
# The file holds identifiers only: the Entra preset (tenant, API app, sign-in app), the relay
# namespace and hybrid connection, the supervisor's loopback address and the gateway issuer. The
# gateway creates its PRIVATE signing key on first start in the "keys" folder next to the file
# (never commit or copy it); the supervisor only needs keys/jwks.json.
# Run this on the machine that runs the gateway and the supervisor (or copy the file there). It
# starts NOTHING.

set -euo pipefail
. "$(dirname "${BASH_SOURCE[0]}")/lib.sh"

OUT=""
while [ $# -gt 0 ]; do
  case "$1" in
    --apply) APPLY=1 ;;
    --config) CONFIG_FILE="$2"; shift ;;
    --out) OUT="$2"; shift ;;
    -h|--help) usage; exit 0 ;;
    *) die "unknown argument: $1 (try --help)" ;;
  esac
  shift
done
load_config
load_state
banner

OUT="${OUT:-$LIB_DIR/gateway.json}"
OUT_DIR="$(cd "$(dirname "$OUT")" 2>/dev/null && pwd || dirname "$OUT")"
OUT_W="$(winpath "$OUT")"
JWKS_W="$(winpath "$OUT_DIR/keys/jwks.json")"
BIN_W="$(winpath "$PKG_DIR/bin/fleet-gateway.mjs")"
SUP_PORT="${SUPERVISOR_URL##*:}"
PORT_FLAG=""; [ "$SUP_PORT" = 8787 ] || PORT_FLAG=" --port $SUP_PORT"

CONTENT="$(cat <<EOF
{
  "\$comment": "Written by deploy/azure/03-gateway-config.sh. Identifiers only. The private signing key is created in ./keys on first start.",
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

step "Gateway config file"
say "  target: $OUT"
printf '%s\n' "$CONTENT" | sed 's/^/    | /'
if [ "$APPLY" = 1 ]; then
  ( umask 077; printf '%s\n' "$CONTENT" > "$OUT" )
  say "  written."
else
  say "  (dry run: not written)"
fi

# trusted-front mode exists only in apra-fleet builds that include it, and the installed copy can be
# older than this checkout: prefer the supervisor from the same checkout when it has trusted-front.
SE_DIR="$(cd "$(dirname "$0")/../../.." && pwd)/apra-fleet-se"
if [ -f "$SE_DIR/bin/serve.mjs" ] && [ -f "$SE_DIR/src/supervisor/auth.mjs" ]; then
  SERVE_JS="$SE_DIR/bin/serve.mjs"
  command -v cygpath >/dev/null 2>&1 && SERVE_JS="$(cygpath -w "$SERVE_JS")"
  SERVE="node '$SERVE_JS'"; SERVE_NOTE=""
else
  SERVE="node ~/.apra-fleet/workflows/fleet-sprint/bin/serve.mjs"
  SERVE_NOTE="     (the installed supervisor must be an apra-fleet build with trusted-front mode: its src/supervisor/auth.mjs must exist)"
fi

step "Start (run these yourself)"
say "  0) sign in to the isolated Azure CLI profile ON THIS MACHINE, as the user that holds 'Azure Relay Listener':"
say "       AZURE_CONFIG_DIR='$AZURE_CONFIG_DIR' az login --tenant $TENANT_ID"
say "  1) create the gateway signing key and see the matching supervisor settings:"
say "       node '$BIN_W' keys --config '$OUT_W'"
say "  2) start the supervisor in trusted-front mode, on loopback ($SUPERVISOR_URL):"
say "       FLEET_SUPERVISOR_AUTH=trusted-front FLEET_SUPERVISOR_FRONT_JWKS='$JWKS_W' FLEET_SUPERVISOR_FRONT_ISSUER='$GATEWAY_ISSUER' $SERVE$PORT_FLAG --beads-dir <project>"
[ -n "$SERVE_NOTE" ] && say "$SERVE_NOTE"
say "     (FLEET_SUPERVISOR_FRONT_AUDIENCE keeps its default, fleet-supervisor, which is also the gateway's default.)"
say "  3) start the gateway (it dials out to Azure Relay with the isolated profile's login):"
say "       AZURE_CONFIG_DIR='$AZURE_CONFIG_DIR' node '$BIN_W' run --config '$OUT_W'"
say "     optional first: node '$BIN_W' check --config '$OUT_W'"
say ""
say "  Expected gateway log: '[azure-relay] control channel connected'."
say "  Then open https://$RELAY_HOST/$HYCO_NAME/ in a browser: you are sent to the sign-in page, then to the dashboard."
say "  Users need one of the app roles fleet.viewer, fleet.operator or fleet.admin (02-entra.sh --assign-role)."
say "  Next: 04-verify.sh (dry run first)."
