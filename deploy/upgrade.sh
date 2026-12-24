#!/bin/sh
# Upgrades the compose stack in this checkout to a release tag, and goes back when that fails.
#
#   deploy/upgrade.sh v0.2.0
#
# In order: fetch the tag, get the image (pulled when APP_IMAGE_REPO is set, else built here), stop the stack, back
# up, migrate, start the API and check it, start the workers, then the backup service and the front door. A failure
# before the stack is stopped changes nothing. After that the old image and the old files are started again on the
# same database. Only a migration named "breaking: ..." makes going back restore the backup, and only when no new
# worker had started: otherwise the stack is left stopped and a person decides. See docs/deploy.md.
#
# UPGRADE_HEALTH_SECONDS (default 180) is how long the new API and workers get to become healthy.
#
# Everything is inside functions and main is called on the last line: the checkout replaces this file while it runs.
# There is no "set -e": every step is checked where it is taken, so that going back always runs to its end.
set -u

say() { echo "upgrade: $*"; }
die() { echo "upgrade: $*" >&2; exit 1; }

# The last value of a setting in .env, without quotes or a Windows line end.
env_value() { sed -n "s/^$1=//p" .env | tail -n 1 | tr -d "\r\"'"; }

# Written into the same file, so it keeps its mode (600).
set_env_image() {
  if grep -q '^APP_IMAGE=' .env; then
    content="$(sed "s|^APP_IMAGE=.*|APP_IMAGE=$1|" .env)" && printf '%s\n' "$content" > .env
  else
    printf '\nAPP_IMAGE=%s\n' "$1" >> .env
  fi
}

sql() { docker compose exec -T postgres psql -U jiffy -d jiffy -At -c "$1" </dev/null; }

# Back to the branch the server was on when it still points at the old commit, else to the commit itself.
checkout_previous() {
  if [ -n "$PREV_BRANCH" ] && [ "$(git rev-parse "$PREV_BRANCH")" = "$PREV_REF" ]; then
    git checkout --quiet "$PREV_BRANCH"
  else
    git checkout --quiet "$PREV_REF"
  fi
}

# Before anything stopped: put the files back and leave.
leave_early() {
  trap '' INT TERM HUP
  checkout_previous || say "could not check out $PREV_REF: do that before the next upgrade"
  die "$1. Nothing was stopped or changed."
}

backup_shell() { docker compose run --rm --no-deps -T --entrypoint /bin/sh backup "$@" </dev/null; }

api_ready() {
  docker compose exec -T api node -e "fetch('http://127.0.0.1:8787/readyz').then(r=>process.exit(r.ok?0:1),()=>process.exit(1))" </dev/null >/dev/null 2>&1
}

new_api_ready() {
  api_ready && [ "$(docker compose exec -T api node --import tsx apps/cli/src/ops.ts version </dev/null 2>/dev/null | tr -d '\r' | tail -n 1)" = "$VERSION" ]
}

workers_healthy() {
  ids="$(docker compose ps -q worker </dev/null)" || return 1
  [ "$(printf '%s\n' "$ids" | grep -c .)" -ge "$WORKERS" ] || return 1
  for id in $ids; do
    [ "$(docker inspect --format '{{.State.Health.Status}}' "$id" </dev/null)" = healthy ] || return 1
  done
}

# wait_for COMMAND: true as soon as it is, false after UPGRADE_HEALTH_SECONDS.
wait_for() {
  end=$(($(date +%s) + ${UPGRADE_HEALTH_SECONDS:-180}))
  while true; do
    "$1" && return 0
    [ "$(date +%s)" -lt "$end" ] || return 1
    sleep 2
  done
}

# The ids of breaking migrations that were not recorded before this upgrade. Fails when the database cannot be asked.
new_breaking() {
  core="$(sql "select id from schema_migrations where name like 'breaking:%'")" || return 1
  quality="$(sql "select id from quality_migrations where name like 'breaking:%'")" || return 1
  for id in $core; do
    printf '%s\n' "$BEFORE_CORE" | grep -qx "$id" || echo "$id"
  done
  for id in $quality; do
    printf '%s\n' "$BEFORE_QUALITY" | grep -qx "$id" || echo "quality $id"
  done
}

# The uploaded files go back with the database: the timers of the new version may have removed some already.
files_volume() {
  project="${COMPOSE_PROJECT_NAME:-$(env_value COMPOSE_PROJECT_NAME)}"
  echo "${project:-jiffy}_files:/restore"
}

# The stack stays stopped and a person takes it from here.
hand_over() {
  checkout_previous || say "could not check out $PREV_REF: do that first"
  set_env_image jiffy-ai:rollback
  echo "upgrade: $1" >&2
  echo "upgrade: the stack is stopped. A restore loses what was done since the backup, so decide first. Then:" >&2
  echo "  docker compose run --rm --no-deps -v $(files_volume) --entrypoint /bin/sh backup /deploy/restore.sh $DUMP" >&2
  echo "  docker compose up -d --no-build --scale worker=$WORKERS" >&2
  exit 2
}

