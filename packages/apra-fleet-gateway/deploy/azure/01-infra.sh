#!/usr/bin/env bash
# 01-infra.sh - create the Azure resources: resource group, Relay namespace + one hybrid connection
# for this supervisor (client authorization OFF: the gateway validates every request), and the
# 'Azure Relay Listener' role on that hybrid connection for the identity that runs the gateway.
#
# Usage: deploy/azure/01-infra.sh [--apply] [--config FILE] [--hyco NAME]
#          [--listener-principal-id ID] [--listener-principal-type User|ServicePrincipal]
#   (no flag)  DRY RUN: resolves the principal id (read-only), lists the hybrid connections that
#              already exist in the namespace, and runs `az deployment sub what-if`, which shows what
#              would be created. Nothing is changed.
#   --apply    runs `az deployment sub create` (template infra/main.json).
#   --hyco     the supervisor's hybrid connection (default: HYCO_NAME in config.env, else "fleet").
#              Run again with another name to add a supervisor to the same namespace: only that
#              hybrid connection and its role assignment are created; existing ones are not touched.
#
# The listener principal defaults to the signed-in user (the person who runs the gateway).
# No storage account and no static website are created: the gateway serves its own sign-in page.
# Re-running is safe: the deployment is incremental and idempotent. Nothing is ever deleted.

set -euo pipefail
. "$(dirname "${BASH_SOURCE[0]}")/lib.sh"

LISTENER_ID="" LISTENER_TYPE="User"
while [ $# -gt 0 ]; do
  if parse_shared_opt "$@"; then shift "$SHIFT_N"; continue; fi
  case "$1" in
    --listener-principal-id) [ $# -ge 2 ] || die "$1 needs a value"; LISTENER_ID="$2"; shift ;;
    --listener-principal-type) [ $# -ge 2 ] || die "$1 needs a value"; LISTENER_TYPE="$2"; shift ;;
    *) die "unknown argument: $1 (try --help)" ;;
  esac
  shift
done
case "$LISTENER_TYPE" in User|ServicePrincipal) ;; *) die "principal type must be User or ServicePrincipal" ;; esac
load_config
banner

step "Plan"
say "  subscription     : $SUBSCRIPTION_ID"
say "  resource group   : $RESOURCE_GROUP ($LOCATION)"
say "  relay namespace  : $RELAY_NAMESPACE (Standard)  -> $RELAY_HOST"
say "  hybrid connection: $HYCO_NAME (client authorization OFF: the gateway validates every request)"
say "  role assignment  : 'Azure Relay Listener' on the hybrid connection $HYCO_NAME"
say "  storage account  : none (the gateway serves its own sign-in page)"

step "Hybrid connections already in the namespace (read-only)"
EXISTING="$(az_try relay hyco list --subscription "$SUBSCRIPTION_ID" --resource-group "$RESOURCE_GROUP" \
  --namespace-name "$RELAY_NAMESPACE" --query '[].name' -o tsv | tr -d '\r')"
if [ -z "$EXISTING" ]; then
  say "  none found (new namespace, or not visible yet)"
else
  printf '%s\n' "$EXISTING" | sed 's/^/  - /'
  # No pipe into grep -q: under pipefail an early match would read as "not found" (SIGPIPE).
  if grep -qx -- "$HYCO_NAME" <<<"$EXISTING"; then
    say "  '$HYCO_NAME' exists: re-running is safe (no change expected)."
  else
    say "  '$HYCO_NAME' is new: it is ADDED; the hybrid connections listed above are left exactly as they are."
  fi
fi

step "Resolve the listener principal (read-only)"
UNRESOLVED=0
if [ -z "$LISTENER_ID" ]; then
  ME="$(caller_object_id)"
  if [ -z "$ME" ]; then
    warn "could not resolve the signed-in user's object id (not logged in? service principal?). Pass --listener-principal-id."
    ME="<signed-in-user-object-id>"; UNRESOLVED=1
  fi
  LISTENER_ID="$ME"
fi
say "  listener (Azure Relay Listener): $LISTENER_ID ($LISTENER_TYPE)"
if [ "$UNRESOLVED" = 0 ]; then is_guid "$LISTENER_ID" || die "the principal id must be a GUID (object id)"; fi

TEMPLATE="$LIB_DIR/infra/main.json"
# One deployment record per hybrid connection, so adding a supervisor never rewrites another's record.
DEPLOY_NAME="fleet-gateway-infra-$HYCO_NAME"
DEPLOY_NAME="${DEPLOY_NAME:0:64}"
PARAMS=(
  resourceGroupName="$RESOURCE_GROUP" location="$LOCATION"
  relayNamespaceName="$RELAY_NAMESPACE" hybridConnectionName="$HYCO_NAME"
  listenerPrincipalId="$LISTENER_ID" listenerPrincipalType="$LISTENER_TYPE"
)
TPL_ARG="$(winpath "$TEMPLATE")"

if [ "$APPLY" = 0 ]; then
  step "What-if (read-only)"
  say "  Expected: '+ Create' for the hybrid connection $HYCO_NAME and its role assignment (and, on the first run,"
  say "  for the resource group and the namespace). An existing namespace shows as unchanged ('=' or no line)."
  say "  Other hybrid connections are not in the template and the deployment is incremental, so they never"
  say "  appear as '- Delete'. Anything shown as '- Delete' is unexpected: stop and investigate."
  say "  \$ $(fmt_cmd az deployment sub what-if --subscription "$SUBSCRIPTION_ID" --location "$LOCATION" --name "$DEPLOY_NAME" --template-file "$TPL_ARG" --parameters "${PARAMS[@]}")"
  if [ "$UNRESOLVED" = 1 ]; then
    say "    (skipped: principal id unresolved; the what-if needs a real id)"
  else
    az deployment sub what-if --subscription "$SUBSCRIPTION_ID" --location "$LOCATION" --name "$DEPLOY_NAME" \
      --template-file "$TPL_ARG" --parameters "${PARAMS[@]}" --only-show-errors \
      || warn "what-if failed (not logged in, provider not registered, or no permission). Run 00-prereqs.sh."
  fi
  say ""
  say "Dry run complete. Nothing was changed. Re-run with --apply to deploy."
  exit 0
fi

[ "$UNRESOLVED" = 0 ] || die "principal id unresolved; cannot apply"

step "Deploy (subscription scope)"
run_cmd az deployment sub create --subscription "$SUBSCRIPTION_ID" --location "$LOCATION" --name "$DEPLOY_NAME" \
  --template-file "$TPL_ARG" --parameters "${PARAMS[@]}" --query properties.outputs -o json --only-show-errors

step "Result"
say "  relay host         : $RELAY_HOST"
say "  hybrid connection  : $HYCO_NAME"
say "  supervisor URL     : https://$RELAY_HOST/$HYCO_NAME/   (sign-in page: $SIGNIN_URL)"
say ""
say "Next: 02-entra.sh$( [ "$HYCO_NAME" = "$DEFAULT_HYCO" ] || printf ' --hyco %s' "$HYCO_NAME" ) (dry run first), which registers $SIGNIN_URL as a sign-in redirect URI."
