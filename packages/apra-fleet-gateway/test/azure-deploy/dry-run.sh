#!/usr/bin/env bash
# Runs every deploy/azure script in DRY RUN against the fake az in this folder (no Azure contact,
# the real az is never run) and checks the key outputs.
# Usage: test/azure-deploy/dry-run.sh <output file>
#        FAKE_APPS_EXIST=1 test/azure-deploy/dry-run.sh <output file>   (apps already registered: update path)
# The output of all scripts is written to <output file> (the node test parses the gateway config from it).
set -euo pipefail
OUT="${1:?usage: dry-run.sh <output file>}"
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
KIT="$(cd "$HERE/../../deploy/azure" && pwd)"
WORK="$(mktemp -d)"; trap 'rm -rf "$WORK"' EXIT

# The fake az goes into a private bin folder (copied, so its executable bit does not depend on the checkout).
mkdir -p "$WORK/bin"
cp "$HERE/fake-az" "$WORK/bin/az"
chmod +x "$WORK/bin/az"
export PATH="$WORK/bin:$PATH"
export FAKE_AZ_LOG="$WORK/az.log"
export AZURE_CONFIG_DIR="$WORK/azure-profile"
export RETRY_SLEEP=0
export CONFIG_FILE="$WORK/config.env"
export STATE_FILE="$WORK/state.env"
export FAKE_RELAY_UNREG="${FAKE_RELAY_UNREG:-1}"
: > "$OUT"
KIT_BEFORE="$(ls -A "$KIT")"

cat > "$CONFIG_FILE" <<'EOF'
TENANT_ID=11111111-1111-1111-1111-111111111111
SUBSCRIPTION_ID=99999999-9999-9999-9999-999999999999
LOCATION=westeurope
NAME_PREFIX=myfleet
EOF
cat > "$STATE_FILE" <<'EOF'
API_APP_ID=44444444-4444-4444-4444-444444444444
API_SCOPE=api://44444444-4444-4444-4444-444444444444/access_as_user
SPA_APP_ID=66666666-6666-6666-6666-666666666666
EOF

for s in 00-prereqs 01-infra 02-entra 03-gateway-config 04-verify; do
  echo; echo "################ $s.sh (dry run)" | tee -a "$OUT"
  extra=()
  [ "$s" = 02-entra ] && extra=(--assign-role fleet.admin --assign-role fleet.viewer --user alice@example.com)
  bash "$KIT/$s.sh" ${extra[@]+"${extra[@]}"} >> "$OUT" 2>&1 || { echo "FAIL: $s.sh exited non-zero"; tail -20 "$OUT"; exit 1; }
done

# Checks on the output (a missing line fails the run).
expect()     { grep -qF -- "$1" "$OUT" || { echo "FAIL: expected output line not found: $1"; exit 1; }; }
expect_not() { if grep -qF -- "$1" "$OUT"; then echo "FAIL: unexpected output: $1"; exit 1; fi; }
expect "MODE: DRY RUN"
expect "storage account  : none"
expect "hybrid connection: fleet (client authorization OFF"
expect "https://myfleet-fleet-"
expect "/fleet/_gateway/login"
expect '"value": "fleet.viewer"'
expect '"value": "fleet.operator"'
expect '"value": "fleet.admin"'
expect '"requestedAccessTokenVersion": 2'
expect "assign fleet.admin to alice@example.com"
expect '"preset": "entra"'
expect '"type": "azure-relay"'
expect '"hybridConnection": "fleet"'
expect "FLEET_SUPERVISOR_AUTH=trusted-front FLEET_SUPERVISOR_FRONT_JWKS="
expect "FLEET_SUPERVISOR_FRONT_ISSUER='fleet-gateway' node ~/.apra-fleet/workflows/fleet-sprint/bin/serve.mjs --beads-dir <project>"
expect "/_gateway/healthz"
expect "Dry run only. Re-run with --apply"
expect_not "storage blob"
expect_not "static-website"
expect_not "sprint.user"
expect_not "ALLOWED_ORIGINS"
expect_not "_agent"

# Nothing that changes anything may have been executed in a dry run.
if grep -E ' (create|register|update|upload-batch)( |$)|--method (PATCH|POST)' "$FAKE_AZ_LOG" | grep -v '^az deployment sub what-if'; then
  echo "FAIL: a changing az call was executed in a dry run"; exit 1
fi
if [ "$(ls -A "$KIT")" != "$KIT_BEFORE" ]; then echo "FAIL: a dry run changed the kit folder"; exit 1; fi
echo "dry-run checks passed"
