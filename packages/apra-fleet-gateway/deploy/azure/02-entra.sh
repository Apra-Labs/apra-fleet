#!/usr/bin/env bash
# 02-entra.sh - create or update the two Microsoft Entra app registrations the gateway uses.
#
# Usage: deploy/azure/02-entra.sh [--apply] [--config FILE] [--hyco NAME]
#          [--assign-role ROLE ...] [--user <upn-or-object-id> ...]
#   ROLE: fleet.viewer | fleet.operator | fleet.admin
#   (no flag)  DRY RUN: looks up existing apps (read-only) and prints what would be created or
#              changed, including the exact JSON bodies sent to Microsoft Graph.
#   --apply    creates/updates the apps and service principals and writes .state.env in the gateway
#              home (ids only; shared by every supervisor of the deployment).
#   --hyco     the supervisor whose sign-in page is registered (default: HYCO_NAME in config.env, else
#              "fleet"). For an added supervisor this only ADDS its redirect URI to the same sign-in app.
#   --assign-role / --user  assign every given role to every given user (repeatable).
#
# Creates:
#   * the API app: Application ID URI api://<api-app-id>, v2 access tokens, delegated scope
#     access_as_user, app roles fleet.viewer / fleet.operator / fleet.admin;
#   * the sign-in app (platform "Single-page application") whose redirect URI is the gateway's
#     sign-in page https://<relay host>/<hyco>/_gateway/login (one per supervisor), with permission to the API scope and
#     pre-authorized on it (no consent prompt for the custom scope).
# Idempotent: apps are found by exact display name; existing scope and app-role ids are kept;
# redirect URIs and pre-authorized apps are merged, never removed. The state file holds ids only.
# Nothing is deleted.

set -euo pipefail
. "$(dirname "${BASH_SOURCE[0]}")/lib.sh"

ROLES=(); USERS=()
while [ $# -gt 0 ]; do
  if parse_shared_opt "$@"; then shift "$SHIFT_N"; continue; fi
  case "$1" in
    --assign-role) [ $# -ge 2 ] || die "$1 needs a role"; ROLES+=("$2"); shift ;;
    --user) [ $# -ge 2 ] || die "$1 needs a user"; USERS+=("$2"); shift ;;
    *) die "unknown argument: $1 (try --help)" ;;
  esac
  shift
done
if [ "${#ROLES[@]}" -gt 0 ] && [ "${#USERS[@]}" -eq 0 ]; then die "--assign-role needs at least one --user"; fi
if [ "${#USERS[@]}" -gt 0 ] && [ "${#ROLES[@]}" -eq 0 ]; then die "--user needs at least one --assign-role"; fi
load_config
if [ "$IDENTITY_PROVIDER" = google ]; then
  die "IDENTITY_PROVIDER=google in $CONFIG_FILE: users sign in with Google, so no Entra app registrations are needed. Skip this script and continue with 03-gateway-config.sh (see docs/setup-azure.md, \"Use Google sign-in instead of Microsoft Entra ID\")."
fi
banner
VALID_ROLES="fleet.viewer fleet.operator fleet.admin"
for R in ${ROLES[@]+"${ROLES[@]}"}; do
  case " $VALID_ROLES " in *" $R "*) ;; *) die "role '$R' is not valid (use one of: $VALID_ROLES)" ;; esac
done

TMP="$(mktemp -d)"; trap 'rm -rf "$TMP"' EXIT
HELPER="$(winpath "$LIB_DIR/entra-bodies.mjs")"
W() { winpath "$TMP/$1"; }
GRAPH=https://graph.microsoft.com/v1.0
SCOPE_NAME=access_as_user
LOOKUP_FAILED=0
jget() { node -e 'const d=JSON.parse(require("fs").readFileSync(0,"utf8")||"null");const v=eval("d"+process.argv[1]);process.stdout.write(v==null?"":String(v))' "$1"; }

step "Sign-in redirect URI (the gateway's sign-in page)"
say "  $SIGNIN_URL"
say "  (registered exactly, platform 'Single-page application'; the page redirects back to it)"

# find_app <display name>  -> sets FOUND_ID / FOUND_APPID (empty when none)
find_app() {
  local json n
  FOUND_ID=""; FOUND_APPID=""
  if ! json="$(az ad app list --display-name "$1" --only-show-errors \
        --query "[?displayName=='$1'].{id:id,appId:appId}" -o json 2>/dev/null)"; then
    LOOKUP_FAILED=1; return 0
  fi
  n="$(printf '%s' "$json" | jget '.length')"
  [ "${n:-0}" -le 1 ] || die "more than one app registration is named '$1'. Rename the extras in the portal, or set API_APP_NAME / SPA_APP_NAME."
  if [ "$n" = 1 ]; then
    FOUND_ID="$(printf '%s' "$json" | jget '[0].id')"
    FOUND_APPID="$(printf '%s' "$json" | jget '[0].appId')"
  fi
}

