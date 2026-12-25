#!/bin/bash
# Creates a new, uniquely named local test database and records its name. Removes nothing.
set -e
cd "$(dirname "$0")/.."
NAME="hd_$(date +%s%N)"
PSQL="psql -h /tmp -p 5499 -U postgres -v ON_ERROR_STOP=1 -q"
export PGOPTIONS='-c client_min_messages=warning'
$PSQL -c "create database $NAME"
for f in tests/stub.sql supabase/migrations/001_schema.sql supabase/migrations/002_compute.sql supabase/migrations/003_api.sql supabase/migrations/005_owner_signup.sql supabase/migrations/006_asleep_heart_rate.sql; do
  $PSQL -d "$NAME" -f "$f"
done
echo "$NAME" > tests/.dbname
echo "ready: $NAME"
