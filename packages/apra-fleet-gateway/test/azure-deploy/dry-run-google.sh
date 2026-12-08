#!/usr/bin/env bash
# Runs the deploy/azure scripts for GOOGLE sign-in (Azure Relay transport) in DRY RUN against the fake
# az in this folder (no Azure contact, the real az is never run) and checks the key outputs.
# Usage: SCENARIO=<first|flags|second|invalid> test/azure-deploy/dry-run-google.sh <output file>
#   first   IDENTITY_PROVIDER=google, client id and domain in config.env, roles in google-roles.txt
#   flags   config.env without Google settings: everything from 03's flags
#   second  add a second supervisor "build2" to a Google deployment whose first one is "fleet"
#   invalid 03 refuses bad Google settings loudly (and the Google flags with Entra)
# The output of all scripts is written to <output file> (the node test parses the gateway config from it).
# No client secret exists anywhere in this test: the kit never reads or writes one.
set -euo pipefail
OUT="${1:?usage: dry-run-google.sh <output file>}"
SCENARIO="${SCENARIO:-first}"
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
KIT="$(cd "${KIT_DIR:-$HERE/../../deploy/azure}" && pwd)"
WORK="$(mktemp -d)"; trap 'rm -rf "$WORK"' EXIT

mkdir -p "$WORK/bin"
cp "$HERE/fake-az" "$WORK/bin/az"
chmod +x "$WORK/bin/az"
export PATH="$WORK/bin:$PATH"
export FAKE_AZ_LOG="$WORK/az.log"
export AZURE_CONFIG_DIR="$WORK/azure-profile"
export RETRY_SLEEP=0
export FLEET_GATEWAY_HOME="$WORK/home"
export FAKE_RELAY_UNREG=0
unset IDENTITY_PROVIDER GOOGLE_CLIENT_ID GOOGLE_HOSTED_DOMAIN GOOGLE_DOMAIN_ROLE
: > "$OUT"
: > "$FAKE_AZ_LOG"
KIT_BEFORE="$(ls -A "$KIT")"
SUB=99999999-9999-9999-9999-999999999999
SUFFIX="$(node -e 'process.stdout.write(require("crypto").createHash("sha1").update(process.argv[1]).digest("hex").slice(0,5))' "$SUB/myfleet")"
RELAY="https://myfleet-fleet-$SUFFIX.servicebus.windows.net"
CID=123456789012-testclientabc.apps.googleusercontent.com

write_config() {
  cat > "$1" <<EOF
TENANT_ID=11111111-1111-1111-1111-111111111111
SUBSCRIPTION_ID=$SUB
LOCATION=westeurope
NAME_PREFIX=myfleet
EOF
}
write_google() {
  cat >> "$1" <<EOF
IDENTITY_PROVIDER=google
GOOGLE_CLIENT_ID=$CID
GOOGLE_HOSTED_DOMAIN=example.com
GOOGLE_DOMAIN_ROLE=viewer
EOF
}
expect()     { grep -qF -- "$1" "$OUT" || { echo "FAIL: expected output line not found: $1"; exit 1; }; }
expect_not() { if grep -qF -- "$1" "$OUT"; then echo "FAIL: unexpected output: $1"; exit 1; fi; }
no_changes_executed() {
  if grep -E ' (create|register|update|upload-batch)( |$)|--method (PATCH|POST)' "$FAKE_AZ_LOG" | grep -v '^az deployment sub what-if'; then
    echo "FAIL: a changing az call was executed in a dry run"; exit 1
  fi
  if grep -E '^az (ad app|ad sp|ad user|rest) ' "$FAKE_AZ_LOG"; then echo "FAIL: Google sign-in touched Entra / Microsoft Graph"; exit 1; fi
  if [ "$(ls -A "$KIT")" != "$KIT_BEFORE" ]; then echo "FAIL: a dry run changed the kit folder"; exit 1; fi
}
run() {  # run <script> [args...]: appends to $OUT, fails the test on a non-zero exit
  local s="$1"; shift
  echo; echo "################ $s.sh $* (dry run)" | tee -a "$OUT"
  bash "$KIT/$s.sh" "$@" >> "$OUT" 2>&1 || { echo "FAIL: $s.sh exited non-zero"; tail -20 "$OUT"; exit 1; }
}
refuses() {  # refuses <expected message> <script> [args...]: the script must exit non-zero with the message
  local msg="$1" s="$2"; shift 2
  if bash "$KIT/$s.sh" "$@" > "$WORK/refused.txt" 2>&1; then echo "FAIL: $s.sh $* was accepted"; cat "$WORK/refused.txt"; exit 1; fi
  grep -qF -- "$msg" "$WORK/refused.txt" || { echo "FAIL: $s.sh $*: message not found: $msg"; cat "$WORK/refused.txt"; exit 1; }
  { echo "################ $s.sh $* (refused)"; cat "$WORK/refused.txt"; } >> "$OUT"
}

