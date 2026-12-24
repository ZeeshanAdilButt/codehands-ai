#!/bin/sh
# Restores one dump made by backup.sh into the database named by PGDATABASE, replacing everything in it. Works on the
# running stack and on a new, empty server. Stop the api, worker, ingress and backup first; see docs/deploy.md.
#
#   docker compose run --rm --no-deps --entrypoint /bin/sh backup /deploy/restore.sh /backups/jiffy-....dump
#
# Needs PGHOST, PGUSER, PGPASSWORD and PGDATABASE. When the database already holds tables, the dump is restored into
# a new database, which then takes its name; the old one is kept under another name, never removed. So the user must
# own the database and be allowed to create databases, and the server needs room for both.
set -eu

DUMP="${1:-}"
[ -n "$DUMP" ] && [ -f "$DUMP" ] || { echo "usage: restore.sh DUMP_FILE (no dump file at '$DUMP')" >&2; exit 2; }
: "${PGDATABASE:?set PGDATABASE}"

# make sure the dump is whole before anything is removed
if [ -f "$DUMP.sha256" ]; then
  (cd "$(dirname "$DUMP")" && sha256sum -c "$(basename "$DUMP").sha256") || { echo "checksum mismatch: the dump file is damaged" >&2; exit 1; }
fi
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

pg_restore --no-owner --exit-on-error --dbname="$TARGET" "$DUMP"

if [ "$TARGET" != "$PGDATABASE" ]; then
  # a database cannot be renamed while something is connected to it
  run -d postgres -c "select pg_terminate_backend(pid) from pg_stat_activity where datname = '$PGDATABASE' and pid <> pg_backend_pid()" >/dev/null
  run -d postgres -c "alter database \"$PGDATABASE\" rename to \"$OLD\""
  run -d postgres -c "alter database \"$TARGET\" rename to \"$PGDATABASE\"" || { run -d postgres -c "alter database \"$OLD\" rename to \"$PGDATABASE\""; exit 1; }
  trap - EXIT
  echo "the database from before is kept as $OLD. Once you are sure, remove it with:"
  echo "  docker compose exec postgres dropdb -U $PGUSER $OLD"
fi
echo "restored $DUMP into $PGDATABASE"
