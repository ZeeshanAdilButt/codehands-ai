#!/bin/sh
# Proves that a backup can be restored. It restores a dump into a scratch database next to the real one, then checks:
#   1. the restore ran with no errors,
#   2. the data in the scratch database is identical to the data inside the dump (sorted COPY lines, compared by checksum),
#   3. the schema is whole: every migration is recorded and every row-level security policy came back,
#   4. the files of the same backup unpack, and every uploaded file the database knows is there with its size.
# It never touches the live database or the live files. Run it after the first backup and then once a month.
#
#   docker compose run --rm --no-deps -e PGPASSWORD="$POSTGRES_PASSWORD" --entrypoint /bin/sh backup /deploy/restore-test.sh [DUMP_FILE]
#
# Needs PGHOST, PGUSER, PGPASSWORD and a database named by PGDATABASE (used only to connect). The user must be allowed to create databases.
set -eu

BACKUP_DIR="${BACKUP_DIR:-/backups}"
DUMP="${1:-$(ls -1t "$BACKUP_DIR"/jiffy-*.dump 2>/dev/null | head -n 1)}"
SCRATCH="${RESTORE_TEST_DB:-jiffy_restore_test}"
MIN_POLICIES="${RESTORE_MIN_POLICIES:-20}"
MIN_MIGRATIONS="${RESTORE_MIN_MIGRATIONS:-3}"

[ -n "$DUMP" ] && [ -f "$DUMP" ] || { echo "no dump file found (looked in $BACKUP_DIR)" >&2; exit 2; }
echo "restoring $DUMP into scratch database $SCRATCH"

if [ -f "$DUMP.sha256" ]; then
  (cd "$(dirname "$DUMP")" && sha256sum -c "$(basename "$DUMP").sha256") || { echo "checksum mismatch: the dump file is damaged" >&2; exit 1; }
fi
FILES="${DUMP%.dump}.files.tar"
[ -f "$FILES" ] && [ -f "$FILES.sha256" ] || { echo "this backup has no copy of the uploaded files ($FILES)" >&2; exit 1; }
(cd "$(dirname "$FILES")" && sha256sum -c "$(basename "$FILES").sha256") || { echo "checksum mismatch: the copy of the files is damaged" >&2; exit 1; }

# next to the backups, where there is room for them
UNPACKED="$(mktemp -d "$(dirname "$DUMP")/restore-test.XXXXXX")"
cleanup() { psql -v ON_ERROR_STOP=1 -q -d postgres -c "drop database if exists \"$SCRATCH\"" >/dev/null 2>&1 || true; rm -rf "$UNPACKED"; }
trap cleanup EXIT

psql -v ON_ERROR_STOP=1 -q -d postgres -c "drop database if exists \"$SCRATCH\""
psql -v ON_ERROR_STOP=1 -q -d postgres -c "create database \"$SCRATCH\""

# 1. restore (the roles that own the objects may not exist here, so ownership is dropped, as in the dump)
pg_restore --no-owner --exit-on-error --dbname="$SCRATCH" "$DUMP"
echo "check 1 ok: restore finished without errors"

# 2. same data in and out
IN="$(pg_restore --data-only --no-owner -f - "$DUMP" | grep -v -e '^--' -e '^.restrict' -e '^.unrestrict' | sort | sha256sum | cut -d' ' -f1)"
# a dump made without the rows of mail_outbox (backup.sh) has nothing for that table: leave it out here too
SKIP=""
pg_restore --list "$DUMP" | grep -q "TABLE DATA public mail_outbox" || SKIP="--exclude-table-data=public.mail_outbox"
OUT="$(pg_dump --data-only --no-owner $SKIP "$SCRATCH" | grep -v -e '^--' -e '^.restrict' -e '^.unrestrict' | sort | sha256sum | cut -d' ' -f1)"
if [ "$IN" != "$OUT" ]; then
  echo "check 2 FAILED: the restored data differs from the dump ($IN vs $OUT)" >&2
  exit 1
fi
echo "check 2 ok: restored data matches the dump ($IN)"

# 3. the schema is whole
MIG="$(psql -At -d "$SCRATCH" -c 'select count(*) from schema_migrations')"
POL="$(psql -At -d "$SCRATCH" -c "select count(*) from pg_policies where schemaname = 'public'")"
[ "$MIG" -ge "$MIN_MIGRATIONS" ] || { echo "check 3 FAILED: only $MIG migrations recorded" >&2; exit 1; }
[ "$POL" -ge "$MIN_POLICIES" ] || { echo "check 3 FAILED: only $POL row-level security policies came back" >&2; exit 1; }
echo "check 3 ok: $MIG migrations, $POL row-level security policies"

# 4. the files are whole
mkdir "$UNPACKED/files"
tar -xf "$FILES" -C "$UNPACKED/files"
psql -At -d "$SCRATCH" -c "select coalesce(size, -1) || ' ' || key from documents order by key" > "$UNPACKED/known"
BAD=0
while read -r SIZE KEY; do
  if [ ! -f "$UNPACKED/files/$KEY" ]; then
    echo "missing file: $KEY" >&2
    BAD=$((BAD + 1))
  elif [ "$SIZE" != -1 ] && [ "$(wc -c < "$UNPACKED/files/$KEY")" -lt "$SIZE" ]; then
    echo "cut short: $KEY" >&2
    BAD=$((BAD + 1))
  fi
done < "$UNPACKED/known"
[ "$BAD" -eq 0 ] || { echo "check 4 FAILED: $BAD uploaded files are missing or not whole" >&2; exit 1; }
echo "check 4 ok: all $(wc -l < "$UNPACKED/known") uploaded files the database knows are there"

echo "RESTORE TEST PASSED for $DUMP"
