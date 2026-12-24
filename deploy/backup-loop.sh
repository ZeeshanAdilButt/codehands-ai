#!/bin/sh
# Runs backup.sh now-ish and then every BACKUP_INTERVAL_HOURS. A failed backup is logged and tried again next time.
set -u

INTERVAL_HOURS="${BACKUP_INTERVAL_HOURS:-24}"
FIRST_DELAY="${BACKUP_FIRST_DELAY_SECONDS:-60}"

echo "backup loop: every ${INTERVAL_HOURS} h, first run in ${FIRST_DELAY} s"
sleep "$FIRST_DELAY"
while true; do
  if /bin/sh /deploy/backup.sh; then
    echo "backup ok at $(date -u +%FT%TZ)"
    # the operator check warns when this gets old (docs/runbook.md)
    psql -v ON_ERROR_STOP=1 -q -c "insert into heartbeats (name, instance) values ('backup','compose') on conflict (name, instance) do update set at = now()" || echo "could not record the backup heartbeat" >&2
  else
    echo "BACKUP FAILED at $(date -u +%FT%TZ)" >&2
  fi
  sleep "$((INTERVAL_HOURS * 3600))"
done