mkdir -p "$FLEET_GATEWAY_HOME"
case "$SCENARIO" in
first)
  write_config "$FLEET_GATEWAY_HOME/config.env"; write_google "$FLEET_GATEWAY_HOME/config.env"
  cat > "$FLEET_GATEWAY_HOME/google-roles.txt" <<'EOF'
# role  email address(es)
admin    ada.admin@example.com
operator otto.operator@example.com, olga.operator@example.com
EOF
  run 00-prereqs
  run 01-infra
  refuses "IDENTITY_PROVIDER=google" 02-entra --assign-role fleet.admin --user ada.admin@example.com
  run 03-gateway-config
  run 04-verify
  expect "not needed: IDENTITY_PROVIDER=google"
  expect "Identity         : google"
  expect '"preset": "google"'
  expect "\"clientId\": \"$CID\""
  expect '"hostedDomain": "example.com"'
  expect '"ada.admin@example.com"'
  expect '"olga.operator@example.com"'
  expect '"example.com": "viewer"'
  expect '"type": "azure-relay"'
  expect '"hybridConnection": "fleet"'
  expect "authorised redirect URI to register on the OAuth client (exactly): $RELAY/fleet/_gateway/login"
  expect "roles file      : $FLEET_GATEWAY_HOME/google-roles.txt"
  expect "put the Google OAuth client secret into $FLEET_GATEWAY_HOME/supervisors/fleet/client-secret yourself"
  expect "read -rs -p 'Client secret: ' S"
  expect "the OAuth client secret is NOT in this file"
  expect "Users need a role in identity.roleAssignments"
  expect "Next [MANUAL]: open $RELAY/fleet/ in a browser and sign in with a Google account"
  expect "$RELAY/fleet/_gateway/healthz"
  expect_not '"roleMap"'
  expect_not "\"fleet.admin\""
  expect_not "state file not found"
  [ ! -e "$FLEET_GATEWAY_HOME/.state.env" ] || { echo "FAIL: a .state.env appeared"; exit 1; }
  [ ! -e "$FLEET_GATEWAY_HOME/supervisors" ] || { echo "FAIL: a dry run wrote into the gateway home"; exit 1; }
  # --apply writes only local files, and never a client secret.
  bash "$KIT/03-gateway-config.sh" --apply > "$WORK/apply.txt" 2>&1 || { echo "FAIL: 03 --apply failed"; tail -20 "$WORK/apply.txt"; exit 1; }
  [ -f "$FLEET_GATEWAY_HOME/supervisors/fleet/gateway.json" ] || { echo "FAIL: no gateway.json"; exit 1; }
  [ ! -e "$FLEET_GATEWAY_HOME/supervisors/fleet/client-secret" ] || { echo "FAIL: 03 wrote a client-secret file"; exit 1; }
  # 04 reads the preset from the written gateway.json.
  run 04-verify
  ;;
flags)
  write_config "$FLEET_GATEWAY_HOME/config.env"
  run 03-gateway-config --identity google --client-id "$CID" --admin ada.admin@example.com --viewer Vera.Viewer@example.org --viewer vera.viewer@example.org
  expect '"preset": "google"'
  expect '"admin": ['
  expect '"Vera.Viewer@example.org"'
  expect "domain          : any Google account (no --hosted-domain)"
  expect "roles file      : none"
  expect_not '"hostedDomain"'
  expect_not '"domainRoles"'
  expect_not '"vera.viewer@example.org"'
  ;;
