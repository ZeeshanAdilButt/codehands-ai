#!/bin/sh
# One backup: a Postgres dump and a copy of the uploaded files, each with a checksum, and removal of old ones.
# Needs the usual PG* variables (PGHOST, PGUSER, PGPASSWORD, PGDATABASE) and FILES_DIR. Safe to run by hand.
set -eu

BACKUP_DIR="${BACKUP_DIR:-/backups}"
FILES_DIR="${FILES_DIR:-/data/files}"
KEEP_DAYS="${BACKUP_KEEP_DAYS:-14}"
STAMP="$(date -u +%Y%m%dT%H%M%SZ)"
FILE="$BACKUP_DIR/jiffy-$STAMP.dump"
FILES="$BACKUP_DIR/jiffy-$STAMP.files.tar"

mkdir -p "$BACKUP_DIR"
umask 077

# write to a .part file first, so a half-written dump is never mistaken for a good one
# mail_outbox holds invitation and reset links that still work: the table is in the dump, its rows are not
pg_dump --format=custom --no-owner --exclude-table-data=public.mail_outbox --file="$FILE.part"
mv "$FILE.part" "$FILE"
(cd "$BACKUP_DIR" && sha256sum "jiffy-$STAMP.dump" > "jiffy-$STAMP.dump.sha256")
echo "backup written: $FILE ($(wc -c < "$FILE") bytes)"

# The files come after the database: a file uploaded in between is then extra, never missing. A file that changes or is
# removed while it is read stops tar, so it gets three tries. Not compressed: PDFs hardly shrink, and a full disk is
# noticed at once.
try=1
until [ -d "$FILES_DIR" ] && tar -cf "$FILES.part" -C "$FILES_DIR" . && tar -tf "$FILES.part" > /dev/null; do
  rm -f "$FILES.part"
  if [ ! -d "$FILES_DIR" ] || [ "$try" -ge 3 ]; then
    echo "FILES BACKUP FAILED: $FILES_DIR could not be copied. The database dump $FILE is good, but has no files with it. No old backup was deleted." >&2
    exit 1
  fi
  try=$((try + 1))
  sleep "${BACKUP_RETRY_SECONDS:-10}"
done
mv "$FILES.part" "$FILES"
(cd "$BACKUP_DIR" && sha256sum "jiffy-$STAMP.files.tar" > "jiffy-$STAMP.files.tar.sha256")
echo "files written: $FILES ($(find "$FILES_DIR" -type f | wc -l) files, $(wc -c < "$FILES") bytes)"

# delete backups older than KEEP_DAYS days, and any leftover .part files. Only after a whole backup, so a failing one never uses up the good ones.
find "$BACKUP_DIR" -maxdepth 1 -type f \( -name 'jiffy-*.dump' -o -name 'jiffy-*.files.tar' -o -name 'jiffy-*.sha256' -o -name 'jiffy-*.part' \) -mtime "+$KEEP_DAYS" -exec rm -f {} +
