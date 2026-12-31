#!/usr/bin/env bash
# lib.sh - shared helpers for the deploy/azure scripts. Sourced by them, not run directly.
#
# Every script that sources this file gets, before anything else happens:
#   * an ISOLATED Azure CLI profile (AZURE_CONFIG_DIR), so `az login` for this kit never
#     touches the machine's default Azure account;
#   * MSYS_NO_PATHCONV=1, so Git Bash does not rewrite arguments such as /subscriptions/...
# The scripts never run `az account set` and pass --subscription explicitly on every
# subscription-scoped command.
#
# Operator files live in the gateway home (FLEET_GATEWAY_HOME, default ~/.apra-fleet/gateway-home),
# never next to the scripts, so reinstalling or updating apra-fleet cannot delete them:
#   <home>/config.env                        your settings (tenant, subscription, region, prefix)
#   <home>/.state.env                        ids written by 02-entra.sh (shared by every supervisor)
#   <home>/supervisors/<hyco>/supervisor.env this supervisor's loopback address (03-gateway-config.sh)
#   <home>/supervisors/<hyco>/gateway.json   this supervisor's gateway config (03-gateway-config.sh)
#   <home>/supervisors/<hyco>/keys/          this gateway's signing key (created by the gateway)
#   <home>/supervisors/<hyco>/client-secret  Google sign-in only: the OAuth client secret (written by
#                                            the operator, never by a script; never read by the kit)
#   <home>/google-roles.txt                  Google sign-in only: "<role> <email> ..." lines (optional)
# One hybrid connection <hyco> = one supervisor = one gateway. --hyco <name> picks it (default: the
# HYCO_NAME in config.env, else "fleet").

