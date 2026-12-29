#!/usr/bin/env bash
# Architecture check for the learn-mcp-step-21 server (step 17, copied into steps 18 and 19).
#
# Enforces the rules in ARCHITECTURE.md that a text search can check. For each rule it
# searches the source and fails, naming the rule, file and line, when it finds the
# forbidden thing outside the files the rule allows. CI runs it on every push
# (.github/workflows/step-21.yml); run it yourself with: bash scripts/check-architecture.sh
#
# It fails, rather than passes, when a folder it needs is missing or a search itself
# errors, so a moved folder can't make every rule pass by finding nothing.
#
# What it CANNOT catch (a search reads text, not meaning):
#   - code that reaches the same thing another way: a dynamic import("p" + "g"), a
#     re-export through another module, eval, or a string built at run time;
#   - a value smuggled through a type-only import or an `any` cast;
#   - a tool that takes a company ID under another name (say `shop`) or inside a
#     nested object: test/contract.test.ts checks the live tools/list for the usual names;
#   - whether row-level security is actually on: test/tenancy/ and the cross-tenant
#     suite prove that, not this script;
#   - anything in a file it does not search (scripts/, test/, dist/).

set -u
cd "$(dirname "$0")/.." || exit 2

failures=0

need_dir() {
  if [ ! -d "$1" ]; then
    echo "ERROR: folder $1 is missing, so the check can't run." >&2
    exit 2
  fi
}

# check RULE PATTERN "ALLOWED FILES (space separated, may be empty)" PATH...
# Reports every match of the extended regex PATTERN in PATH... outside ALLOWED FILES.
check() {
  local rule="$1" pattern="$2" allowed="$3"
  shift 3
  local out status
  out=$(grep -rnE --include='*.ts' --include='*.tsx' --exclude-dir=dist --exclude-dir=node_modules -- "$pattern" "$@" 2>&1)
  status=$?
  if [ "$status" -gt 1 ]; then
    echo "ERROR: the search for $rule failed: $out" >&2
    exit 2
  fi
  [ "$status" -eq 1 ] && return 0
  while IFS= read -r line; do
    local file="${line%%:*}"
    local ok=0
    for a in $allowed; do [ "$file" = "$a" ] && ok=1; done
    if [ "$ok" -eq 0 ]; then
      echo "FAIL $rule: $line"
      failures=$((failures + 1))
    fi
  done <<< "$out"
}

need_dir src
need_dir widgets
need_dir test

# The files that register tools: every src/*-tools.ts, plus src/server.ts.
tool_files=$(ls src/*-tools.ts 2>/dev/null)
if [ -z "$tool_files" ] || [ ! -f src/server.ts ]; then
  echo "ERROR: no tool files found (src/*-tools.ts and src/server.ts), so rule A3 can't run." >&2
  exit 2
fi
widget_sources=$(ls -d widgets/*/ | grep -v '^widgets/dist/$')

# A1: only src/db.ts imports the database driver, opens a transaction or sets the tenant.
check "A1 (only src/db.ts imports the pg driver)" "from ['\"]pg['\"]|require\(['\"]pg['\"]\)|import\(['\"]pg['\"]\)" "src/db.ts" src widgets
check "A1 (only src/db.ts opens a transaction)" "['\"\`][[:space:]]*BEGIN\b" "src/db.ts" src
check "A1 (only src/db.ts calls set_config)" "set_config" "src/db.ts" src

# A2: only src/router.ts picks the database: it alone calls inCompanyTransaction and
# reads the Hyperdrive bindings. Everyone else calls forTenant().
check "A2 (only src/router.ts calls inCompanyTransaction)" "inCompanyTransaction\(" "src/db.ts src/router.ts" src
check "A2 (only src/router.ts reads env.HYPERDRIVE*)" "env\.HYPERDRIVE" "src/router.ts" src

# A3: tools, resources and widgets never import a VALUE from src/db.ts (a type-only
# `import type { Tx }` is fine) and never the driver (A1 covers pg everywhere).
db_value_imports=$(grep -nE "from ['\"]\./db['\"]" $tool_files src/widgets.ts src/skills.ts 2>/dev/null | grep -vE "import type " || true)
if [ -n "$db_value_imports" ]; then
  while IFS= read -r line; do echo "FAIL A3 (tools import only the Tx type from src/db.ts): $line"; failures=$((failures + 1)); done <<< "$db_value_imports"
fi
check "A3 (tools and widgets never import pg)" "from ['\"]pg['\"]" "" $tool_files $widget_sources

# A4: KV keys, Durable Object names and rate-limit keys are built only by the tenant
# helpers in src/tenant.ts, so every one starts with the company.
check "A4 (only src/tenant.ts writes the org prefix)" "['\"\`]org[:'\"\`]" "src/tenant.ts" src
check "A4 (only src/user-state.ts names Durable Objects)" "idFromName\(" "src/user-state.ts" src
rate_keys=$(grep -rnE "\.limit\(\{" src | grep -v "tenantObjectName(" || true)
if [ -n "$rate_keys" ]; then
  while IFS= read -r line; do echo "FAIL A4 (rate-limit keys come from tenantObjectName): $line"; failures=$((failures + 1)); done <<< "$rate_keys"
fi

# A5: secrets are read from env only where they are used.
check "A5 (secrets read only in src/auth-instance.ts, src/server.ts and src/billing.ts)" "env\.[A-Z_]*SECRET" "src/auth-instance.ts src/server.ts src/billing.ts" src

# A6: no tool input schema has a company or user ID field; only the background-work
# envelope in src/tenant.ts carries them (from the verified token, never from input).
check "A6 (no orgId/userId input fields outside src/tenant.ts)" "\b(org|organization|company|tenant|user)_?[Ii]d[[:space:]]*:[[:space:]]*z\." "src/tenant.ts" src

# A7: widgets and the server stay apart: widget source never imports src/, and src/
# imports only the built widgets/dist/ pages.
check "A7 (widgets never import src/)" "from ['\"](\.\./)+src/" "" $widget_sources
check "A7 (src imports only widgets/dist/)" "from ['\"]\.\./widgets/[^d]" "" src

if [ "$failures" -gt 0 ]; then
  echo "Architecture check FAILED: $failures problem(s). See ARCHITECTURE.md."
  exit 1
fi
echo "Architecture check passed: rules A1 to A7 hold."
