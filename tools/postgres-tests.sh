#!/bin/sh
# Runs the test files against a real Postgres server, under a login that is neither superuser nor BYPASSRLS, so row
# level security really applies. Row level security goes first. Give an administrator of a server that is thrown away
# afterwards, in the usual PG* variables (the script creates roles and databases on it):
#
#   PGHOST=127.0.0.1 PGPORT=5432 PGUSER=postgres PGPASSWORD=... sh tools/postgres-tests.sh [test files]
#
# Needs psql, and pnpm with the dependencies installed.
set -eu

: "${PGHOST:?set PGHOST}" "${PGUSER:?set PGUSER}"
PORT="${PGPORT:-5432}"
LOGIN=ap_test
PASSWORD="$(node -e 'process.stdout.write(require("node:crypto").randomBytes(18).toString("hex"))')"
if [ -n "${GITHUB_ACTIONS:-}" ]; then echo "::add-mask::$PASSWORD"; fi

run() { psql -v ON_ERROR_STOP=1 -q -At -d postgres "$@"; }

has() { [ "$(run -c "select count(*) from pg_roles where rolname = '$1'")" != "0" ]; }
has ap_app || run -c 'create role ap_app nologin'
has "$LOGIN" || run -c "create role $LOGIN login"
# from stdin, so the password is not on a command line
echo "alter role $LOGIN login nosuperuser nobypassrls createdb createrole password '$PASSWORD'" | run
run -c "grant ap_app to $LOGIN with admin option"

URL="postgres://$LOGIN:$PASSWORD@$PGHOST:$PORT/postgres"
PRIVILEGED="$(psql -v ON_ERROR_STOP=1 -At "$URL" -c 'select rolsuper or rolbypassrls from pg_roles where rolname = current_user')"
[ "$PRIVILEGED" = "f" ] || { echo "the test login must be neither superuser nor BYPASSRLS" >&2; exit 1; }

# a server under test must not pick up the machine's own database or model key
unset DATABASE_URL ANTHROPIC_API_KEY
export AP_TEST_ON_POSTGRES="$URL" AP_TEST_POSTGRES_URL="$URL"

if [ "$#" -gt 0 ]; then
  exec pnpm exec vitest run "$@" --no-file-parallelism
fi
pnpm exec vitest run tests/rls.test.ts tests/adapters.test.ts --no-file-parallelism
# one file at a time: they all change the same server-wide roles
pnpm exec vitest run --no-file-parallelism