go_back() {
  trap '' INT TERM HUP
  echo "upgrade: FAILED: $1" >&2
  say "going back to the version that ran before"
  docker compose stop ingress api worker </dev/null || say "not every service stopped; going on"
  APP_IMAGE=jiffy-ai:rollback
  export APP_IMAGE
  breaking=""
  if [ "$MIGRATING" = 1 ]; then
    breaking="$(new_breaking)" || hand_over "the database could not be asked which migrations were applied"
  fi
  if [ -n "$breaking" ]; then
    [ "$WORKERS_STARTED" = 0 ] || hand_over "the new version changed the database in a way the old one cannot use, and its workers had started"
    say "the new version changed the database in a way the old one cannot use: restoring the backup taken just now"
    # before the old files are checked out: this is the restore script of the version that made the change
    docker compose run --rm --no-deps -T -v "$(files_volume)" --entrypoint /bin/sh backup /deploy/restore.sh "$DUMP" </dev/null || hand_over "the restore failed"
  fi
  if ! checkout_previous; then
    echo "upgrade: could not check out $PREV_REF. The stack is stopped: check it out, then: docker compose up -d --no-build" >&2
    exit 2
  fi
  set_env_image jiffy-ai:rollback
  if docker compose up -d --no-build --scale "worker=$WORKERS" </dev/null && wait_for api_ready; then
    say "the old version runs again and is ready. Nothing was upgraded."
  else
    echo "upgrade: the old version was started but is not ready: look at docker compose logs api" >&2
  fi
  exit 1
}

main() {
  TAG="${1:-}"
  case "$TAG" in
    v[0-9]*.[0-9]*.[0-9]*) ;;
    *) die "usage: deploy/upgrade.sh vX.Y.Z" ;;
  esac
  VERSION="${TAG#v}"
  cd "$(dirname "$0")/.." || die "cannot open the folder of the checkout"

  # ---- nothing stops until all of this has worked ----
  [ -f .env ] || die "there is no .env here"
  git diff --quiet HEAD || die "files of the checkout were changed. Commit them or put them back first (git status)."
  api="$(docker compose ps -q --status running api </dev/null)" || die "docker compose does not answer"
  [ -n "$api" ] || die "the stack is not running: start it first, so there is something to go back to"
  PREV_REF="$(git rev-parse HEAD)" || die "this is not a git checkout"
  PREV_BRANCH="$(git symbolic-ref -q --short HEAD || true)"
  running="$(docker inspect --format '{{.Image}}' "$api" </dev/null)" || die "cannot read the image of the running API"
  WORKERS="$(docker compose ps -q --status running worker </dev/null | grep -c .)"
  [ "$WORKERS" -ge 1 ] || WORKERS=1
  BEFORE_CORE="$(sql 'select id from schema_migrations')" || die "cannot read the database"
  BEFORE_QUALITY="$(sql 'select id from quality_migrations')" || die "cannot read the database"

  git fetch --tags --quiet </dev/null || say "could not fetch; using the tags that are here"
  git rev-parse -q --verify "refs/tags/$TAG^{commit}" >/dev/null || die "there is no tag $TAG"
  # interrupted while the image is pulled or built, which takes minutes: nothing is stopped yet, only the files moved
  trap 'leave_early "interrupted"' INT TERM HUP
  git checkout --quiet "$TAG" || die "cannot check out $TAG"

  repo="${APP_IMAGE_REPO:-$(env_value APP_IMAGE_REPO)}"
  if [ -n "$repo" ]; then
    image="$repo:$VERSION"
    docker pull "$image" </dev/null || leave_early "cannot pull $image"
  else
    image="jiffy-ai:$VERSION"
    APP_IMAGE="$image" docker compose build api </dev/null || leave_early "the image did not build"
  fi
  # a variable of the shell wins over .env, so every compose call from here on uses the new image
  APP_IMAGE="$image"
  export APP_IMAGE
  docker compose config --quiet </dev/null || leave_early "the new compose file does not accept this .env (a new required setting?)"
  # only now, so a try that got no further leaves the image of the last upgrade to go back to
  docker tag "$running" jiffy-ai:rollback </dev/null || leave_early "cannot keep the running image as jiffy-ai:rollback"

  # ---- from here on a failure goes back ----
  MIGRATING=0
  WORKERS_STARTED=0
  DUMP=""
  trap 'go_back "interrupted"' INT TERM HUP
  say "stopping the stack"
  docker compose stop ingress api worker backup </dev/null || go_back "the stack did not stop"

  say "backing up"
  out="$(backup_shell /deploy/backup.sh)" || go_back "the backup failed"
  DUMP="$(printf '%s\n' "$out" | sed -n 's/^backup written: \([^ ]*\) .*/\1/p')"
  [ -n "$DUMP" ] || go_back "the backup did not say which file it wrote"
  backup_shell -c "cd \"\$(dirname '$DUMP')\" && sha256sum -c \"\$(basename '$DUMP').sha256\"" || go_back "the backup does not match its checksum"
  say "backup: $DUMP"

  say "migrating"
  docker compose up -d --wait postgres </dev/null || go_back "Postgres did not start"
  MIGRATING=1
  docker compose run --rm --no-deps -T migrate </dev/null || go_back "the migration failed"

  set_env_image "$image" || go_back ".env could not be written"
  say "starting the API"
  docker compose up -d --no-deps --no-build api </dev/null || go_back "the new API did not start"
  wait_for new_api_ready || go_back "the new API did not become ready as version $VERSION"

  say "starting $WORKERS worker(s)"
  WORKERS_STARTED=1
  docker compose up -d --no-deps --no-build --scale "worker=$WORKERS" worker </dev/null || go_back "the new workers did not start"
  wait_for workers_healthy || go_back "the new workers did not become healthy"

  docker compose up -d --no-deps --no-build backup ingress </dev/null || go_back "the backup service or the front door did not start"
  trap - INT TERM HUP
  say "done: version $VERSION runs. The backup from before is $DUMP."
}

main "$@"; exit $?
