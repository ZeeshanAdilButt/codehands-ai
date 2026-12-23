#!/bin/sh
# One Postgres backup: a custom-format dump, its checksum, and removal of old ones.
# Needs the usual PG* variables (PGHOST, PGUSER, PGPASSWORD, PGDATABASE). Safe to run by hand.
set -eu

BACKUP_DIR="${BACKUP_DIR:-/backups}"
KEEP_DAYS="${BACKUP_KEEP_DAYS:-14}"
STAMP="$(date -u +%Y%m%dT%H%M%SZ)"
FILE="$BACKUP_DIR/jiffy-$STAMP.dump"

mkdir -p "$BACKUP_DIR"
umask 077

# write to a .part file first, so a half-written dump is never mistaken for a good one
# mail_outbox holds invitation and reset links that still work: the table is in the dump, its rows are not
pg_dump --format=custom --no-owner --exclude-table-data=public.mail_outbox --file="$FILE.part"
mv "$FILE.part" "$FILE"
(cd "$BACKUP_DIR" && sha256sum "jiffy-$STAMP.dump" > "jiffy-$STAMP.dump.sha256")
echo "backup written: $FILE ($(wc -c < "$FILE") bytes)"

# delete dumps older than KEEP_DAYS days, and any leftover .part files
find "$BACKUP_DIR" -maxdepth 1 -type f \( -name 'jiffy-*.dump' -o -name 'jiffy-*.dump.sha256' -o -name 'jiffy-*.part' \) -mtime "+$KEEP_DAYS" -exec rm -f {} +
