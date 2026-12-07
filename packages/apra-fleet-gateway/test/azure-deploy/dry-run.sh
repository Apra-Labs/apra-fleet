#!/usr/bin/env bash
# Runs every deploy/azure script in DRY RUN against the fake az in this folder (no Azure contact,
# the real az is never run) and checks the key outputs.
# Usage: test/azure-deploy/dry-run.sh <output file>
#        FAKE_APPS_EXIST=1 test/azure-deploy/dry-run.sh <output file>   (apps already registered: update path)
#        SCENARIO=second test/azure-deploy/dry-run.sh <output file>     (add a second supervisor "build2" to
#                                                                         a deployment whose first one is "fleet")
#        SCENARIO=legacy test/azure-deploy/dry-run.sh <output file>     (old config.env next to the scripts)
# The output of all scripts is written to <output file> (the node test parses the gateway config from it).
# KIT_DIR=<folder> runs the kit from another folder (for example an installed copy) instead of this checkout.
set -euo pipefail
OUT="${1:?usage: dry-run.sh <output file>}"
SCENARIO="${SCENARIO:-first}"
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
KIT="$(cd "${KIT_DIR:-$HERE/../../deploy/azure}" && pwd)"
WORK="$(mktemp -d)"; trap 'rm -rf "$WORK"' EXIT

# The fake az goes into a private bin folder (copied, so its executable bit does not depend on the checkout).
mkdir -p "$WORK/bin"
cp "$HERE/fake-az" "$WORK/bin/az"
chmod +x "$WORK/bin/az"
export PATH="$WORK/bin:$PATH"
export FAKE_AZ_LOG="$WORK/az.log"
export AZURE_CONFIG_DIR="$WORK/azure-profile"
export RETRY_SLEEP=0
export FLEET_GATEWAY_HOME="$WORK/home"
export FAKE_RELAY_UNREG="${FAKE_RELAY_UNREG:-1}"
: > "$OUT"
: > "$FAKE_AZ_LOG"
KIT_BEFORE="$(ls -A "$KIT")"
SUB=99999999-9999-9999-9999-999999999999
SUFFIX="$(node -e 'process.stdout.write(require("crypto").createHash("sha1").update(process.argv[1]).digest("hex").slice(0,5))' "$SUB/myfleet")"
RELAY="https://myfleet-fleet-$SUFFIX.servicebus.windows.net"

write_config() {
  cat > "$1" <<EOF
TENANT_ID=11111111-1111-1111-1111-111111111111
SUBSCRIPTION_ID=$SUB
LOCATION=westeurope
NAME_PREFIX=myfleet
EOF
}
write_state() {
  cat > "$1" <<'EOF'
API_APP_ID=44444444-4444-4444-4444-444444444444
API_SCOPE=api://44444444-4444-4444-4444-444444444444/access_as_user
SPA_APP_ID=66666666-6666-6666-6666-666666666666
EOF
}
expect()     { grep -qF -- "$1" "$OUT" || { echo "FAIL: expected output line not found: $1"; exit 1; }; }
expect_not() { if grep -qF -- "$1" "$OUT"; then echo "FAIL: unexpected output: $1"; exit 1; fi; }
no_changes_executed() {
  # Nothing that changes anything may have been executed in a dry run.
  if grep -E ' (create|register|update|upload-batch)( |$)|--method (PATCH|POST)' "$FAKE_AZ_LOG" | grep -v '^az deployment sub what-if'; then
    echo "FAIL: a changing az call was executed in a dry run"; exit 1
  fi
  if [ "$(ls -A "$KIT")" != "$KIT_BEFORE" ]; then echo "FAIL: a dry run changed the kit folder"; exit 1; fi
}
run() {  # run <script> [args...]: appends to $OUT, fails the test on a non-zero exit
  local s="$1"; shift
  echo; echo "################ $s.sh $* (dry run)" | tee -a "$OUT"
  bash "$KIT/$s.sh" "$@" >> "$OUT" 2>&1 || { echo "FAIL: $s.sh exited non-zero"; tail -20 "$OUT"; exit 1; }
}

