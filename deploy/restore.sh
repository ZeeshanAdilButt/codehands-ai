#!/bin/sh
# Puts back one backup made by backup.sh: the database named by PGDATABASE (replaced) and the uploaded files (added; none
# are deleted). Works on the running stack and on a new, empty server. Stop the api, worker, ingress and backup first;
# see docs/deploy.md.
#
#   docker compose run --rm --no-deps -v jiffy_files:/restore --entrypoint /bin/sh backup /deploy/restore.sh /backups/jiffy-....dump
#
# A dump without a files copy (made before files were backed up, or on a night the copy failed) is refused. Add --no-files
# after its name to restore the database alone; uploads that are not on the volume then stay missing.
#
# Needs PGHOST, PGUSER, PGPASSWORD and PGDATABASE, and the files volume, writable, on RESTORE_FILES_DIR (/restore). When
# the database already holds tables, the dump is restored into a new database, which then takes its name; the old one is
# kept under another name, never removed. So the user must own the database and be allowed to create databases, and the
# server needs room for both.
set -eu

DUMP="${1:-}"
NO_FILES="${2:-}"
TO="${RESTORE_FILES_DIR:-/restore}"
[ -n "$DUMP" ] && [ -f "$DUMP" ] || { echo "usage: restore.sh DUMP_FILE [--no-files] (no dump file at '$DUMP'; there is: $(ls -1t "${BACKUP_DIR:-/backups}"/jiffy-*.dump 2>/dev/null | head -n 3 | tr '\n' ' '))" >&2; exit 2; }
[ -z "$NO_FILES" ] || [ "$NO_FILES" = "--no-files" ] || { echo "unknown option: $NO_FILES" >&2; exit 2; }
[ -n "$NO_FILES" ] || { [ -d "$TO" ] && [ -w "$TO" ]; } || { echo "$TO is not there or not writable: add -v jiffy_files:$TO, or --no-files after the name of the dump" >&2; exit 2; }
: "${PGDATABASE:?set PGDATABASE}"

# look at both files before anything is changed
cd "$(dirname "$DUMP")"
DUMP="$(basename "$DUMP")"
FILES="${DUMP%.dump}.files.tar"
set -- "$DUMP"
[ -n "$NO_FILES" ] || set -- "$@" "$(basename "$FILES")"
for f in "$@"; do
  sha256sum -c "$f.sha256" || { echo "nothing was restored: $f is missing, damaged or has no checksum (for a dump without a files copy see --no-files)" >&2; exit 1; }
done
pg_restore --list "$DUMP" >/dev/null

run() { psql -v ON_ERROR_STOP=1 -At -q "$@"; }

# An older dump restored over newer tables would leave them behind, so a database that holds tables is not restored over.
TABLES="$(run -d "$PGDATABASE" -c "select count(*) from pg_tables where schemaname not in ('pg_catalog', 'information_schema')")"
TARGET="$PGDATABASE"
if [ "$TABLES" != "0" ]; then
  CAN="$(run -d postgres -c 'select rolcreatedb or rolsuper from pg_roles where rolname = current_user')"
  [ "$CAN" = "t" ] || { echo "$PGDATABASE is not empty and this user may not create databases: restore into a new, empty database" >&2; exit 1; }
  STAMP="$(date -u +%Y%m%dt%H%M%Sz)_$$"
  TARGET="jiffy_restore_$STAMP"
  OLD="jiffy_before_restore_$STAMP"
  createdb "$TARGET"
  # a restore that fails removes only the database it made
  trap 'dropdb --if-exists "$TARGET" >/dev/null 2>&1 || true' EXIT
fi

# The dump grants rights to the role ap_app, but roles are not part of a dump: a new server does not have it yet.
if [ "$(run -d "$TARGET" -c "select count(*) from pg_roles where rolname = 'ap_app'")" = "0" ]; then
  run -d "$TARGET" -c 'create role ap_app nologin'
fi
# fails when someone else granted it already, which is fine: the check below is what matters
psql -q -d "$TARGET" -c 'grant ap_app to current_user' >/dev/null 2>&1 || true
run -d "$TARGET" -c 'set role ap_app' >/dev/null || { echo "this user cannot act as the role ap_app; see docs/deploy.md" >&2; exit 1; }

# all or nothing: a restore that stops halfway into an empty database leaves it empty, so it can be tried again
pg_restore --no-owner --exit-on-error --single-transaction --dbname="$TARGET" "$DUMP"

# before the new database takes the name of the old one: a full disk here leaves the old one in use
if [ -z "$NO_FILES" ]; then
  tar -xf "$FILES" -C "$TO" || { echo "the files could not be put back into $TO. Make room and run this again." >&2; exit 1; }
  echo "files restored: $(tar -tf "$FILES" | grep -vc '/$' || true) files"
fi

if [ "$TARGET" != "$PGDATABASE" ]; then
  # a database cannot be renamed while something is connected to it
  run -d postgres -c "select pg_terminate_backend(pid) from pg_stat_activity where datname = '$PGDATABASE' and pid <> pg_backend_pid()" >/dev/null
  run -d postgres -c "alter database \"$PGDATABASE\" rename to \"$OLD\""
  run -d postgres -c "alter database \"$TARGET\" rename to \"$PGDATABASE\"" || { run -d postgres -c "alter database \"$OLD\" rename to \"$PGDATABASE\""; exit 1; }
  trap - EXIT
  echo "the database from before is kept as $OLD. Once you are sure, remove it with:"
  echo "  docker compose exec postgres dropdb -U $PGUSER $OLD"
fi
[ -z "$NO_FILES" ] || echo "files NOT restored (--no-files)"
echo "restored $DUMP into $PGDATABASE"
