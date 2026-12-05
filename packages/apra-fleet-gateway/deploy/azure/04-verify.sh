#!/usr/bin/env bash
# 04-verify.sh - check the deployment from the outside (read-only; nothing is created or changed).
#
# Usage: deploy/azure/04-verify.sh [--apply] [--config FILE] [--hyco NAME]
#   --hyco     the supervisor to check (default: HYCO_NAME in config.env, else "fleet").
#   (no flag)  DRY RUN: prints the checks and the exact curl commands; contacts nothing.
#   --apply    runs the checks against the real relay (read-only, anonymous HTTP requests).
#
# Checks:
#   1. GET /<hyco>/_gateway/healthz through the relay: 200 = gateway connected; 404 = no listener
#      (gateway not running, cannot get a relay token, or wrong hybrid connection name).
#   2. An anonymous page load of /<hyco>/ is redirected (302) to /<hyco>/_gateway/login?return=...
#   3. The sign-in page is served (200, text/html).
#   4. The sign-in configuration is served (200): the gateway reached the provider's discovery document.
#      With Google sign-in it must also say that the gateway redeems the code itself ("exchange":"server").
# The identity provider is read from this supervisor's gateway.json when it exists ("preset"), else
# IDENTITY_PROVIDER in config.env.

set -euo pipefail
. "$(dirname "${BASH_SOURCE[0]}")/lib.sh"
parse_common "$@"
load_config
banner

BASE="https://$RELAY_HOST/$HYCO_NAME"
IDENTITY="$IDENTITY_PROVIDER"
if [ -f "$SUPERVISOR_DIR/gateway.json" ]; then
  if grep -q '"preset": *"google"' "$SUPERVISOR_DIR/gateway.json"; then IDENTITY=google; else IDENTITY=entra; fi
fi
if [ "$IDENTITY" = google ]; then PROVIDER_HOST=accounts.google.com; else PROVIDER_HOST=login.microsoftonline.com; fi
say "Identity         : $IDENTITY"
TMP="$(mktemp -d)"; trap 'rm -rf "$TMP"' EXIT
# curl may be the native Windows build, which cannot open Git Bash paths such as /tmp/...: give curl
# the native form of the folder and keep the POSIX form for reading the files back here.
TMPC="$TMP"; command -v cygpath >/dev/null 2>&1 && TMPC="$(cygpath -m "$TMP")"
FAILS=0

step "1. Health through the relay"
HEALTH=(curl -sS -m 20 -o "$TMPC/body" -w '%{http_code}' "$BASE/_gateway/healthz")
say "  \$ $(fmt_cmd "${HEALTH[@]}")"
if [ "$APPLY" = 1 ]; then
  CODE="$("${HEALTH[@]}")" || true; CODE="${CODE:-000}"   # curl prints 000 itself when it gets no answer
  case "$CODE" in
    200) say "  [ OK ] 200: the gateway is connected and answering." ;;
    404) say "  [FAIL] 404: the relay has no listener for '$HYCO_NAME'. The gateway is not running, cannot get a relay token (az login in the isolated profile, Azure Relay Listener role), or uses another name."; FAILS=$((FAILS+1)) ;;
    000) say "  [FAIL] no response (DNS/network problem or the relay host is wrong: $RELAY_HOST)"; FAILS=$((FAILS+1)) ;;
    *)   say "  [FAIL] HTTP $CODE (body: $(head -c 200 "$TMP/body"))"; FAILS=$((FAILS+1)) ;;
  esac
else say "    (dry run: not executed)"; fi

step "2. Anonymous page load is sent to the sign-in page"
NAV=(curl -sS -m 20 -o "$TMPC/nav" -D "$TMPC/hdr" -H 'Accept: text/html' "$BASE/")
say "  \$ $(fmt_cmd "${NAV[@]}")"
if [ "$APPLY" = 1 ]; then
  if "${NAV[@]}"; then
    STATUS="$(head -1 "$TMP/hdr" | tr -d '\r')"
    LOC="$(grep -i '^location:' "$TMP/hdr" | head -1 | cut -d: -f2- | tr -d ' \r')"
    case "$LOC" in "/$HYCO_NAME/_gateway/login?return="*) say "  [ OK ] $STATUS; Location: $LOC" ;;
      *) say "  [FAIL] $STATUS; Location '${LOC:-<missing>}' (expected /$HYCO_NAME/_gateway/login?return=...)"; FAILS=$((FAILS+1)) ;; esac
  else say "  [FAIL] request failed"; FAILS=$((FAILS+1)); fi
else say "    (dry run: not executed)"; fi

step "3. The sign-in page is served"
LOGIN=(curl -sS -m 20 -o "$TMPC/login" -w '%{http_code} %{content_type}' "$BASE/_gateway/login")
say "  \$ $(fmt_cmd "${LOGIN[@]}")"
if [ "$APPLY" = 1 ]; then
  OUTL="$("${LOGIN[@]}")" || true; OUTL="${OUTL:-000}"
  case "$OUTL" in "200 text/html"*) say "  [ OK ] $OUTL" ;;
    *) say "  [FAIL] $OUTL"; FAILS=$((FAILS+1)) ;; esac
else say "    (dry run: not executed)"; fi

step "4. The sign-in configuration is served"
CFG=(curl -sS -m 20 -o "$TMPC/cfg" -w '%{http_code}' "$BASE/_gateway/login/config.json")
say "  \$ $(fmt_cmd "${CFG[@]}")"
if [ "$APPLY" = 1 ]; then
  CODE="$("${CFG[@]}")" || true; CODE="${CODE:-000}"
  case "$CODE" in
    200)
      if [ "$IDENTITY" = google ] && ! grep -q '"exchange":"server"' "$TMP/cfg"; then
        say "  [FAIL] 200, but the gateway does not redeem the code itself: is it running the google preset? $(head -c 300 "$TMP/cfg")"; FAILS=$((FAILS+1))
      else say "  [ OK ] 200: $(head -c 300 "$TMP/cfg")"; fi ;;
    503) say "  [FAIL] 503: the gateway cannot fetch the provider's discovery document (network from the gateway machine to $PROVIDER_HOST?)"; FAILS=$((FAILS+1)) ;;
    *)   say "  [FAIL] HTTP $CODE"; FAILS=$((FAILS+1)) ;;
  esac
else say "    (dry run: not executed)"; fi

say ""
if [ "$IDENTITY" = google ]; then
  say "  Next [MANUAL]: open $BASE/ in a browser and sign in with a Google account that has a role in identity.roleAssignments (or the domain role)."
else
  say "  Next [MANUAL]: open $BASE/ in a browser and sign in with a user that holds a fleet.* role."
fi

step "Summary"
if [ "$APPLY" = 0 ]; then say "Dry run only. Re-run with --apply to perform the checks."
elif [ "$FAILS" = 0 ]; then say "All checks passed."
else say "$FAILS check(s) failed."; exit 1; fi
