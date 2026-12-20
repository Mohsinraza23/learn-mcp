#!/usr/bin/env bash
# Checks the rules of ARCHITECTURE.md by searching the source. Prints the rule,
# file and line of everything that breaks one, and then exits with 1.
#
#   bash scripts/check-architecture.sh
#
# WHAT IT CANNOT CATCH. It reads text line by line and doesn't understand the
# code, so it is a fence against mistakes, not against someone who means to get
# past it. In particular, it misses:
#   - a statement spread over lines in an unusual way, or a name put together
#     from pieces ("set_" + "config", env["BETTER_" + "AUTH_SECRET"]);
#   - something forbidden that comes in through another npm package, or through
#     a helper in an allowed file that does too much;
#   - a KV key built wrongly and kept in a variable first, or a KV namespace in
#     a variable not called cache, kv or SETTINGS;
#   - a company or user ID in a tool's input under a name not listed below, or
#     with a schema that isn't written as "name: z.…";
#   - a secret that .dev.vars.example doesn't list, and the whole env object
#     being passed on to something that reads a secret from it;
#   - whether the allowed files do their own job correctly.
# It also skips comment lines and the generated files (*.generated.ts), and
# doesn't look at scripts/ and test/, which never run in the Worker. The tests
# named in ARCHITECTURE.md check what the server really does.
#
# It fails, and never passes, when it can't do its job: a folder or file is
# missing, a search goes wrong, or an allowed file no longer holds the thing a
# rule is about, which means the rule is out of date.
set -uo pipefail

cd "$(dirname "${BASH_SOURCE[0]}")/.." || exit 2

broken=0

cannot_check() {
  echo "CANNOT CHECK: $1" >&2
  exit 2
}

# search <extended regular expression> <file or folder>...
# Prints file:line:text for each match that isn't on a comment line. grep exits
# with 1 for "nothing found" and more than 1 for "went wrong", and only the
# first is a good answer.
search() {
  local pattern=$1 found status
  shift
  found=$(grep -rnHE --include='*.ts' --include='*.tsx' --include='*.js' --include='*.mjs' --exclude='*.generated.ts' -e "$pattern" -- "$@")
  status=$?
  if [ "$status" -gt 1 ]; then return "$status"; fi
  # A comment line starts with //, /* or *. sed, unlike grep, exits with 0 when
  # nothing is left.
  printf '%s' "$found" | sed -E '/^[^:]+:[0-9]+:[[:space:]]*(\/\/|\/\*|\*)/d'
}

# forbid <rule> <pattern> <allowed lines, as a pattern on file:line:text> <folder>...
forbid() {
  local rule=$1 pattern=$2 allowed=$3 matches line
  shift 3
  matches=$(search "$pattern" "$@") || cannot_check "the search for rule $rule failed."
  while IFS= read -r line; do
    [ -z "$line" ] && continue
    [[ $line =~ $allowed ]] && continue
    echo "BROKEN rule $rule"
    echo "  $line"
    broken=$((broken + 1))
  done <<<"$matches"
}

# require <rule> <pattern> <file>: the allowed file must still hold it. This
# also proves that the pattern finds the real thing.
require() {
  local matches
  matches=$(search "$2" "$3") || cannot_check "the search for rule $1 failed."
  [ -n "$matches" ] || cannot_check "rule $1 is out of date: $3 no longer has what the rule is about."
}

for folder in src src/auth src/billing src/drafts src/events src/imports src/policies src/reports src/sales src/skills src/tasks src/widgets widgets; do
  [ -d "$folder" ] || cannot_check "the folder $folder is missing. If it was moved on purpose, change this script in a commit of its own."
done
for file in src/db.ts src/env.ts src/index.ts src/tenant.ts src/tools.ts .dev.vars.example; do
  [ -f "$file" ] || cannot_check "the file $file is missing."
done

NOWHERE='^$' # no line looks like this, so nothing is allowed

