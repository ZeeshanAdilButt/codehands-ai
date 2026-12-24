# Runbook: something is wrong on a server

Run everything in the folder with `docker-compose.yml`. Replace `SITE` with your domain.

## Start here

```bash
docker compose ps
docker compose run --rm --no-deps api pnpm ops status
docker compose logs --since 30m api worker
```

`ops status` prints the problems it finds, the run queue, the age of every heartbeat and what the operator was already told.

To follow one call, take `X-Request-Id` from the response. The first line gives the run id; the second follows that run.

```bash
docker compose logs --since 24h api | grep req_THE_ID
docker compose logs --since 24h api worker | grep run_THE_ID
```

## 1. The site does not load or answers 502

```bash
docker compose ps
docker compose logs --since 15m ingress api
docker compose up -d
curl -fsS https://SITE/readyz
```

## 2. `/readyz` says `database: down`

```bash
docker compose exec postgres pg_isready -U jiffy -d jiffy
docker compose logs --since 15m postgres
df -h
docker compose up -d postgres
```

If the disk is full, go to 8 first. With a managed database, check the provider and `DATABASE_URL`.

## 3. `/readyz` lists `missingMigrations` (after an update)

```bash
docker compose run --rm migrate pnpm ops migrate --status
docker compose run --rm migrate
docker compose up -d
```

## 4. Runs stay queued (workers down or stuck)

```bash
docker compose ps worker
docker compose logs --since 30m worker
docker compose exec postgres psql -U jiffy -d jiffy -c "select status, count(*), min(run_at) from queue_messages where status in ('ready','active','failed') group by status"
docker compose restart worker
docker compose up -d --scale worker=3 worker
```

Queued jobs are kept and run after the restart. A job that a dead worker held is taken again after 5 minutes.

## 5. Timers stopped (schedules do not fire, no mail is read, no alerts)

```bash
docker compose exec postgres psql -U jiffy -d jiffy -c "select name, instance, now() - at as age from heartbeats order by name"
docker compose logs --since 1h api | grep -E "failed|operator"
docker compose restart api
```

Missed schedules follow each schedule's missed-run setting.

## 6. Model calls fail (key, credit, rate limit, provider outage)

```bash
docker compose exec postgres psql -U jiffy -d jiffy -c "select data->>'name' as model, data->>'error' as error, count(*) from events where type='call.model' and data ? 'error' and ts > now() - interval '1 hour' group by 1,2 order by 3 desc limit 10"
docker compose logs --since 30m worker | grep "run failed"
```

Fix the key or the credit in `.env` or with the provider, then `docker compose up -d api worker`. Or set a fallback or another model on the Models screen. Failed runs do not restart by themselves: send them again from the source. A webhook needs a new `Idempotency-Key`, or it returns the old failed run.

## 7. Runs fail on an outside system or a budget

```bash
docker compose exec postgres psql -U jiffy -d jiffy -c "select workflow, left(error,160) as error, count(*) from runs where status='failed' and finished_at > now() - interval '1 hour' group by 1,2 order by 3 desc limit 10"
```

For a connection, use Test on the Connections screen. When the error says "budget", the owner raises the limit under Cost or with `PUT /v1/budgets/tenant-day`.

## 8. The disk is nearly full

```bash
df -h
docker system df
docker compose exec postgres psql -U jiffy -d jiffy -c "select pg_size_pretty(pg_database_size('jiffy'))"
docker compose exec backup ls -lh /backups
docker image prune -f
docker builder prune -f
```

Then lower `BACKUP_KEEP_DAYS` or turn on data retention for the workspaces. Never run `docker compose down -v`: it deletes the database.

## 9. Email or Slack messages do not arrive

```bash
docker compose logs --since 24h api worker | grep -E "not delivered|not sent|outside check"
docker compose exec postgres psql -U jiffy -d jiffy -c "select channel, attempts, left(error,160) from review_notices where status='failed' order by updated_at desc limit 10"
docker compose run --rm api pnpm ops outbox
```

Check `SMTP_URL`, `SMTP_FROM` and the webhook in `.env`, then `docker compose up -d api worker`, then **Send a test message** under Alerts, Tell reviewers. `ops outbox` prints invitation and reset links: treat what it prints as secret.

## 10. The backup is old or failed

```bash
docker compose logs --since 48h backup
docker compose run --rm --no-deps --entrypoint /bin/sh backup /deploy/backup.sh
docker compose run --rm --no-deps --entrypoint /bin/sh backup /deploy/restore-test.sh
docker compose restart backup
```

A backup run by hand does not update the heartbeat. The loop does it after its next run; restarting `backup` makes that run start after 60 seconds.

## Sign-in trouble

A person locked out after too many tries waits 15 minutes, or `docker compose restart api`. A lost password, a lost phone (two-step sign-in), or a lost `AP_ACCOUNT_KEY` (the last one turns the two-step rule off for everyone):

```bash
docker compose run --rm api pnpm ops reset-link --email THEIR_EMAIL
docker compose run --rm api pnpm ops two-factor-reset --email THEIR_EMAIL
docker compose run --rm api pnpm ops two-factor-off
```