export MSYS_NO_PATHCONV=1
# WSL started on a Windows apra-fleet install (a bare `bash` from PowerShell or cmd often starts WSL):
# another home folder, another az, other paths. Refuse; a full apra-fleet install inside WSL is fine.
case "$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)" in
  /mnt/[a-z]/*)
    if grep -qi microsoft /proc/version 2>/dev/null; then
      printf 'ERROR: %s\n' "this is WSL running the kit of a Windows install. Run the scripts with Git Bash instead, e.g. from PowerShell: & \"C:\\Program Files\\Git\\bin\\bash.exe\" -lc '...' (see docs/setup-azure.md)" >&2
      exit 1
    fi ;;
esac
export AZURE_CONFIG_DIR="${AZURE_CONFIG_DIR:-$HOME/.azure-fleet-gateway}"
# The Windows az.cmd cannot use a POSIX-style path such as /c/Users/...; convert when we can.
if command -v cygpath >/dev/null 2>&1; then
  case "$AZURE_CONFIG_DIR" in /*) AZURE_CONFIG_DIR="$(cygpath -w "$AZURE_CONFIG_DIR")" ;; esac
  export AZURE_CONFIG_DIR
fi

LIB_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
PKG_DIR="$(cd "$LIB_DIR/../.." && pwd)"
FLEET_GATEWAY_HOME="${FLEET_GATEWAY_HOME:-$HOME/.apra-fleet/gateway-home}"
# Set when the caller chose a file explicitly (environment or --config): then the legacy check below
# does not refuse, because nothing is being picked silently.
CONFIG_EXPLICIT=0; [ -n "${CONFIG_FILE:-}" ] && CONFIG_EXPLICIT=1
STATE_EXPLICIT=0; [ -n "${STATE_FILE:-}" ] && STATE_EXPLICIT=1
CONFIG_FILE="${CONFIG_FILE:-$FLEET_GATEWAY_HOME/config.env}"
STATE_FILE="${STATE_FILE:-$FLEET_GATEWAY_HOME/.state.env}"
RETRY_SLEEP="${RETRY_SLEEP:-10}"   # seconds between retries (tests set it to 0)
APPLY=0
HYCO_ARG=""            # --hyco
SUPERVISOR_URL_ARG=""  # --supervisor-url (03-gateway-config.sh)

say()  { printf '%s\n' "$*"; }
step() { printf '\n== %s\n' "$*"; }
warn() { printf 'WARNING: %s\n' "$*" >&2; }
die()  { printf 'ERROR: %s\n' "$*" >&2; exit 1; }

usage() {  # prints the leading comment block of the calling script
  sed -n '2,/^[^#]/p' "$0" | sed '$d' | sed 's/^# \{0,1\}//'
}

# Print one command line, quoting only arguments that need it.
fmt_cmd() {
  local a out="" q="'"
  for a in "$@"; do
    if [[ "$a" =~ ^[A-Za-z0-9_./:=@,+%-]+$ ]]; then out+="$a "; else out+="'${a//$q/$q\\$q$q}' "; fi
  done
  printf '%s' "${out% }"
}

banner() {
  if [ "$APPLY" = 1 ]; then say "MODE: APPLY (changes will be made)"; else say "MODE: DRY RUN (nothing is changed; add --apply to execute)"; fi
  say "Azure CLI profile: $AZURE_CONFIG_DIR"
  say "Gateway home     : $FLEET_GATEWAY_HOME"
  say "Supervisor       : $HYCO_NAME (hybrid connection name; its files: $SUPERVISOR_DIR)"
}

# Show a command that changes something; execute it only with --apply.
run_cmd() {
  say "  \$ $(fmt_cmd "$@")"
  if [ "$APPLY" = 1 ]; then "$@"; else say "    (dry run: not executed)"; fi
}

# Retry a command: retry <attempts> <cmd...>
retry() {
  local n="$1" i=1; shift
  until "$@"; do
    [ "$i" -ge "$n" ] && return 1
    i=$((i + 1)); sleep "$RETRY_SLEEP"
  done
}

winpath() { if command -v cygpath >/dev/null 2>&1; then cygpath -w "$1"; else printf '%s' "$1"; fi; }

is_guid() { [[ "${1:-}" =~ ^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$ ]]; }

# Read-only az call: prints stdout, never fails the script (empty output on error).
az_try() { az "$@" --only-show-errors 2>/dev/null || true; }

# Files an older version of this kit kept next to the scripts. They are never used from there: this
# says so loudly, prints how to move them into the gateway home, and refuses to continue when the
# old config.env / .state.env exist but the gateway home has none (the operator must choose).
check_legacy_files() {
  local f found=() moves=() sup=()
  for f in config.env .state.env; do
    if [ -e "$LIB_DIR/$f" ]; then found+=("$LIB_DIR/$f"); moves+=("mv '$LIB_DIR/$f' '$FLEET_GATEWAY_HOME/$f'"); fi
  done
  for f in gateway.json keys; do
    if [ -e "$LIB_DIR/$f" ]; then found+=("$LIB_DIR/$f"); sup+=("'$LIB_DIR/$f'"); fi
  done
  [ "${#found[@]}" -eq 0 ] && return 0
  {
    printf '\nWARNING: files from an older layout of this kit are next to the scripts:\n'
    printf '           %s\n' "${found[@]}"
    printf '         They are NOT used. Operator files now live in the gateway home,\n'
    printf '         %s, so that reinstalling apra-fleet cannot delete them.\n' "$FLEET_GATEWAY_HOME"
    printf '         Stop the gateway that uses them, then move them (as the same user):\n'
    printf "           mkdir -p '%s'\n" "$FLEET_GATEWAY_HOME"
    if [ "${#moves[@]}" -gt 0 ]; then printf '           %s\n' "${moves[@]}"; fi
    if [ "${#sup[@]}" -gt 0 ]; then
      printf "           mkdir -p '%s/supervisors/%s'\n" "$FLEET_GATEWAY_HOME" "$HYCO_NAME"
      printf "           mv %s '%s/supervisors/%s/'\n" "${sup[*]}" "$FLEET_GATEWAY_HOME" "$HYCO_NAME"
      printf '         (gateway.json and keys/ move together. Then start the gateway with the new gateway.json\n'
      printf '          path and point the supervisor at the new keys/jwks.json: FLEET_SUPERVISOR_FRONT_JWKS.)\n'
    fi
    printf '         Or name the files explicitly: --config FILE, and STATE_FILE=FILE in the environment.\n\n'
  } >&2
  if [ "$CONFIG_EXPLICIT" = 0 ] && [ -e "$LIB_DIR/config.env" ] && [ ! -e "$CONFIG_FILE" ]; then
    die "refusing to continue: $LIB_DIR/config.env exists but $CONFIG_FILE does not. Move it (see above) or pass --config."
  fi
  if [ "$STATE_EXPLICIT" = 0 ] && [ -e "$LIB_DIR/.state.env" ] && [ ! -e "$STATE_FILE" ]; then
    die "refusing to continue: $LIB_DIR/.state.env exists but $STATE_FILE does not. Move it (see above) or set STATE_FILE."
  fi
}

load_config() {
  HYCO_NAME="${HYCO_ARG:-fleet}"   # provisional, for the legacy hint only
  check_legacy_files
  if [ ! -f "$CONFIG_FILE" ]; then
    die "config file not found: $CONFIG_FILE
  Create it from the example, then set TENANT_ID, SUBSCRIPTION_ID, LOCATION and NAME_PREFIX in it:
    mkdir -p '$FLEET_GATEWAY_HOME' && cp '$LIB_DIR/config.example.env' '$CONFIG_FILE'"
  fi
  # Only config.env decides these (an inherited environment variable must not).
  unset HYCO_NAME SUPERVISOR_URL IDENTITY_PROVIDER GOOGLE_CLIENT_ID GOOGLE_HOSTED_DOMAIN GOOGLE_DOMAIN_ROLE
  # config.env is shell syntax (KEY=value lines): only use a file you wrote yourself.
  # shellcheck disable=SC1090
  # Carriage returns are dropped: a Windows editor may save the file with CRLF line ends.
  eval "$(tr -d '\r' < "$CONFIG_FILE")"
  local v
  for v in TENANT_ID SUBSCRIPTION_ID LOCATION NAME_PREFIX; do
    [ -n "${!v:-}" ] || die "$v is not set in $CONFIG_FILE"
    case "${!v}" in *'<'*|*'>'*) die "$v still contains a placeholder: ${!v}" ;; esac
  done
  is_guid "$TENANT_ID" || die "TENANT_ID is not a GUID"
  is_guid "$SUBSCRIPTION_ID" || die "SUBSCRIPTION_ID is not a GUID"
  [[ "$NAME_PREFIX" =~ ^[a-z][a-z0-9]{1,10}$ ]] || die "NAME_PREFIX must be 2-11 characters: lowercase letters and digits, starting with a letter"
  if [ -z "${NAME_SUFFIX:-}" ]; then
    # sha1 via node (present everywhere this kit runs; sha1sum is missing on macOS).
    NAME_SUFFIX="$(node -e 'process.stdout.write(require("crypto").createHash("sha1").update(process.argv[1]).digest("hex").slice(0,5))' "$SUBSCRIPTION_ID/$NAME_PREFIX")"
  fi
  [[ "$NAME_SUFFIX" =~ ^[a-z0-9]{1,6}$ ]] || die "NAME_SUFFIX must be 1-6 lowercase letters/digits"
  RESOURCE_GROUP="${RESOURCE_GROUP:-rg-$NAME_PREFIX-fleet-gateway}"
  RELAY_NAMESPACE="${RELAY_NAMESPACE:-$NAME_PREFIX-fleet-$NAME_SUFFIX}"
  # The first supervisor's hybrid connection is HYCO_NAME from config.env (default "fleet");
  # --hyco <name> selects another supervisor of the same deployment.
  DEFAULT_HYCO="${HYCO_NAME:-fleet}"
  HYCO_NAME="${HYCO_ARG:-$DEFAULT_HYCO}"
  API_APP_NAME="${API_APP_NAME:-$NAME_PREFIX-fleet-gateway-api}"
  SPA_APP_NAME="${SPA_APP_NAME:-$NAME_PREFIX-fleet-gateway-signin}"
  [[ "$RELAY_NAMESPACE" =~ ^[a-zA-Z][a-zA-Z0-9-]{4,48}[a-zA-Z0-9]$ ]] || die "RELAY_NAMESPACE '$RELAY_NAMESPACE' is invalid (6-50 chars, letters/digits/hyphens, starts with a letter)"
  # The hybrid connection name becomes the gateway's published prefix (the supervisor's
  # X-Forwarded-Prefix) and a folder name in the gateway home.
  [[ "$HYCO_NAME" =~ ^[A-Za-z0-9][A-Za-z0-9._~-]{0,99}$ && "$HYCO_NAME" != "." && "$HYCO_NAME" != ".." ]] || die "hybrid connection name '$HYCO_NAME' is invalid (letters, digits and . _ ~ -, starting with a letter or digit)"
  [[ "$RESOURCE_GROUP" =~ ^[A-Za-z0-9._()-]{1,90}$ ]] || die "RESOURCE_GROUP '$RESOURCE_GROUP' is invalid"
  [[ "$LOCATION" =~ ^[a-z0-9]+$ ]] || die "LOCATION must be an Azure region name such as westeurope"
  [[ "$API_APP_NAME" =~ ^[A-Za-z0-9._\ -]+$ && "$SPA_APP_NAME" =~ ^[A-Za-z0-9._\ -]+$ ]] || die "app names may only contain letters, digits, space, . _ -"
  RELAY_HOST="$RELAY_NAMESPACE.servicebus.windows.net"
  SUPERVISOR_DIR="$FLEET_GATEWAY_HOME/supervisors/$HYCO_NAME"
  SUPERVISOR_ENV="$SUPERVISOR_DIR/supervisor.env"
  # This supervisor's loopback address: --supervisor-url, else what 03 recorded for this supervisor,
  # else (first supervisor only) SUPERVISOR_URL from config.env, else http://127.0.0.1:8787.
  local cfg_url="${SUPERVISOR_URL:-}" recorded=""
  [ "$HYCO_NAME" = "$DEFAULT_HYCO" ] || cfg_url=""
  if [ -f "$SUPERVISOR_ENV" ]; then
    recorded="$(sed -n 's/^SUPERVISOR_URL=//p' "$SUPERVISOR_ENV" | tail -1 | tr -d "\"'\r")"
  fi
  SUPERVISOR_URL="${SUPERVISOR_URL_ARG:-${recorded:-${cfg_url:-http://127.0.0.1:8787}}}"
  [[ "$SUPERVISOR_URL" =~ ^http://(127\.0\.0\.1|localhost|\[::1\]):[0-9]{1,5}$ ]] || die "the supervisor URL must be http://127.0.0.1:<port> (the supervisor accepts the gateway over loopback only): $SUPERVISOR_URL"
  # Who signs users in: entra (default; 02-entra.sh registers the apps) or google (see setup-azure.md,
  # "Use Google sign-in instead of Microsoft Entra ID"). The relay itself always uses Azure (az login).
  IDENTITY_PROVIDER="${IDENTITY_PROVIDER:-entra}"
  case "$IDENTITY_PROVIDER" in entra|google) ;; *) die "IDENTITY_PROVIDER in $CONFIG_FILE must be entra or google (got '$IDENTITY_PROVIDER')" ;; esac
  GATEWAY_ISSUER="${GATEWAY_ISSUER:-fleet-gateway}"
  [[ "$GATEWAY_ISSUER" =~ ^[A-Za-z0-9._:/-]{1,200}$ ]] || die "GATEWAY_ISSUER may only contain letters, digits and . _ : / -"
  # The sign-in page URL; must be registered exactly as an SPA redirect URI.
  SIGNIN_URL="https://$RELAY_HOST/$HYCO_NAME/_gateway/login"
}

load_state() {
  [ -f "$STATE_FILE" ] || die "state file not found: $STATE_FILE (run 02-entra.sh --apply first)"
  # shellcheck disable=SC1090
  eval "$(tr -d '\r' < "$STATE_FILE")"
  local v
  for v in API_APP_ID SPA_APP_ID; do [ -n "${!v:-}" ] || die "$v missing from $STATE_FILE"; done
}

# Caller's object id (signed-in user). Empty when not a user login or not logged in.
caller_object_id() { az_try ad signed-in-user show --query id -o tsv | tr -d '\r'; }

# Options every script accepts. Returns 0 (and sets SHIFT_N) when $1 was one of them.
parse_shared_opt() {
  SHIFT_N=1
  case "$1" in
    --apply) APPLY=1 ;;
    --config) [ $# -ge 2 ] || die "--config needs a file"; CONFIG_FILE="$2"; CONFIG_EXPLICIT=1; SHIFT_N=2 ;;
    --hyco) [ $# -ge 2 ] || die "--hyco needs a name"; HYCO_ARG="$2"; SHIFT_N=2 ;;
    -h|--help) usage; exit 0 ;;
    *) return 1 ;;
  esac
}

parse_common() {  # used by scripts with no extra flags
  while [ $# -gt 0 ]; do
    parse_shared_opt "$@" || die "unknown argument: $1 (try --help)"
    shift "$SHIFT_N"
  done
}
