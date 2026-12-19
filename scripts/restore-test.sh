#!/usr/bin/env bash
# Loads a decrypted backup (pg_dump custom format) into an EMPTY scratch database and checks that every table in the
# backup's public schema came back with its data. Used by .github/workflows/database-restore-test.yml.
# Usage: scripts/restore-test.sh <backup.dump> <scratch database URL> [summary file]
# PG_BIN picks the PostgreSQL client tools (default /usr/lib/postgresql/18/bin). Never point it at the live database.
set -uo pipefail
dump="$1"; scratch="$2"; summary="${3:-/dev/stdout}"
bin="${PG_BIN:-/usr/lib/postgresql/18/bin}"
errors_file=$(mktemp)

before=$("$bin/psql" "$scratch" -tAc "SELECT count(*) FROM information_schema.tables WHERE table_schema = 'public'") || before=""
if [ "$before" != "0" ]; then
  echo "The scratch database is not empty (or cannot be reached); refusing to restore into it." >> "$summary"
  exit 1
fi

expected=$("$bin/pg_restore" --list "$dump" | grep -c "; [0-9]* [0-9]* TABLE public " || true)
# Only the app's own tables (the public schema): a hosted database also carries the provider's own schemas, roles
# and extensions, which a plain empty database does not have and the app does not need.
"$bin/pg_restore" --no-owner --no-privileges --schema=public --dbname="$scratch" "$dump" 2> "$errors_file"
errors=$(grep -c "^pg_restore: error" "$errors_file" || true)
data_errors=$(grep -c "^pg_restore: error: COPY failed for table" "$errors_file" || true)
restored=$("$bin/psql" "$scratch" -tAc "SELECT count(*) FROM information_schema.tables WHERE table_schema = 'public' AND table_type = 'BASE TABLE'")
restored=${restored:-0}
rows=0
for t in $("$bin/psql" "$scratch" -tAc "SELECT quote_ident(table_name) FROM information_schema.tables WHERE table_schema = 'public' AND table_type = 'BASE TABLE'"); do
  rows=$((rows + $("$bin/psql" "$scratch" -tAc "SELECT count(*) FROM public.$t")))
done

{
  echo "- Tables in the backup: $expected"
  echo "- Tables restored: $restored"
  echo "- Rows restored: $rows"
  echo "- Tables whose data failed to load: $data_errors"
  echo "- Other restore messages: $((errors - data_errors))"
} >> "$summary"
if [ "$errors" -gt 0 ]; then
  { echo ""; echo "First restore messages:"; echo '```'; grep -A2 "^pg_restore: error" "$errors_file" | head -n 30; echo '```'; } >> "$summary"
fi
rm -f "$errors_file"

echo "" >> "$summary"
if [ "$expected" -lt 5 ] || [ "$restored" -ne "$expected" ] || [ "$data_errors" -gt 0 ]; then
  echo "**Restore test failed.** Not every table in the backup loaded with its data. See the numbers above." >> "$summary"
  exit 1
fi
echo "**Restore test passed.** All $restored tables and $rows rows loaded into a fresh, empty database." >> "$summary"
