#!/usr/bin/env bash
# Smoke test for a deployed environment (step 18), run by CI right after each deploy and
# by hand after a rollback:  bash scripts/smoke.sh https://learn-mcp-step-18-staging.<you>.workers.dev
#
# It needs no token, so it can't call a tool. It checks what a client meets first:
#   1. the signing keys answer (this also CREATES the first key on a brand-new D1: without
#      it, the very first /mcp call on a new environment answered 500 instead of 401);
#   2. /mcp without a token answers 401, with a WWW-Authenticate challenge that points at
#      THIS environment's protected-resource metadata (so staging never sends a client to
#      production's sign-in, or the other way round);
#   3. that metadata names this environment's /mcp as the resource tokens are issued for.
# A full check with a signed-in test user is `npm run verify:oracle` (VERIFICATION.md).
set -euo pipefail

BASE="${1:?Usage: bash scripts/smoke.sh <https://worker-origin>}"
BASE="${BASE%/}"
fail() { echo "SMOKE FAIL: $*" >&2; exit 1; }

# Neon or a cold Worker can be slow just after a deploy, so each request gets a few tries.
get() { curl -sS --retry 3 --retry-delay 2 --retry-all-errors --max-time 20 "$@"; }

jwks=$(get "$BASE/api/auth/jwks") || fail "could not reach $BASE/api/auth/jwks"
grep -q '"keys":\[{' <<<"$jwks" || fail "/api/auth/jwks returned no signing key"
echo "ok   signing keys present"

headers=$(get -o /dev/null -D - -X POST "$BASE/mcp" -H "content-type: application/json" \
  -d '{"jsonrpc":"2.0","id":1,"method":"tools/list"}')
status=$(head -n1 <<<"$headers" | awk '{print $2}')
[ "$status" = "401" ] || fail "/mcp without a token answered $status, expected 401"
grep -qi "www-authenticate: bearer resource_metadata=\"$BASE/.well-known/oauth-protected-resource/mcp\"" <<<"$headers" \
  || fail "/mcp challenge does not point at $BASE's metadata"
echo "ok   /mcp answers 401 with this environment's challenge"

meta=$(get "$BASE/.well-known/oauth-protected-resource/mcp") || fail "metadata unreachable"
grep -q "\"resource\":\"$BASE/mcp\"" <<<"$meta" || fail "metadata names another resource"
echo "ok   metadata names $BASE/mcp"
echo "SMOKE PASSED: $BASE"