second)
  write_config "$FLEET_GATEWAY_HOME/config.env"; write_google "$FLEET_GATEWAY_HOME/config.env"
  printf 'admin ada.admin@example.com\n' > "$FLEET_GATEWAY_HOME/google-roles.txt"
  mkdir -p "$FLEET_GATEWAY_HOME/supervisors/fleet"
  printf 'SUPERVISOR_URL=http://127.0.0.1:8787\n' > "$FLEET_GATEWAY_HOME/supervisors/fleet/supervisor.env"
  export FAKE_HYCOS="fleet"
  run 01-infra --hyco build2
  run 03-gateway-config --hyco build2 --supervisor-url http://127.0.0.1:8788
  run 04-verify --hyco build2
  expect "'build2' is new: it is ADDED"
  expect "hybridConnectionName=build2"
  expect "target: $FLEET_GATEWAY_HOME/supervisors/build2/gateway.json"
  expect '"hybridConnection": "build2"'
  expect '"url": "http://127.0.0.1:8788"'
  expect '"preset": "google"'
  expect "authorised redirect URI to register on the OAuth client (exactly): $RELAY/build2/_gateway/login"
  expect "put the Google OAuth client secret into $FLEET_GATEWAY_HOME/supervisors/build2/client-secret yourself"
  expect "cp -p <first supervisor>/client-secret '$FLEET_GATEWAY_HOME/supervisors/build2/client-secret'"
  expect "$RELAY/build2/_gateway/healthz"
  expect_not '"hybridConnection": "fleet"'
  ;;
invalid)
  write_config "$FLEET_GATEWAY_HOME/config.env"
  # Before the OAuth client exists: the dry run prints the redirect URI to create it with, then stops
  # (exit 0, nothing written); --apply refuses.
  run 03-gateway-config --identity google --admin ada.admin@example.com
  expect "authorised redirect URI to register on the OAuth client (exactly): $RELAY/fleet/_gateway/login"
  expect "OAuth client id : [TODO] not set yet"
  expect "Dry run stopped here: nothing was written."
  [ ! -e "$FLEET_GATEWAY_HOME/supervisors" ] || { echo "FAIL: the stopped dry run wrote into the gateway home"; exit 1; }
  refuses "GOOGLE_CLIENT_ID is not set" 03-gateway-config --identity google --admin ada.admin@example.com --apply
  [ ! -e "$FLEET_GATEWAY_HOME/supervisors/fleet/gateway.json" ] || { echo "FAIL: --apply without a client id wrote gateway.json"; exit 1; }
  refuses "is not a Google OAuth client id" 03-gateway-config --identity google --client-id not-a-client-id --admin ada.admin@example.com
  refuses "nobody could sign in" 03-gateway-config --identity google --client-id "$CID"
  refuses '"not-an-email" is not an email address' 03-gateway-config --identity google --client-id "$CID" --admin not-an-email
  refuses "is listed under both viewer and admin" 03-gateway-config --identity google --client-id "$CID" --admin a@example.com --viewer A@example.com
  refuses "--domain-role needs --hosted-domain" 03-gateway-config --identity google --client-id "$CID" --domain-role viewer
  refuses "--hosted-domain \"Example.COM\" is not a lower-case domain name" 03-gateway-config --identity google --client-id "$CID" --hosted-domain Example.COM --admin a@example.com
  printf 'owner a@example.com\n' > "$WORK/roles.txt"
  refuses "line 1: \"owner\" is not a role" 03-gateway-config --identity google --client-id "$CID" --roles-file "$WORK/roles.txt"
  refuses "--identity must be entra or google" 03-gateway-config --identity okta
  refuses "are for --identity google" 03-gateway-config --client-id "$CID"
  printf 'IDENTITY_PROVIDER=okta\n' >> "$FLEET_GATEWAY_HOME/config.env"
  refuses "IDENTITY_PROVIDER in" 00-prereqs
  ;;
*) echo "unknown SCENARIO $SCENARIO"; exit 2 ;;
esac

no_changes_executed
echo "dry-run checks passed"