case "$SCENARIO" in
first)
  if [ "${FAKE_APPS_EXIST:-0}" = 1 ]; then
    # Explicit CONFIG_FILE / STATE_FILE overrides still work (and the gateway home is not needed).
    export CONFIG_FILE="$WORK/elsewhere/config.env" STATE_FILE="$WORK/elsewhere/state.env"
    mkdir -p "$WORK/elsewhere"
    write_config "$CONFIG_FILE"; write_state "$STATE_FILE"
  else
    # Operator files come from the gateway home (no override).
    mkdir -p "$FLEET_GATEWAY_HOME"
    write_config "$FLEET_GATEWAY_HOME/config.env"
    write_state "$FLEET_GATEWAY_HOME/.state.env"
  fi
  for s in 00-prereqs 01-infra 02-entra 03-gateway-config 04-verify; do
    extra=()
    [ "$s" = 02-entra ] && extra=(--assign-role fleet.admin --assign-role fleet.viewer --user alice@example.com)
    run "$s" ${extra[@]+"${extra[@]}"}
  done
  expect "MODE: DRY RUN"
  expect "Gateway home     : $FLEET_GATEWAY_HOME"
  expect "storage account  : none"
  expect "hybrid connection: fleet (client authorization OFF"
  expect "--name fleet-gateway-infra-fleet "
  expect "https://myfleet-fleet-"
  expect "/fleet/_gateway/login"
  expect '"value": "fleet.viewer"'
  expect '"value": "fleet.operator"'
  expect '"value": "fleet.admin"'
  expect '"requestedAccessTokenVersion": 2'
  # The scope and role ids reach 02 through the helper's ids file (never by evaluating its output).
  grep -Eq 'scope id: (<new-uuid>|[0-9a-f-]{36})   role ids: fleet\.viewer=(<new-uuid>|[0-9a-f-]{36}) fleet\.operator=(<new-uuid>|[0-9a-f-]{36}) fleet\.admin=(<new-uuid>|[0-9a-f-]{36})$' "$OUT" \
    || { echo "FAIL: 02 did not read the scope and role ids"; grep -n 'scope id' "$OUT"; exit 1; }
  expect "assign fleet.admin to alice@example.com"
  expect '"preset": "entra"'
  expect '"type": "azure-relay"'
  expect '"hybridConnection": "fleet"'
  expect "target: $FLEET_GATEWAY_HOME/supervisors/fleet/gateway.json"
  expect "FLEET_SUPERVISOR_AUTH=trusted-front FLEET_SUPERVISOR_FRONT_JWKS="
  expect "FLEET_SUPERVISOR_FRONT_ISSUER='fleet-gateway' node "
  expect "serve.mjs' --foreground --beads-dir <project>"
  expect "curl -sS -X POST -H 'Content-Type: application/json' -d '{}' http://127.0.0.1:8787/api/shutdown"
  expect "az login --tenant 11111111-1111-1111-1111-111111111111 --use-device-code"
  expect "/_gateway/healthz"
  expect "Dry run only. Re-run with --apply"
  expect_not "storage blob"
  expect_not "static-website"
  expect_not "sprint.user"
  expect_not "ALLOWED_ORIGINS"
  expect_not "_agent"
  expect_not "FLEET_SE_DATA_DIR"
  expect_not "--port "
  [ ! -e "$FLEET_GATEWAY_HOME/supervisors" ] || { echo "FAIL: a dry run wrote into the gateway home"; exit 1; }
  if [ "${FAKE_APPS_EXIST:-0}" != 1 ]; then
    # 03 --apply only writes local files (no az call changes anything): the start scripts a service
    # manager runs must not depend on its minimal PATH.
    mkdir -p "$WORK/project"
    bash "$KIT/03-gateway-config.sh" --beads-dir "$WORK/project" --apply > "$WORK/apply.txt" 2>&1 || { echo "FAIL: 03 --apply failed"; tail -20 "$WORK/apply.txt"; exit 1; }
    SUPDIR="$FLEET_GATEWAY_HOME/supervisors/fleet"
    NODE_ABS="$(command -v node)"
    for f in start-gateway.sh start-supervisor.sh; do
      [ -f "$SUPDIR/$f" ] || { echo "FAIL: 03 --apply did not write $f"; exit 1; }
      grep -qF "exec '$NODE_ABS' " "$SUPDIR/$f" || { echo "FAIL: $f does not run node by its absolute path"; cat "$SUPDIR/$f"; exit 1; }
      grep -qF "export PATH='$(dirname "$NODE_ABS"):$WORK/bin" "$SUPDIR/$f" || { echo "FAIL: $f does not put node and az on PATH"; cat "$SUPDIR/$f"; exit 1; }
      bash -n "$SUPDIR/$f" || { echo "FAIL: $f is not valid bash"; exit 1; }
    done
    grep -qF "export PATH='$(dirname "$NODE_ABS"):$WORK/bin':\"\$PATH\"" "$SUPDIR/start-gateway.sh" || { echo "FAIL: start-gateway.sh PATH line"; exit 1; }
    # The supervisor keeps the whole PATH of the shell that ran 03 (it runs bd, git, dolt, member tools).
    ( eval "$(grep '^export PATH=' "$SUPDIR/start-supervisor.sh")"; case ":$PATH:" in *":$WORK/bin:"*":/usr/bin:"*) ;; *) exit 1 ;; esac ) \
      || { echo "FAIL: start-supervisor.sh does not keep the operator's PATH"; cat "$SUPDIR/start-supervisor.sh"; exit 1; }
    grep -qF -- "--foreground --auth trusted-front" "$SUPDIR/start-supervisor.sh" || { echo "FAIL: start-supervisor.sh is not trusted-front in the foreground"; exit 1; }
    [ ! -e "$SUPDIR/keys" ] || { echo "FAIL: 03 created keys"; exit 1; }
  fi
  ;;
