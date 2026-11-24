#!/usr/bin/env bash
# lib.sh - shared helpers for the deploy/azure scripts. Sourced by them, not run directly.
#
# Every script that sources this file gets, before anything else happens:
#   * an ISOLATED Azure CLI profile (AZURE_CONFIG_DIR), so `az login` for this kit never
#     touches the machine's default Azure account;
#   * MSYS_NO_PATHCONV=1, so Git Bash does not rewrite arguments such as /subscriptions/...
# The scripts never run `az account set` and pass --subscription explicitly on every
# subscription-scoped command.

export MSYS_NO_PATHCONV=1
export AZURE_CONFIG_DIR="${AZURE_CONFIG_DIR:-$HOME/.azure-fleet-gateway}"
# The Windows az.cmd cannot use a POSIX-style path such as /c/Users/...; convert when we can.
if command -v cygpath >/dev/null 2>&1; then
  case "$AZURE_CONFIG_DIR" in /*) AZURE_CONFIG_DIR="$(cygpath -w "$AZURE_CONFIG_DIR")" ;; esac
  export AZURE_CONFIG_DIR
fi

LIB_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
PKG_DIR="$(cd "$LIB_DIR/../.." && pwd)"
CONFIG_FILE="${CONFIG_FILE:-$LIB_DIR/config.env}"
STATE_FILE="${STATE_FILE:-$LIB_DIR/.state.env}"
RETRY_SLEEP="${RETRY_SLEEP:-10}"   # seconds between retries (tests set it to 0)
APPLY=0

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

load_config() {
  [ -f "$CONFIG_FILE" ] || die "config file not found: $CONFIG_FILE (copy config.example.env to config.env and edit it)"
  # config.env is shell syntax (KEY=value lines): only use a file you wrote yourself.
  # shellcheck disable=SC1090
  . "$CONFIG_FILE"
  local v
  for v in TENANT_ID SUBSCRIPTION_ID LOCATION NAME_PREFIX; do
    [ -n "${!v:-}" ] || die "$v is not set in $CONFIG_FILE"
    case "${!v}" in *'<'*|*'>'*) die "$v still contains a placeholder: ${!v}" ;; esac
  done
  is_guid "$TENANT_ID" || die "TENANT_ID is not a GUID"
  is_guid "$SUBSCRIPTION_ID" || die "SUBSCRIPTION_ID is not a GUID"
  [[ "$NAME_PREFIX" =~ ^[a-z][a-z0-9]{1,10}$ ]] || die "NAME_PREFIX must be 2-11 characters: lowercase letters and digits, starting with a letter"
  if [ -z "${NAME_SUFFIX:-}" ]; then
    NAME_SUFFIX="$(printf '%s' "$SUBSCRIPTION_ID/$NAME_PREFIX" | sha1sum | cut -c1-5)"
  fi
  [[ "$NAME_SUFFIX" =~ ^[a-z0-9]{1,6}$ ]] || die "NAME_SUFFIX must be 1-6 lowercase letters/digits"
  RESOURCE_GROUP="${RESOURCE_GROUP:-rg-$NAME_PREFIX-fleet-gateway}"
  RELAY_NAMESPACE="${RELAY_NAMESPACE:-$NAME_PREFIX-fleet-$NAME_SUFFIX}"
  HYCO_NAME="${HYCO_NAME:-fleet}"
  API_APP_NAME="${API_APP_NAME:-$NAME_PREFIX-fleet-gateway-api}"
  SPA_APP_NAME="${SPA_APP_NAME:-$NAME_PREFIX-fleet-gateway-signin}"
  [[ "$RELAY_NAMESPACE" =~ ^[a-zA-Z][a-zA-Z0-9-]{4,48}[a-zA-Z0-9]$ ]] || die "RELAY_NAMESPACE '$RELAY_NAMESPACE' is invalid (6-50 chars, letters/digits/hyphens, starts with a letter)"
  # The hybrid connection name becomes the gateway's published prefix (the supervisor's X-Forwarded-Prefix).
  [[ "$HYCO_NAME" =~ ^[A-Za-z0-9][A-Za-z0-9._~-]{0,99}$ && "$HYCO_NAME" != "." && "$HYCO_NAME" != ".." ]] || die "HYCO_NAME '$HYCO_NAME' is invalid (letters, digits and . _ ~ - only)"
  [[ "$RESOURCE_GROUP" =~ ^[A-Za-z0-9._()-]{1,90}$ ]] || die "RESOURCE_GROUP '$RESOURCE_GROUP' is invalid"
  [[ "$LOCATION" =~ ^[a-z0-9]+$ ]] || die "LOCATION must be an Azure region name such as westeurope"
  [[ "$API_APP_NAME" =~ ^[A-Za-z0-9._\ -]+$ && "$SPA_APP_NAME" =~ ^[A-Za-z0-9._\ -]+$ ]] || die "app names may only contain letters, digits, space, . _ -"
  RELAY_HOST="$RELAY_NAMESPACE.servicebus.windows.net"
  SUPERVISOR_URL="${SUPERVISOR_URL:-http://127.0.0.1:8787}"
  [[ "$SUPERVISOR_URL" =~ ^http://(127\.0\.0\.1|localhost|\[::1\]):[0-9]{1,5}$ ]] || die "SUPERVISOR_URL must be http://127.0.0.1:<port> (the supervisor only accepts the gateway over loopback)"
  GATEWAY_ISSUER="${GATEWAY_ISSUER:-fleet-gateway}"
  [[ "$GATEWAY_ISSUER" =~ ^[A-Za-z0-9._:/-]{1,200}$ ]] || die "GATEWAY_ISSUER may only contain letters, digits and . _ : / -"
  # The sign-in page URL; must be registered exactly as an SPA redirect URI.
  SIGNIN_URL="https://$RELAY_HOST/$HYCO_NAME/_gateway/login"
}

load_state() {
  [ -f "$STATE_FILE" ] || die "state file not found: $STATE_FILE (run 02-entra.sh --apply first)"
  # shellcheck disable=SC1090
  . "$STATE_FILE"
  local v
  for v in API_APP_ID SPA_APP_ID; do [ -n "${!v:-}" ] || die "$v missing from $STATE_FILE"; done
}

# Caller's object id (signed-in user). Empty when not a user login or not logged in.
caller_object_id() { az_try ad signed-in-user show --query id -o tsv | tr -d '\r'; }

parse_common() {  # used by scripts with no extra flags
  while [ $# -gt 0 ]; do
    case "$1" in
      --apply) APPLY=1 ;;
      --config) CONFIG_FILE="$2"; shift ;;
      -h|--help) usage; exit 0 ;;
      *) die "unknown argument: $1 (try --help)" ;;
    esac
    shift
  done
}
