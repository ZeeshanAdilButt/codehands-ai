#!/bin/sh
# Restores one dump made by backup.sh into the database named by PGDATABASE, replacing everything in it. Works on the
# running stack and on a new, empty server. Stop the api and worker first; see docs/deploy.md.
#
#   docker compose run --rm --no-deps --entrypoint /bin/sh backup /deploy/restore.sh /backups/jiffy-....dump
#
# Needs PGHOST, PGUSER, PGPASSWORD and PGDATABASE. When the database already holds tables it is dropped and created
# again, so the user must own it and be allowed to create databases.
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

# An older dump restored over newer tables would leave them behind, so a database that holds tables starts again empty.
TABLES="$(run -d "$PGDATABASE" -c "select count(*) from pg_tables where schemaname not in ('pg_catalog', 'information_schema')")"
if [ "$TABLES" != "0" ]; then
  CAN="$(run -d postgres -c 'select rolcreatedb or rolsuper from pg_roles where rolname = current_user')"
  [ "$CAN" = "t" ] || { echo "$PGDATABASE is not empty and this user may not create databases: restore into a new, empty database" >&2; exit 1; }
  dropdb --force "$PGDATABASE"
  createdb "$PGDATABASE"
fi

# The dump grants rights to the role ap_app, but roles are not part of a dump: a new server does not have it yet.
if [ "$(run -d "$PGDATABASE" -c "select count(*) from pg_roles where rolname = 'ap_app'")" = "0" ]; then
  run -d "$PGDATABASE" -c 'create role ap_app nologin'
fi
# fails when someone else granted it already, which is fine: the check below is what matters
psql -q -d "$PGDATABASE" -c 'grant ap_app to current_user' >/dev/null 2>&1 || true
run -d "$PGDATABASE" -c 'set role ap_app' >/dev/null || { echo "this user cannot act as the role ap_app; see docs/deploy.md" >&2; exit 1; }

pg_restore --no-owner --exit-on-error --dbname="$PGDATABASE" "$DUMP"
echo "restored $DUMP into $PGDATABASE"