# ensure_app <display name> -> sets APP_OBJ (object id) and APP_ID (client id); creates with --apply
ensure_app() {
  local j
  find_app "$1"
  if [ -n "$FOUND_ID" ]; then
    say "  '$1' exists (app id $FOUND_APPID): will UPDATE"
    APP_OBJ="$FOUND_ID"; APP_ID="$FOUND_APPID"
    az ad app show --id "$APP_OBJ" --only-show-errors -o json > "$TMP/existing.json"
    return 0
  fi
  if [ "$LOOKUP_FAILED" = 1 ]; then
    [ "$APPLY" = 0 ] || die "could not query Entra (not logged in?). Run 00-prereqs.sh."
    warn "could not query Entra; assuming '$1' does not exist (dry run)."
  fi
  say "  '$1' does not exist: will CREATE"
  echo '{}' > "$TMP/existing.json"
  say "  \$ $(fmt_cmd az ad app create --display-name "$1" --sign-in-audience AzureADMyOrg --query '{id:id,appId:appId}' -o json)"
  if [ "$APPLY" = 1 ]; then
    j="$(az ad app create --display-name "$1" --sign-in-audience AzureADMyOrg --only-show-errors --query '{id:id,appId:appId}' -o json)"
    APP_OBJ="$(printf '%s' "$j" | jget '.id')"; APP_ID="$(printf '%s' "$j" | jget '.appId')"
    say "  created: object id $APP_OBJ, app id $APP_ID"
    sleep "$RETRY_SLEEP"   # let Entra replicate the new object before patching it
  else
    say "    (dry run: not executed)"
    APP_OBJ="<new-app-object-id>"; APP_ID="<new-app-id>"
  fi
}

# patch_app <object id> <body file> : show the body, PATCH with --apply
patch_app() {
  say "  PATCH $GRAPH/applications/$1 with body:"
  sed 's/^/      /' "$2"
  run_cmd az rest --method PATCH --url "$GRAPH/applications/$1" --headers Content-Type=application/json --body "@$(winpath "$2")" --only-show-errors
}

# ensure_sp <app id> -> sets SP_OBJ
ensure_sp() {
  SP_OBJ=""
  if [[ "$1" != "<"* ]]; then
    SP_OBJ="$(az_try ad sp list --filter "appId eq '$1'" --query '[0].id' -o tsv | tr -d '\r')"
  fi
  if [ -n "$SP_OBJ" ]; then say "  service principal exists (object id $SP_OBJ)"; return 0; fi
  say "  service principal missing: will CREATE"
  run_cmd az ad sp create --id "$1" --query id -o tsv --only-show-errors
  if [ "$APPLY" = 1 ]; then
    sleep "$RETRY_SLEEP"
    SP_OBJ="$(az ad sp list --filter "appId eq '$1'" --query '[0].id' -o tsv --only-show-errors | tr -d '\r')"
  else SP_OBJ="<new-sp-object-id>"; fi
}

MODE=plan; [ "$APPLY" = 1 ] && MODE=apply

step "API app registration: $API_APP_NAME"
ensure_app "$API_APP_NAME"; API_OBJ="$APP_OBJ"; API_APP_ID="$APP_ID"
cp "$TMP/existing.json" "$TMP/api-existing.json"
node "$HELPER" api "$(W api-existing.json)" "$API_APP_ID" "$(W api-body.json)" "$MODE" "$(W api-ids.json)" \
  || die "could not build the API app body (see the error above)"
SCOPE_ID="$(jget .SCOPE_ID < "$TMP/api-ids.json")"
ROLE_SUMMARY=""
for R in $VALID_ROLES; do
  V="ROLE_ID_${R//./_}"; printf -v "$V" '%s' "$(jget ".$V" < "$TMP/api-ids.json")"
  ROLE_SUMMARY+=" $R=${!V}"
done
say "  scope id: $SCOPE_ID   role ids:$ROLE_SUMMARY"
say "  step 1/2: identifier URI, token version 2, scope '$SCOPE_NAME', app roles"
retry 3 patch_app "$API_OBJ" "$TMP/api-body.json" || die "Graph PATCH of the API app failed (see the error above)"

step "Sign-in app registration: $SPA_APP_NAME"
ensure_app "$SPA_APP_NAME"; SPA_OBJ="$APP_OBJ"; SPA_APP_ID="$APP_ID"
node "$HELPER" spa "$(W existing.json)" "$API_APP_ID" "$SCOPE_ID" "$SIGNIN_URL" "$(W spa-body.json)"
say "  redirect URI for this supervisor (platform: Single-page application): $SIGNIN_URL; permission: the API scope"
say "  redirect URIs after this change (existing ones are kept, never removed):"
node -e 'for (const u of JSON.parse(require("fs").readFileSync(process.argv[1],"utf8")).spa.redirectUris) console.log("    - " + u)' "$(W spa-body.json)"
retry 3 patch_app "$SPA_OBJ" "$TMP/spa-body.json" || die "Graph PATCH of the sign-in app failed (see the error above)"