second)
  # An existing deployment: supervisor "fleet" is configured on port 8787, its hybrid connection exists,
  # and its sign-in URI is registered. Add supervisor "build2" to the same namespace and apps.
  export FAKE_APPS_EXIST=1
  export FAKE_HYCOS="fleet"
  export FAKE_SPA_REDIRECTS="[\"$RELAY/fleet/_gateway/login\"]"
  mkdir -p "$FLEET_GATEWAY_HOME/supervisors/fleet"
  write_config "$FLEET_GATEWAY_HOME/config.env"
  write_state "$FLEET_GATEWAY_HOME/.state.env"
  printf 'SUPERVISOR_URL=http://127.0.0.1:8787\n' > "$FLEET_GATEWAY_HOME/supervisors/fleet/supervisor.env"
  run 00-prereqs --hyco build2
  run 01-infra --hyco build2
  run 02-entra --hyco build2 --assign-role fleet.operator --user bob@example.com
  # Without its own port the second supervisor would clash with the first: 03 must refuse.
  if bash "$KIT/03-gateway-config.sh" --hyco build2 > "$WORK/clash.txt" 2>&1; then
    echo "FAIL: 03-gateway-config.sh accepted a port another supervisor uses"; cat "$WORK/clash.txt"; exit 1
  fi
  grep -qF "supervisor 'fleet' already uses port 8787" "$WORK/clash.txt" || { echo "FAIL: no port clash message"; cat "$WORK/clash.txt"; exit 1; }
  grep -qF -- "--hyco build2 --supervisor-url http://127.0.0.1:8788" "$WORK/clash.txt" || { echo "FAIL: no free-port hint"; cat "$WORK/clash.txt"; exit 1; }
  run 03-gateway-config --hyco build2 --supervisor-url http://127.0.0.1:8788
  run 04-verify --hyco build2
  expect "'build2' is new: it is ADDED"
  expect "  - fleet"
  expect "hybrid connection: build2 (client authorization OFF"
  expect "--name fleet-gateway-infra-build2 "
  expect "hybridConnectionName=build2"
  expect "relayNamespaceName=myfleet-fleet-$SUFFIX "
  expect "'myfleet-fleet-gateway-api' exists"
  expect "'myfleet-fleet-gateway-signin' exists"
  expect_not "will CREATE"
  # The sign-in app keeps the first supervisor's redirect URI and gains the second one's.
  expect "    - $RELAY/fleet/_gateway/login"
  expect "    - $RELAY/build2/_gateway/login"
  expect "assign fleet.operator to bob@example.com"
  expect "target: $FLEET_GATEWAY_HOME/supervisors/build2/gateway.json"
  expect '"hybridConnection": "build2"'
  expect '"url": "http://127.0.0.1:8788"'
  expect "FLEET_SE_DATA_DIR="
  expect " --port 8788 --beads-dir <project>"
  expect "$RELAY/build2/_gateway/healthz"
  expect "Next: 03-gateway-config.sh --hyco build2"
  expect_not '"hybridConnection": "fleet"'
  [ ! -e "$FLEET_GATEWAY_HOME/supervisors/build2" ] || { echo "FAIL: a dry run wrote into the gateway home"; exit 1; }
  ;;
legacy)
  # A kit copy with config.env left next to the scripts by an older version, and no gateway home yet.
  LEGACY="$WORK/kit"
  mkdir -p "$LEGACY/infra"
  cp "$KIT"/*.sh "$KIT"/*.mjs "$KIT/config.example.env" "$LEGACY/"
  cp "$KIT/infra/main.json" "$LEGACY/infra/"
  write_config "$LEGACY/config.env"
  if bash "$LEGACY/00-prereqs.sh" > "$OUT" 2>&1; then echo "FAIL: the old config.env was used silently"; cat "$OUT"; exit 1; fi
  expect "files from an older layout of this kit are next to the scripts"
  expect "$LEGACY/config.env"
  expect "mv '$LEGACY/config.env' '$FLEET_GATEWAY_HOME/config.env'"
  expect "refusing to continue"
  # Once the gateway home has its own config.env, the old file is still reported, never used.
  mkdir -p "$FLEET_GATEWAY_HOME"
  write_config "$FLEET_GATEWAY_HOME/config.env"
  bash "$LEGACY/00-prereqs.sh" > "$OUT" 2>&1 || true
  expect "files from an older layout of this kit are next to the scripts"
  expect "Gateway home     : $FLEET_GATEWAY_HOME"
  expect_not "refusing to continue"
  # An explicit --config is honoured without refusal.
  rm -f "$FLEET_GATEWAY_HOME/config.env"
  bash "$LEGACY/00-prereqs.sh" --config "$LEGACY/config.env" > "$OUT" 2>&1 || true
  expect_not "refusing to continue"
  expect "MODE: DRY RUN"
  ;;
*) echo "unknown SCENARIO $SCENARIO"; exit 2 ;;
esac

no_changes_executed
echo "dry-run checks passed"
