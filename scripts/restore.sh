#!/usr/bin/env bash
# Restore a backup into a database.
#
#   TARGET_DATABASE_URL=postgres://... ./scripts/restore.sh backups/merchant-bloom-20260101T030000Z.dump
#   TARGET_DATABASE_URL=postgres://... ./scripts/restore.sh backups/merchant-bloom-20260101T030000Z.sql
#
# TARGET_DATABASE_URL is required and must be given explicitly: the script will not guess, so it
# cannot restore over the live database by accident. The target's public schema is dropped first.
#
# .dump files go through pg_restore. .sql archives are a data-only dump made when the client was
# older than the server: the schema is rebuilt by running the migrations, then the tables are loaded.
set -euo pipefail

: "${TARGET_DATABASE_URL:?TARGET_DATABASE_URL must be set to the database you are restoring into}"

DUMP="${1:-}"
if [ -z "$DUMP" ] || [ ! -f "$DUMP" ]; then
  echo "Usage: TARGET_DATABASE_URL=postgres://... $0 <backup.dump|backup.sql>" >&2
  exit 1
fi

PG_BIN="${PG_BIN:-}"
restore_bin="${PG_BIN:+$PG_BIN/}pg_restore"
psql_bin="${PG_BIN:+$PG_BIN/}psql"

server_major="$("$psql_bin" --dbname="$TARGET_DATABASE_URL" -Atc 'show server_version_num' | cut -c1-2)"
server_major="$((10#$server_major))"
client_major="$("$restore_bin" --version | sed -E 's/[^0-9]*([0-9]+).*/\1/')"
echo "Restoring $DUMP (pg_restore $client_major, target server $server_major)"
if [ "${DUMP##*.}" = "dump" ]; then
  "$restore_bin" --list "$DUMP" >/dev/null
  echo "Clearing the target schema"
  "$psql_bin" --dbname="$TARGET_DATABASE_URL" -v ON_ERROR_STOP=1 \
    -c 'drop schema public cascade' -c 'create schema public' >/dev/null
  "$restore_bin" --dbname="$TARGET_DATABASE_URL" --no-owner --no-privileges --exit-on-error "$DUMP" >/dev/null
else
  echo "Data-only archive: rebuilding the schema from migrations, then loading the tables."
  echo "This path sets session_replication_role = replica, which needs an elevated role on the target."
  work="$(mktemp -d)"
  trap 'rm -rf "$work"' EXIT
  tar -xzf "$DUMP" -C "$work"
  manifest="$(ls "$work"/*.tables | head -1)"

  echo "Rebuilding the schema from migrations"
  "$psql_bin" --dbname="$TARGET_DATABASE_URL" -v ON_ERROR_STOP=1 \
    -c 'drop schema public cascade' -c 'create schema public' >/dev/null
  DATABASE_URL="$TARGET_DATABASE_URL" node "$(dirname "$0")/migrate.js" >/dev/null

  echo "Loading data"
  mapfile -t tables < "$manifest"
  pending=("${tables[@]}")
  # Parents before children: retry passes until no table is left, which also copes with any order.
  while [ "${#pending[@]}" -gt 0 ]; do
    next=()
    progressed=0
    for table in "${pending[@]}"; do
      csv="$work/$(basename "$DUMP").$table.csv"
      # Empty the table first: migrations may have written rows (schema_migrations), and the dump
      # is the state we are restoring, so the target must end up with exactly the dump's rows.
      if "$psql_bin" --dbname="$TARGET_DATABASE_URL" -v ON_ERROR_STOP=1 \
          -c "set session_replication_role = replica" \
          -c "delete from \"$table\"" \
          -c "\\copy \"$table\" from '$csv' with (format csv, header true)" >/dev/null 2>&1; then
        progressed=1
      else
        next+=("$table")
      fi
    done
    if [ "$progressed" -eq 0 ]; then
      echo "Could not load: ${next[*]}" >&2
      exit 1
    fi
    pending=("${next[@]}")
  done
fi

count="$("$psql_bin" --dbname="$TARGET_DATABASE_URL" -Atc 'select count(*) from schema_migrations')"
echo "Restore complete: $count migration(s) recorded in the target"
