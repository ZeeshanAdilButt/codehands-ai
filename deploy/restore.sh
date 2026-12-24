#!/bin/sh
# Puts one backup back: the database (replaced) and the uploaded files (added; none are deleted). Stop the API and the
# workers first. Works on a new, empty Postgres too.
#
#   docker compose run --rm --no-deps -v jiffy_files:/restore --entrypoint /bin/sh backup /deploy/restore.sh /backups/jiffy-....dump
#
# Needs the usual PG* variables, and the files volume, writable, on RESTORE_FILES_DIR (/restore).
set -eu

DUMP="${1:-}"
TO="${RESTORE_FILES_DIR:-/restore}"
[ -n "$DUMP" ] && [ -f "$DUMP" ] || { echo "usage: restore.sh DUMP_FILE (one of: $(ls -1t "${BACKUP_DIR:-/backups}"/jiffy-*.dump 2>/dev/null | head -n 3 | tr '\n' ' '))" >&2; exit 2; }
[ -d "$TO" ] && [ -w "$TO" ] || { echo "$TO is not there or not writable: add -v jiffy_files:$TO" >&2; exit 2; }
FILES="${DUMP%.dump}.files.tar"

# look at both before anything is changed
cd "$(dirname "$DUMP")"
for f in "$(basename "$DUMP")" "$(basename "$FILES")"; do
  sha256sum -c "$f.sha256" || { echo "nothing was restored: $f is missing, damaged or has no checksum" >&2; exit 1; }
done

# The role that keeps workspaces apart belongs to the server, not to the database, so it is not in the dump.
psql -v ON_ERROR_STOP=1 -q -c "do \$\$ begin if not exists (select 1 from pg_roles where rolname = 'ap_app') then create role ap_app nologin; end if; end \$\$" -c 'grant ap_app to current_user'
pg_restore --no-owner --clean --if-exists --exit-on-error --single-transaction --dbname="${PGDATABASE:-jiffy}" "$(basename "$DUMP")"
echo "database restored"
tar -xf "$(basename "$FILES")" -C "$TO"
echo "files restored: $(tar -tf "$(basename "$FILES")" | grep -vc '/$') files"
echo "RESTORED $DUMP"
