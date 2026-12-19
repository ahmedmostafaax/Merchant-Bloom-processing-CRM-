#!/usr/bin/env bash
# Back up the database to a timestamped file and prune old ones.
#
#   DATABASE_URL=postgres://... ./scripts/backup.sh [output directory]
#
# Two formats, chosen by what the installed client can do:
#   .dump  pg_dump custom format, when the client is the same major version as the server (the normal
#          case on Render/Neon). Restored with pg_restore.
#   .sql   data-only dump made with psql \copy, used when the local client is older than the server.
#          The schema comes from migrations on restore, which is how this app deploys anyway.
#
# Retention: newest $RETAIN_COUNT dumps (default 14) are kept, and at least $RETAIN_MIN (default 3)
# are always kept. Set PG_BIN if the client tools are not on PATH.
set -euo pipefail

: "${DATABASE_URL:?DATABASE_URL must be set to the database you want to back up}"

OUT_DIR="${1:-${BACKUP_DIR:-./backups}}"
RETAIN_COUNT="${RETAIN_COUNT:-14}"
RETAIN_MIN="${RETAIN_MIN:-3}"
PG_BIN="${PG_BIN:-}"

dump_bin="${PG_BIN:+$PG_BIN/}pg_dump"
restore_bin="${PG_BIN:+$PG_BIN/}pg_restore"
psql_bin="${PG_BIN:+$PG_BIN/}psql"

for bin in "$dump_bin" "$restore_bin" "$psql_bin"; do
  if ! command -v "$bin" >/dev/null 2>&1; then
    echo "$bin not found. Set PG_BIN to the directory that holds the Postgres client tools." >&2
    exit 1
  fi
done

mkdir -p "$OUT_DIR"
stamp="$(date -u +%Y%m%dT%H%M%SZ)"

client_major="$("$dump_bin" --version | sed -E 's/[^0-9]*([0-9]+).*/\1/')"
restore_major="$("$restore_bin" --version | sed -E 's/[^0-9]*([0-9]+).*/\1/')"
server_major="$("$psql_bin" --dbname="$DATABASE_URL" -Atc 'show server_version_num' | cut -c1-2)"
server_major="$((10#$server_major))"

# Preflight: say which branch this run takes, before it takes it. A version mismatch is the thing
# that surprises people, so it is printed rather than left to fail inside pg_dump.
echo "Preflight: pg_dump $client_major, pg_restore $restore_major, server $server_major"
if [ "$client_major" -ge "$server_major" ] && [ "$restore_major" -ge "$server_major" ]; then
  echo "Preflight: taking the pg_dump custom-format branch (.dump)."
else
  echo "Preflight: client tools are older than the server, so pg_dump would refuse with a version" >&2
  echo "Preflight: mismatch. Taking the data-only psql \\copy branch (.sql) instead. That branch needs" >&2
  echo "Preflight: the role to read every table, and restore needs an elevated role for" >&2
  echo "Preflight: session_replication_role=replica. Verify it on the target host (docs/RUNBOOK.md)." >&2
fi

if [ "$client_major" -ge "$server_major" ]; then
  file="$OUT_DIR/merchant-bloom-$stamp.dump"
  echo "Backing up to $file (pg_dump custom format)"
  "$dump_bin" --dbname="$DATABASE_URL" --format=custom --no-owner --no-privileges --file="$file"
  [ -s "$file" ] || { echo "Backup file is empty: $file" >&2; exit 1; }
  "$restore_bin" --list "$file" >/dev/null
  echo "Backup written: $file ($(wc -c < "$file") bytes, pg_dump custom format)"
else
  file="$OUT_DIR/merchant-bloom-$stamp.sql"
  manifest="$file.tables"
  echo "Client is $client_major, server is $server_major: writing a data-only dump to $file"
  : > "$file"
  : > "$manifest"
  for table in $("$psql_bin" --dbname="$DATABASE_URL" -Atc \
    "select tablename from pg_tables where schemaname = 'public' order by tablename"); do
    echo "$table" >> "$manifest"
    "$psql_bin" --dbname="$DATABASE_URL" -v ON_ERROR_STOP=1 \
      -c "\\copy (select * from \"$table\") to '$file.$table.csv' with (format csv, header true)" >/dev/null
  done
  # One archive so a backup is a single file to move.
  ( cd "$OUT_DIR" && tar -czf "merchant-bloom-$stamp.sql" "merchant-bloom-$stamp.sql".*.csv "merchant-bloom-$stamp.sql.tables" )
  rm -f "$OUT_DIR/merchant-bloom-$stamp.sql".*.csv
  [ -s "$file" ] || { echo "Backup file is empty: $file" >&2; exit 1; }
  echo "Backup written: $file ($(wc -c < "$file") bytes, $(wc -l < "$manifest") table(s))"
fi

# Retention: newest first, always keep at least RETAIN_MIN.
mapfile -t dumps < <(ls -1t "$OUT_DIR"/merchant-bloom-*.dump "$OUT_DIR"/merchant-bloom-*.sql 2>/dev/null || true)
kept=0
for dump in "${dumps[@]}"; do
  kept=$((kept + 1))
  if [ "$kept" -le "$RETAIN_COUNT" ] || [ "$kept" -le "$RETAIN_MIN" ]; then
    continue
  fi
  echo "Pruning $dump"
  rm -f "$dump" "$dump.tables"
done

echo "Kept $(ls -1 "$OUT_DIR"/merchant-bloom-*.dump "$OUT_DIR"/merchant-bloom-*.sql 2>/dev/null | wc -l) backup(s) in $OUT_DIR"
