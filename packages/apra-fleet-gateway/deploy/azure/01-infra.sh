#!/usr/bin/env bash
# 01-infra.sh - create the Azure resources: resource group, Relay namespace + hybrid connection
# (client authorization OFF: the gateway validates every request), and the 'Azure Relay Listener'
# role on the hybrid connection for the identity that runs the gateway.
#
# Usage: deploy/azure/01-infra.sh [--apply] [--config FILE]
#          [--listener-principal-id ID] [--listener-principal-type User|ServicePrincipal]
#   (no flag)  DRY RUN: resolves the principal id (read-only) and runs `az deployment sub what-if`,
#              which shows what would be created. Nothing is changed.
#   --apply    runs `az deployment sub create` (template infra/main.json).
#
# The listener principal defaults to the signed-in user (the person who runs the gateway).
# No storage account and no static website are created: the gateway serves its own sign-in page.
# Re-running is safe: the deployment is incremental and idempotent. Nothing is ever deleted.

set -euo pipefail
. "$(dirname "${BASH_SOURCE[0]}")/lib.sh"

LISTENER_ID="" LISTENER_TYPE="User"
while [ $# -gt 0 ]; do
  case "$1" in
    --apply) APPLY=1 ;;
    --config) CONFIG_FILE="$2"; shift ;;
    --listener-principal-id) LISTENER_ID="$2"; shift ;;
    --listener-principal-type) LISTENER_TYPE="$2"; shift ;;
    -h|--help) usage; exit 0 ;;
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
say "  role assignment  : 'Azure Relay Listener' on the hybrid connection"
say "  storage account  : none (the gateway serves its own sign-in page)"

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
DEPLOY_NAME="fleet-gateway-infra"
PARAMS=(
  resourceGroupName="$RESOURCE_GROUP" location="$LOCATION"
  relayNamespaceName="$RELAY_NAMESPACE" hybridConnectionName="$HYCO_NAME"
  listenerPrincipalId="$LISTENER_ID" listenerPrincipalType="$LISTENER_TYPE"
)
TPL_ARG="$(winpath "$TEMPLATE")"

if [ "$APPLY" = 0 ]; then
  step "What-if (read-only)"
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
say "Next: 02-entra.sh (dry run first), which registers the apps with $SIGNIN_URL as the sign-in redirect URI."
