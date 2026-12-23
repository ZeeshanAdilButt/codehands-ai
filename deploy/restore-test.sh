#!/bin/sh
# Proves that a backup can be restored. It restores a dump into a scratch database next to the real one, then checks:
#   1. the restore ran with no errors,
#   2. the data in the scratch database is identical to the data inside the dump (sorted COPY lines, compared by checksum),
#   3. the schema is whole: every migration is recorded and every row-level security policy came back.
# It never touches the live database. Run it after the first backup and then once a month.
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

cleanup() { psql -v ON_ERROR_STOP=1 -q -d postgres -c "drop database if exists \"$SCRATCH\"" >/dev/null 2>&1 || true; }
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

echo "RESTORE TEST PASSED for $DUMP"