step "Pre-authorize the sign-in app on the API (no consent prompt for the custom scope)"
say "  step 2/2 (after the scope exists): sign-in app $SPA_APP_ID"
if [ "$APPLY" = 1 ]; then az ad app show --id "$API_OBJ" --only-show-errors -o json > "$TMP/api-now.json"; else cp "$TMP/api-existing.json" "$TMP/api-now.json"; fi
node "$HELPER" preauth "$(W api-now.json)" "$SCOPE_ID" "$SPA_APP_ID" "$(W preauth-body.json)"
retry 3 patch_app "$API_OBJ" "$TMP/preauth-body.json" || die "Graph PATCH (preAuthorizedApplications) failed (see the error above)"

step "Service principals (enterprise applications)"
say "API app:"; ensure_sp "$API_APP_ID"; API_SP="$SP_OBJ"
say "Sign-in app:"; ensure_sp "$SPA_APP_ID"

MANUAL_ASSIGN=0
if [ "${#ROLES[@]}" -gt 0 ]; then
  step "App role assignments"
  for U in "${USERS[@]}"; do
    if is_guid "$U"; then UID_="$U"; else UID_="$(az_try ad user show --id "$U" --query id -o tsv | tr -d '\r')"; fi
    [ -n "$UID_" ] || { warn "cannot resolve user '$U' (check the UPN / permissions); skipping"; MANUAL_ASSIGN=1; continue; }
    for R in "${ROLES[@]}"; do
      V="ROLE_ID_${R//./_}"; RID="${!V}"
      printf '{\n  "principalId": "%s",\n  "resourceId": "%s",\n  "appRoleId": "%s"\n}\n' "$UID_" "$API_SP" "$RID" > "$TMP/assign.json"
      say "  assign $R to $U"
      sed 's/^/      /' "$TMP/assign.json"
      ASSIGN=(az rest --method POST --url "$GRAPH/servicePrincipals/$API_SP/appRoleAssignedTo" --headers Content-Type=application/json --body "@$(winpath "$TMP/assign.json")" --only-show-errors)
      say "  \$ $(fmt_cmd "${ASSIGN[@]}")"
      if [ "$APPLY" = 1 ]; then
        if OUT="$("${ASSIGN[@]}" 2>&1)"; then say "    assigned."
        elif printf '%s' "$OUT" | grep -qi 'already exists'; then say "    already assigned."
        else
          MANUAL_ASSIGN=1
          warn "Graph refused the assignment: $(printf '%s' "$OUT" | head -c 200 | tr '\n' ' ')"
        fi
      else say "    (dry run: not executed)"; fi
    done
  done
  if [ "$MANUAL_ASSIGN" = 1 ]; then
    say ""
    say "  MANUAL STEP: assign the roles in the portal instead: Microsoft Entra admin center > Entra ID > Enterprise applications >"
    say "  '$API_APP_NAME' > Users and groups > Add user/group > pick the user and the role ($(IFS=,; echo "${ROLES[*]}"))."
  fi
fi

step "Result"
API_SCOPE_FULL="api://$API_APP_ID/$SCOPE_NAME"
say "  tenant id      : $TENANT_ID"
say "  API app id     : $API_APP_ID   (gateway identity.apiAppId: the audience of the access tokens)"
say "  API scope      : $API_SCOPE_FULL"
say "  sign-in app id : $SPA_APP_ID   (gateway identity.clientId)"
if [ "$APPLY" = 1 ]; then
  mkdir -p "$(dirname "$STATE_FILE")"
  {
    echo "# Written by 02-entra.sh. Identifiers only, no secrets."
    echo "TENANT_ID=$TENANT_ID"
    echo "API_APP_ID=$API_APP_ID"
    echo "API_APP_OBJECT_ID=$API_OBJ"
    echo "API_SP_OBJECT_ID=$API_SP"
    echo "API_SCOPE=$API_SCOPE_FULL"
    echo "SPA_APP_ID=$SPA_APP_ID"
    echo "SPA_APP_OBJECT_ID=$SPA_OBJ"
  } > "$STATE_FILE"
  say "  state written to: $STATE_FILE"
else
  say "  (dry run: state file not written)"
fi
say "  Roles are per deployment, not per supervisor: a user with fleet.admin is admin on every supervisor that"
say "  uses these two app registrations."
say "  Next: 03-gateway-config.sh$( [ "$HYCO_NAME" = "$DEFAULT_HYCO" ] || printf ' --hyco %s' "$HYCO_NAME" ) (dry run first)."

step "Things a tenant administrator may have to do"
cat <<'EOF'
  Some tenants restrict app creation or user consent. If a step above was refused, ask a tenant admin to:
    1. Create the two app registrations (or grant you the Application Developer / Application Administrator role).
    2. Grant admin consent: Entra admin center > App registrations > <sign-in app> > API permissions >
       "Grant admin consent for <tenant>" (needed if user consent is disabled; the pre-authorization above
       normally avoids the prompt for the custom scope, but sign-in itself still needs openid/profile consent).
    3. Assign users to the API app roles (Enterprise applications > <API app> > Users and groups), if you were
       not allowed to do it with --assign-role. Optionally enable "Assignment required" on that enterprise app
       so that only assigned users can obtain a token.
EOF