# ---- Rule 1 ----
RULE="1 (only src/db.ts opens a transaction or sets the company)"
PATTERN="[\"'\`][[:space:]]*(BEGIN|START TRANSACTION)([^A-Za-z_]|$)|set_config|(SET|set)[[:space:]]+(LOCAL|local|SESSION|session)[[:space:]]|setTenant[[:space:]]*\("
require "$RULE" "$PATTERN" src/db.ts
forbid "$RULE" "$PATTERN" '^src/db\.ts:' src widgets

# ---- Rule 2 ----
# newClient() in src/db.ts hands out a bare connection, for the scripts and the
# tests, so it counts as the driver.
RULE="2 (only src/db.ts uses the database driver)"
PATTERN="(from|import|require)[[:space:]]*\(?[[:space:]]*[\"'](pg|pg-[a-z-]+|postgres|@neondatabase/[a-z-]+)(/[^\"']*)?[\"']|(^|[^A-Za-z_])newClient([^A-Za-z_]|$)"
require "$RULE" "$PATTERN" src/db.ts
forbid "$RULE" "$PATTERN" '^src/db\.ts:' src widgets

# ---- Rule 3 ----
RULE="3 (KV keys and Durable Object names come from tenantKey and tenantObjectName)"
# As "org:…" or as the ["org", …] that tenantKey joins.
PATTERN="[\"'\`]org:|\[[[:space:]]*[\"'\`]org[\"'\`]"
require "$RULE" "$PATTERN" src/tenant.ts
forbid "$RULE" "$PATTERN" '^src/tenant\.ts:' src widgets
# A Durable Object reached by any other name.
forbid "$RULE" "(getByName|idFromName|idFromString|newUniqueId)[[:space:]]*\(" '(getByName|idFromName)\(tenantObjectName\([A-Za-z]+(, "company")?\)\)' src
# A KV key written out where it is used.
forbid "$RULE" "(cache|kv|KV|SETTINGS)\.(get|put|delete|getWithMetadata)[[:space:]]*\([[:space:]]*[\"'\`]" "$NOWHERE" src

# ---- Rule 4 ----
# list_company_members returns user IDs, so its output has one; the other two
# files hold queue and Workflow messages, which no one outside can send.
RULE="4 (no tool input has a company or user ID)"
PATTERN="(^|[^A-Za-z_])[\"']?(orgId|org_id|userId|user_id|companyId|company_id|tenantId|tenant_id|organizationId|organization_id)[\"']?[[:space:]]*:[[:space:]]*z([^A-Za-z_]|$)"
require "$RULE" "$PATTERN" src/tenant.ts
forbid "$RULE" "$PATTERN" '^src/(tenant|reports/report)\.ts:|^src/tools\.ts:[0-9]+:[[:space:]]*userId: z\.string\(\)\.describe\("The member.s user ID\."\),' src

# ---- Rule 5 ----
RULE="5 (only src/env.ts reads secrets)"
names=$(sed -nE 's/^([A-Z][A-Z0-9_]*)=replace-with.*/\1/p' .dev.vars.example | paste -sd '|' -)
[ -n "$names" ] || cannot_check "rule $RULE: .dev.vars.example lists no secret."
# As env.NAME, env["NAME"] or { NAME } = env. process.env holds them all too.
PATTERN="[].[{,][[:space:]]*[\"']?($names)([^A-Za-z_]|$)|process\.env"
require "$RULE" "$PATTERN" src/env.ts
forbid "$RULE" "$PATTERN" '^src/env\.ts:' src widgets

if [ "$broken" -gt 0 ]; then
  echo
  echo "Architecture check FAILED: $broken line(s) break a rule in ARCHITECTURE.md."
  echo "Change the code. If the rule is wrong, change the rule first, in a commit of its own."
  exit 1
fi
echo "Architecture check passed: 5 rules, 0 broken."
