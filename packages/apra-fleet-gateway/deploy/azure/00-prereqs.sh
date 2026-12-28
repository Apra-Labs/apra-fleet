#!/usr/bin/env bash
# 00-prereqs.sh - check that this machine and your accounts can run the rest of the kit.
#
# Usage: deploy/azure/00-prereqs.sh [--apply] [--config FILE] [--hyco NAME]
#   (no flag)  DRY RUN. Read-only checks only; prints the commands it would run to fix things.
#   --apply    additionally registers the resource provider Microsoft.Relay on the subscription
#              if it is not registered yet.
#
# Checks: Azure CLI version, Node >= 22, login to the right tenant in the ISOLATED profile
# (AZURE_CONFIG_DIR, default ~/.azure-fleet-gateway), subscription reachable, provider, your role on
# the subscription (Owner, or Contributor + User Access Administrator), and (best effort) whether
# you may create Entra app registrations (skipped with IDENTITY_PROVIDER=google: no app registrations
# are needed then). Nothing here ever reads keys or tokens.

set -euo pipefail
. "$(dirname "${BASH_SOURCE[0]}")/lib.sh"
parse_common "$@"
load_config
banner

PROBLEMS=0
ok()   { say "  [ OK ] $*"; }
bad()  { say "  [FAIL] $*"; PROBLEMS=$((PROBLEMS + 1)); }
note() { say "  [ .. ] $*"; }

step "Azure CLI and Node"
AZ_VER="$(az_try version --query '"azure-cli"' -o tsv | tr -d '\r')"
if [ -z "$AZ_VER" ]; then bad "Azure CLI ('az') not found or not working. Install: https://learn.microsoft.com/cli/azure/install-azure-cli"
else ok "Azure CLI $AZ_VER"; fi

if command -v node >/dev/null 2>&1; then
  NODE_MAJOR="$(node -p 'process.versions.node.split(".")[0]')"
  if [ "$NODE_MAJOR" -ge 22 ]; then ok "Node $(node -v)"; else bad "Node $(node -v) found, need >= 22"; fi
else bad "Node not found (need >= 22)"; fi

step "Login (isolated profile)"
LOGIN_CMD="AZURE_CONFIG_DIR='$AZURE_CONFIG_DIR' az login --tenant $TENANT_ID --use-device-code"
ACTIVE_TENANT="$(az_try account show --subscription "$SUBSCRIPTION_ID" --query tenantId -o tsv | tr -d '\r')"
LOGGED_IN=0
if [ -z "$ACTIVE_TENANT" ]; then
  bad "not logged in in this profile, or subscription $SUBSCRIPTION_ID is not visible to it."
  say "       Run this yourself, in a terminal (it only affects the isolated profile; it prints a code to enter at"
  say "       https://microsoft.com/devicelogin in any browser; drop --use-device-code to sign in in a local browser instead):"
  say "         $LOGIN_CMD"
elif [ "$(printf '%s' "$ACTIVE_TENANT" | tr 'A-F' 'a-f')" != "$(printf '%s' "$TENANT_ID" | tr 'A-F' 'a-f')" ]; then
  bad "subscription belongs to tenant $ACTIVE_TENANT, config says $TENANT_ID. Fix config.env, or log in again:"
  say "         $LOGIN_CMD"
else
  ok "logged in; subscription $SUBSCRIPTION_ID is reachable in tenant $TENANT_ID"
  LOGGED_IN=1
fi

if [ "$LOGGED_IN" = 1 ]; then
  step "Resource provider"
  STATE="$(az_try provider show --subscription "$SUBSCRIPTION_ID" --namespace Microsoft.Relay --query registrationState -o tsv | tr -d '\r')"
  if [ "$STATE" = "Registered" ]; then ok "Microsoft.Relay is Registered"
  else
    note "Microsoft.Relay is '${STATE:-unknown}'; it must be Registered (registration takes a minute or two)"
    run_cmd az provider register --subscription "$SUBSCRIPTION_ID" --namespace Microsoft.Relay
  fi

  step "Your role on the subscription"
  OID="$(caller_object_id)"
  if [ -z "$OID" ]; then
    note "could not resolve your user object id (service principal login?). Check roles in the portal: Subscriptions > Access control (IAM)."
  else
    ROLES="$(az_try role assignment list --subscription "$SUBSCRIPTION_ID" --assignee "$OID" --include-inherited --include-groups \
      --scope "/subscriptions/$SUBSCRIPTION_ID" --query '[].roleDefinitionName' -o tsv | tr -d '\r')"
    # A here-string, not a pipe: grep -q stops reading at the first match, and under pipefail the
    # writer's SIGPIPE would turn that match into "not found".
    has() { grep -qx -- "$1" <<<"$ROLES"; }
    if has Owner; then ok "Owner on the subscription (can create resources and role assignments)"
    elif has Contributor && { has "User Access Administrator" || has "Role Based Access Control Administrator"; }; then
      ok "Contributor + role-assignment rights (can create resources and role assignments)"
    elif has Contributor; then
      bad "Contributor only: 01-infra.sh creates a role assignment and will fail. Ask for User Access Administrator (or Owner) on the subscription."
    elif [ -z "$ROLES" ]; then
      bad "no role assignments found for you on the subscription (or the query was not allowed). You need Owner, or Contributor + User Access Administrator."
    else
      bad "roles found: $(printf '%s' "$ROLES" | tr '\n' ',' | sed 's/,$//'). You need Owner, or Contributor + User Access Administrator."
    fi
  fi

  if [ "$IDENTITY_PROVIDER" = google ]; then
  step "Entra app registrations"
  ok "not needed: IDENTITY_PROVIDER=google (users sign in with Google; 02-entra.sh is skipped)"
  else
  step "Entra: can you create app registrations? (best effort)"
  ALLOWED="$(az_try rest --method GET --url https://graph.microsoft.com/v1.0/policies/authorizationPolicy \
    --query defaultUserRolePermissions.allowedToCreateApps -o tsv | tr -d '\r')"
  DIRROLES="$(az_try rest --method GET --url 'https://graph.microsoft.com/v1.0/me/transitiveMemberOf/microsoft.graph.directoryRole' \
    --query 'value[].displayName' -o tsv | tr -d '\r')"
  PRIV="$(printf '%s\n' "$DIRROLES" | grep -E '^(Global Administrator|Application Administrator|Cloud Application Administrator|Application Developer)$' | tr '\n' ',' | sed 's/,$//' || true)"
  say "  tenant setting allowedToCreateApps : ${ALLOWED:-unknown}"
  say "  directory roles that can create apps: ${PRIV:-none found}"
  if [ -n "$PRIV" ] || [ "$ALLOWED" = "true" ]; then ok "app registrations: probably yes"
  elif [ "$ALLOWED" = "false" ]; then bad "app registrations: probably NO (the tenant blocks users from creating apps and you hold no app-creating role). See docs/setup-azure.md, Troubleshooting."
  else note "app registrations: unknown (the tenant policy could not be read). 02-entra.sh will tell you if it is refused."; fi
  fi
fi

step "Summary"
if [ "$PROBLEMS" = 0 ]; then say "All checks passed."; else say "$PROBLEMS problem(s) found; fix them before running 01-infra.sh."; fi
[ "$APPLY" = 1 ] || say "(dry run: the provider was not registered; re-run with --apply to register it)"
exit $(( PROBLEMS > 0 ? 1 : 0 ))
