# Running Code Hands AI for a client

Two ways, with the same image and the same commands: in our cloud, or in the client's. See [architecture.md](architecture.md) for the two planes; this page is only about getting one client's stack up and keeping it safe.

What is in the repo for this:

| File | What it is |
| --- | --- |
| `docker-compose.yml` | Postgres, the migration job, the control API, workers, the Caddy ingress, scheduled backups |
| `deploy/Dockerfile` | one image for the API (with the console's web page), the worker and the one-off commands |
| `deploy/Caddyfile` | the front door: TLS, everything to the API container |
| `deploy/env/agency-cloud.env.example`, `client-cloud.env.example` | every setting, with what it means |
| `deploy/backup.sh`, `backup-loop.sh`, `restore.sh`, `restore-test.sh` | Postgres dump on a schedule, restoring one, and the proof that a dump restores |
| `.github/workflows/ci.yml` | install, type check, layer lint, tests, compose check, image build, real Postgres smoke |
| `apps/cli/src/ops.ts` (`pnpm ops ...`) | migrate, api, worker, create-owner, reset-link, outbox, backup, restore |

Docker was not running on the machine where this was written. The compose file is checked statically (`tests/deploy.test.ts`: services, dependencies, health checks, published ports, volumes, every variable it reads exists in the env template) and everything else is tested on embedded Postgres (PGlite). **Nothing here has been started with Docker or run against a real Postgres yet.** The first-run checklist near the end is what to run once Docker is up.

## The pieces

```
internet -> ingress (Caddy, TLS) -> api (control API) -> postgres
                                    worker x N        -> postgres
                          migrate (once)   backup (every 24 h)
```

- **postgres**: Postgres 16, data on the `pgdata` volume, reachable only inside the compose network.
- **migrate**: `pnpm ops migrate`. Runs once and exits; the API, worker and backup wait for it. Migrations are SQL in `packages/adapters/src/postgres/migrations*.ts`, recorded in `schema_migrations`. Re-running it is harmless.
- **api**: `pnpm ops api` on port 8787 inside the network. Serves the API and the console's web page, and does what happens by the clock: schedules, Gmail polling, alert rules and review notices. Does not run runs. Run one of it.
- **worker**: `pnpm ops worker`. Takes run jobs off the Postgres queue. On stop or update it waits `AP_WORKER_DRAIN_MS` (20 s) for the runs in hand, then hands them back: the next worker goes on from the last saved step, with the same idempotency keys, and no attempt is spent. The platform that stops it must wait longer than that before it kills the process, or the run waits 5 minutes and is tried again. It is healthy while it works on a job, however long that takes. Each worker does `AP_WORKER_CONCURRENCY` runs at once (4), and all workers together do at most `AP_WORKER_MAX_PER_WORKSPACE` runs of one workspace at once (4). The workspace with the fewest runs in hand is served first. With both at 4, one workspace with four long runs fills a single worker, so raise the first or add workers when others wait. Scale with `docker compose up -d --scale worker=3`; the queue hands each job to one worker. Port 8788 serves its health.
- **ingress**: Caddy on 80 and 443. With a domain name in `SITE_ADDRESS` it gets and renews a certificate itself.
- **backup**: `pg_dump` into the `backups` volume every `BACKUP_INTERVAL_HOURS`, keeping `BACKUP_KEEP_DAYS` days.

Health: `GET /healthz` (the process answers) and `GET /readyz` (the database answers and every migration is applied; `503` otherwise) on the API; the same two on the worker's port. The compose health checks use `/readyz`, so the ingress starts only when the API is ready, and the load balancer in front of a client's cloud should use it too.

## Our cloud

One VM (or one small instance) per client keeps clients apart without extra work. A shared stack with many workspaces also works (the code is multi-tenant, with row-level security), but one stack per client is the simpler promise to make.

1. A Linux machine with Docker and the compose plugin, a DNS name pointing at it, ports 80 and 443 open, 2 GB RAM to start.
2. Get the code (the private repo) onto it, then in its folder:
   ```bash
   cp deploy/env/agency-cloud.env.example .env
   chmod 600 .env
   # edit .env: SITE_ADDRESS, AP_PUBLIC_URL, AP_CONSOLE_URL, then every CHANGE
   # Set AP_EXECUTION_KEY to the output of openssl rand -hex 32. Keep it for future releases.
   # make other secrets with: openssl rand -hex 24
   docker compose up -d --build
   ```
   The `migrate`, `api` and `worker` commands refuse to start while a setting still says `CHANGE`, and compose does not start while `POSTGRES_PASSWORD` or `AP_EXECUTION_KEY` is empty.
   Postgres stores that password when its volume is first made. If the stack was once started with a wrong one and you corrected `.env` afterwards, set it in the database too: `docker compose exec postgres psql -U jiffy -c "alter user jiffy password 'THE_ONE_IN_ENV'"`.
3. Create the first owner (see below), open `https://SITE_ADDRESS`, sign in.
4. Create the client's workspace and invite their admin (`POST /v1/workspaces`, `POST /v1/invitations`, or the console).
5. Add the model keys to `.env` (`ANTHROPIC_API_KEY`), `docker compose up -d` again to apply.

### Required PostgreSQL upgrade before migration 7

1. Stop new submissions, drain active work and back up the database. If the deployment already has an `AP_EXECUTION_KEY`, keep that exact key.
2. Otherwise generate a key once with `openssl rand -hex 32`. Set `AP_EXECUTION_KEY` to the resulting 64 hexadecimal characters in the protected Compose `.env` or cloud secret manager. Inject the same value into the API and **every** worker. Store a recovery copy separately from database backups. PostgreSQL application processes refuse to start without it.
3. Run `pnpm ops migrate` before restarting the API and workers. Compose runs this job automatically. Check `pnpm ops migrate --status` for core migration 7 and verify readiness on each process before reopening traffic.
4. Retain the key for as long as any encrypted recording, test case or backup is needed. Changing it without re-encrypting those records makes them unreadable. See [recording privacy](recording-privacy.md).

Update: `git pull`, `docker compose up -d --build`. The migration job runs first. Roll back code by checking out the earlier commit; migrations only add, so the older code still runs on a newer schema (a migration that removes something would say so in its commit).

## The client's cloud

The client owns the machines, the database and the keys; we own the image and the instructions. Same image, same commands, their infrastructure:

- **Database**: their Postgres 14 or newer (RDS, Cloud SQL, Azure Database, or their own). Create a database `jiffy` and a user that owns it, not a superuser. Require TLS: `DATABASE_URL=postgres://jiffy:...@host:5432/jiffy?sslmode=verify-full&sslrootcert=/certs/ca.pem`, where `ca.pem` is the provider's certificate authority file (RDS and Cloud SQL publish theirs; it is not among the ones Node trusts, so `sslmode=require` alone fails with a certificate error). Mount the file into every container that reaches the database (with compose: `- ./ca.pem:/certs/ca.pem:ro` under `volumes`). A provider whose certificate comes from a public authority needs only `?sslmode=verify-full`. The migration creates a role `ap_app` (the row-level security role) and needs `CREATE ROLE` once; if their policy forbids it, create `ap_app` (`NOLOGIN`) for them first and grant it to the user `WITH ADMIN OPTION` (the migration grants the role itself, so plain membership is not enough).
- **Where the containers run**: either the same compose file on a VM the client owns (their disk, their network; simplest, and the `postgres` and `backup` containers come with it), or their container platform (ECS, Cloud Run, Azure Container Apps, Kubernetes) with their managed Postgres. For the second, build `deploy/Dockerfile` into their registry and run
  - a one-off task `pnpm ops migrate` before each release,
  - a service `pnpm ops api` with one instance (port 8787, health check `GET /readyz`) behind their load balancer with TLS,
  - a service `pnpm ops worker` with 2 or more instances (health on 8788 `/readyz`),
  - all with the env from `deploy/env/client-cloud.env.example`, put in their secret manager.
- **Files** (attachments, originals) go to the folder in `AP_FILES_DIR`, which every API and worker container must share (a mounted volume or file share). An object storage adapter is not written yet; until it is, use one VM or a shared volume.
- **Secrets**: they come from the environment. Put the model keys and `DATABASE_URL` in the client's secret manager and inject them. A `Vault` adapter for a cloud secret manager is not written yet (see assumption 17).
- **Their identity**: sign-in is by password, GitHub or Google. SSO with their own identity provider is not built.
- **Backups**: their database service's own snapshots are the backup; add `deploy/backup.sh` as a scheduled job too if they want dumps (it needs `pg_dump` and the usual `PG*` variables). Run `deploy/restore-test.sh` against a copy once.
- **Handover of control**: nothing phones home. We reach the stack only through what the client opens to us (a VPN, or an invited agency account in their workspace).

## First owner

```bash
docker compose run --rm -e AP_OWNER_PASSWORD='a long passphrase' api pnpm ops create-owner --email you@agency.example --name "Your Name"
```

Or open the console and use first-run setup with `AP_SETUP_TOKEN`. After that, people come by invitation. Without a mail server, invitations and resets show their link to the owner (the console shows them, or `docker compose run --rm api pnpm ops outbox`).

## Secrets of connections

A connection never holds its secret, only the name it is kept under. Two names are allowed:

- the one the Connectors screen uses when you type the secret on your own machine;
- a variable in the server environment whose name starts with `AP_CONNECTION_`, for example `AP_CONNECTION_ERP_PASSWORD`. Set it in `.env`, run `docker compose up -d`, then give that name as the connection's `secretRef`.

Everything else is refused, so that a connection cannot send the platform's own settings (database address, machine key, setup token, mail server, model keys, sign-in client secrets) to another system. A connection saved before this rule, under an ordinary name such as `CRM_TOKEN`, keeps working.

## What the hosted console can do

`https://SITE_ADDRESS` serves the console's web page. Signing in, the review queue, runs, schedules, alerts, tests, deployments, cost and people work there. What builds or connects needs the console on your own machine (`pnpm start`): Ask AI, client folders (their data tables too), AI settings, the Database screen (a hosted stack takes its database from `DATABASE_URL`), connecting a connector, and test runs from a run or folder screen. On a hosted stack Home leaves those parts out and says where building is done; the sidebar leaves those screens out, and opening one by its address says it is done on your own machine. The Connections screen lists what is connected and can test it; a connection is added with `PUT /v1/connections/:name`, where `secretRef` names the environment variable that holds the secret.

## Telling reviewers that a run waits

When a run stops to wait for a person, the server can email your reviewers and post to a Slack channel, with a link to the review. The link signs nobody in: the reviewer signs in with their own account, then answers, unless you allow answering from the email or from Slack (see the end of this section). Each review is announced once per recipient (a failed send is tried again up to five times, five minutes apart). The message holds the workspace, workflow, step and link, and nothing from the run (Slack buttons, if set up, also show the question and the data). Reviews that were already waiting when you turn this on are not announced, and neither are test runs (a run on the draft, or one started with Run a test in the console). An address or a mail server added later is told about every review that started waiting since then and still waits.

1. Set these lines in `.env`. Email and Slack are each optional.
   ```
   AP_CONSOLE_URL=https://app.agency.example
   SMTP_URL=smtps://USER:PASSWORD@smtp.agency.example:465
   SMTP_FROM=Code Hands AI <no-reply@app.agency.example>
   AP_NOTIFY_SLACK_WEBHOOK=https://hooks.slack.com/services/...
   ```
   `AP_CONSOLE_URL` is what every link starts with. `SMTP_URL` may also be `smtp://USER:PASSWORD@host:587`; percent-encode `@` and `:` inside the user name or password. The webhook address comes from Slack (an app with "Incoming Webhooks" turned on, one address per channel).
2. Apply them:
   ```bash
   docker compose up -d --build
   ```
3. Turn it on. Sign in as the agency owner, open **Alerts**, then **Tell reviewers**: tick the box, list the addresses, and for Slack type the variable's name, `AP_NOTIFY_SLACK_WEBHOOK` (a server reads secrets from its environment, so the screen takes the name, not the address; the name must start with `AP_NOTIFY_`). Save, then **Send a test message**. It says per address whether it went out. Do this per workspace.

The same from a shell, with `WORKSPACE` as the workspace id:
```bash
URL=https://app.agency.example
curl -fsS -c jar -X POST $URL/v1/auth/login -H 'content-type: application/json' -d '{"email":"you@agency.example","password":"a long passphrase"}'
curl -fsS -b jar -X PUT $URL/v1/review-notices -H "origin: $URL" -H 'x-tenant-id: WORKSPACE' -H 'content-type: application/json' -d '{"enabled":true,"emails":["reviewer@agency.example"],"webhookEnv":"AP_NOTIFY_SLACK_WEBHOOK"}'
curl -fsS -b jar -X POST $URL/v1/review-notices/test -H "origin: $URL" -H 'x-tenant-id: WORKSPACE'
rm jar
```

On your own machine (`pnpm start`, no Docker) the same screen takes the webhook address itself and keeps it in the local secret store. Set `SMTP_URL` for email. Links then start with `http://127.0.0.1:8788` and open only on that machine.

**Answering from the email.** Off per workspace until the agency owner turns it on under Alerts, Tell reviewers. It needs `AP_LINK_SECRET` (at least 32 random characters), a mail server and a public `https` `AP_PUBLIC_URL`. Each address that is an active member gets a link of its own, for 72 hours unless changed (1 to 168). The page shows the workspace, workflow, step, question and the data to check, and nothing else; opening it changes nothing; the answer counts once and is in the audit log. The person, the switch, the address list and the workspace are checked again on every use. Whoever holds the link can answer as that person, and no password or second sign-in step is asked, so leave it off where a workspace needs both. Turn it off, remove the address, disable the person or change `AP_LINK_SECRET` to stop links already sent. Email links can answer every review of the workspace sent to that address.

**Answering from Slack.** Also off per workspace. In the Slack app give the bot `chat:write`, invite it to the channel, and turn on Interactivity with the request URL `https://SITE/hooks/slack/WORKSPACE_ID` (the screen shows it). Put the bot token and the signing secret in `.env` in two variables whose names start with `AP_NOTIFY_`, and run `docker compose up -d`. Then give their names, the channel and, for each person who may answer, the Slack member id and the address that person has here. The channel sees the question and the data to check. A press counts only for a listed person who is still an active member; anyone else is told privately and the message stays. Every answer and refusal is in the audit log.

## Migrations as a command

```bash
docker compose run --rm migrate                       # apply what is pending
docker compose run --rm migrate pnpm ops migrate --status   # list applied and PENDING
pnpm migrate                                          # the same, from a checkout, with DATABASE_URL set
```

An update that adds indexes (migration 42 and quality migration 3) blocks writes on a table while it builds its index, seconds at a few hundred thousand rows: stop the workers for that update. Run one migrator at a time: the compose file does, and on other platforms run it as a single task before starting the new API and workers. The API and worker do not migrate on their own (`autoMigrate` is off for them); they wait up to two minutes for the migrations to appear.

## Upgrading

1. Take a dump (see Backups) and copy it off the machine.
2. **Connection secrets.** A connection whose `secretRef` looks like one of the platform's own settings is refused after the upgrade: names that start with `AP_` (except `AP_CONNECTION_`), `POSTGRES_`, `SMTP_URL` and its like, `PGHOST` and its like, `DATABASE_URL`, `JIFFY_`, `ANTHROPIC_`, `OPENAI_`, `DEEPSEEK_`, `COMPATIBLE_` or `CLAUDE_`. Find them before you upgrade:
   ```bash
   docker compose exec postgres sh -c 'psql -U "$POSTGRES_USER" -d "$POSTGRES_DB" -c "select tenant_id, name, env, secret_ref from connections where secret_ref is not null"'
   ```
   For each one, add the same value to `.env` as `AP_CONNECTION_<NAME>` and save the connection again (`PUT /v1/connections/:name`) with that name as `secretRef`. One you missed says so on the Connections screen and in the run that needs it; nothing else stops. Names such as `CRM_TOKEN` keep working.
3. Put the new version in place and run `docker compose up -d --build`. The `migrate` service applies the new migrations before the API and the worker start.
4. **Slack addresses on alert rules.** An older version kept them readable in the database. A console or desktop app moves them into its secret store at the first start. A hosted stack cannot store secrets, so they stay as they are, still work, and the API log says `a Slack address on an alert rule is still stored in plain text`. To get them out, set `AP_NOTIFY_SLACK_WEBHOOK` (see "Telling reviewers that a run waits"), then save each such rule with the channel `{ "kind": "slack" }` and no `url`. Dumps taken before still hold the old address, so make a new one in Slack.

## How long run data is kept

Nothing is removed until the agency owner turns it on for a workspace, under Data retention in the console. The process that runs the timers (the `api` service, the console or the desktop app) then removes what is past its age every 10 minutes and writes what it removed to the audit log: how many runs and files, the days used, and the first 200 run ids. What goes: inputs, outputs, recorded calls, saved run state, review data, edited data and uploaded files. What stays: the run's status, cost, timings and error message (which can quote what an outside system answered), and what people or models wrote about runs elsewhere (test case files, memories, judge reasons, prompt proposals). Rows that boxes wrote into a client's own data tables are not run data and are never purged, even when they hold the same values as a purged run. Backups taken before still hold the data until they age out.

## Server logs

The API, the worker, the console and the desktop server write one JSON object per line to stderr:

```json
{"time":"2026-01-05T09:12:44.101Z","level":"error","event":"run failed","workspace":"acme","run":"run_...","error":"the ERP said no"}
```

`level` is `info`, `warn` or `error`. `workspace` and `run` are there when the line is about one. The events worth an alert are `run failed`, `run job failed`, `request failed` (an API answer of 500), `worker could not take a job` and the `... failed` lines of the timers; `sign-in refused` is a lock after too many wrong passwords. A request is named by its route as registered (`GET /v1/runs/:id`), never by the address that was called, and no header or body is written. Of an error only the message is kept, on one line, cut at 500 characters, with passwords in addresses, values named as a password, token, secret or key, bearer tokens, session, invitation and reset tokens, common provider keys and Slack webhook addresses masked. What another system answered or a model said (after `failed with 422:`, `answered 400:` and the like) is left out too, because it can repeat what was sent; the run record has the whole message, and the log line has the run id. The mask works on shapes: any other message, such as one a component of your own writes, can still quote data from a run, so do not put secrets or customer text in the errors you throw.

`docker compose logs api worker` shows them.

## Who is told when something stops

The API and every worker check once a minute: the database, the workers, each timer, jobs that stay queued, failing runs and model calls, a full disk and an old backup. Set at least one of these in `.env`, or only the log says it:

- `AP_OPERATOR_SLACK_WEBHOOK`: a Slack incoming webhook. `AP_OPERATOR_EMAIL`: addresses, comma separated (needs `SMTP_URL`). One message when a problem starts, again after 6 hours if it goes on, and one when it is over. A message names no workspace, run or person.
- `AP_HEARTBEAT_URL`: an outside check that expects a ping (healthchecks.io or similar). The API calls it every minute only while nothing critical is open, so the outside service notices a dead host, a dead API or a lost network, which the server itself cannot say. Treat the address as a secret.

`pnpm ops status` prints the same checks on demand and exits 1 when one is critical. What to do about each problem is in the [runbook](runbook.md).

Also point an uptime monitor at `https://<site>/readyz`. `AP_BACKUP_MAX_AGE_HOURS` (26 under compose) is how old the last good backup may be.

## Metrics

With `AP_METRICS_TOKEN` set, the API answers `GET /metrics` in the Prometheus text format to `authorization: Bearer <that token>` (not `AP_API_KEY`). The front door answers 404 for it, so scrape from inside the compose network, at `http://api:8787/metrics`. Taking the block out of `deploy/Caddyfile` makes it public with the token as the only guard. One target is enough: the numbers cover every worker.

## Backups

Two layers, both for Postgres:

1. **Scheduled dumps.** The `backup` service writes `jiffy-YYYYMMDDTHHMMSSZ.dump` (custom format) and a `.sha256` into the `backups` volume every 24 hours (first one a minute after start), and deletes dumps older than 14 days. The dump goes to a `.part` file first, so a half-written file is never taken for a good one. **A volume on the same machine is not a backup against losing the machine.** Copy the dumps elsewhere: a nightly `rclone` or `aws s3 sync` of the volume's folder to storage the client or we own, or a disk snapshot of the VM. Do not rely on the one volume.
2. **A logical copy**, for small installations and for moving between machines: `pnpm ops backup --out file.json` and `pnpm ops restore --in file.json` (into a fresh, migrated database). It is tested (`tests/backup.test.ts`: every table, sign-in still works, tenants still apart, ids continue). It skips sessions and the held invitation and reset links (make new ones after a restore); the `pg_dump` backups leave the links out too. The file holds password hashes and all client data: keep it as private as the database.

Run a dump by hand: `docker compose run --rm --no-deps --entrypoint /bin/sh backup /deploy/backup.sh`.

### Restoring

`deploy/restore.sh` restores one dump and replaces everything in the database. It drops and creates the database first when it holds tables (so a dump taken before an upgrade restores cleanly; the database user needs `CREATEDB`), and it creates the role `ap_app`, which a dump does not contain.

Restore on the running stack:
```bash
docker compose stop api worker ingress backup
docker compose run --rm --no-deps --entrypoint /bin/sh backup -c 'ls -1t /backups/*.dump | head -3'   # pick one
docker compose run --rm --no-deps --entrypoint /bin/sh backup /deploy/restore.sh /backups/jiffy-20261115T020000Z.dump
docker compose up -d
```

Restore onto a new machine (you need the dump, its `.env` and the files archive from the old one):
```bash
# the code and the .env are in place, nothing has been started yet
docker compose up -d --wait postgres
docker compose run --rm -T --no-deps --entrypoint /bin/sh backup -c 'cat > /backups/restore.dump' < jiffy-20261115T020000Z.dump
docker compose run --rm --no-deps --entrypoint /bin/sh backup /deploy/restore.sh /backups/restore.dump
docker compose run --rm -T --no-deps --entrypoint tar api -C /data/files -xzf - < files.tar.gz
docker compose up -d
```

For a managed database, run `deploy/restore.sh` from any machine with the Postgres client tools, with `PGHOST`, `PGUSER`, `PGPASSWORD` and `PGDATABASE` set, against a new, empty database. The user needs `CREATEROLE`, or an administrator creates `ap_app` first: `create role ap_app nologin; grant ap_app to <user> with admin option;`.

### What the dump does not hold

- **Files** in `AP_FILES_DIR` (attachments, produced files). Archive them next to each dump:
  ```bash
  docker compose run --rm -T --no-deps --entrypoint tar api -C /data/files -czf - . > files.tar.gz
  ```
- **`.env`**: the passwords, keys and addresses. Keep a copy in a password manager or secret manager, never with the dumps.

**The key is not in a backup.** Both kinds hold hidden run values sealed with `AP_EXECUTION_KEY`. A restored server needs the same key: with another one, waiting runs cannot go on and those values cannot be read. Keep a copy of the key apart from the backups.

**Restore test.** A backup nobody has restored is a hope. `deploy/restore-test.sh` restores the newest dump into a scratch database (`jiffy_restore_test`), compares the restored data with the data inside the dump by checksum, checks every migration and every row-level security policy came back, and drops the scratch database. It never touches the live one.

```bash
docker compose run --rm --no-deps --entrypoint /bin/sh backup /deploy/restore-test.sh
# prints "RESTORE TEST PASSED for /backups/jiffy-....dump" or exits non-zero
```
Run it after the first backup, then monthly, and after any Postgres upgrade. The CI job `real-postgres` runs the same script against a Postgres service.

## When Docker is up: the first-run checklist

Run these in order on a machine with Docker. Each says what to expect. `node tools/compose-smoke.mjs` does the important part by itself (CI runs it): in a checkout without a `.env` it starts the stack under its own project name, runs a workflow that waits for a person, restarts, approves, backs up, restores onto an empty server and removes everything. Tell us about anything that differs: it is the first time they run.

```bash
# 0. static check of the compose file with the example settings
cp deploy/env/agency-cloud.env.example .env
sed -i 's/^POSTGRES_PASSWORD=.*/POSTGRES_PASSWORD='"$(openssl rand -hex 24)"'/' .env
sed -i 's/^AP_SETUP_TOKEN=.*/AP_SETUP_TOKEN='"$(openssl rand -hex 24)"'/' .env
sed -i 's/^AP_API_KEY=.*/AP_API_KEY='"$(openssl rand -hex 24)"'/' .env
sed -i 's/^AP_EXECUTION_KEY=.*/AP_EXECUTION_KEY='"$(openssl rand -hex 32)"'/' .env
# a trial on this machine, over plain http: without these three, Caddy asks for a certificate for app.example.com,
# and the sign-in cookie is marked for https only
sed -i 's|^SITE_ADDRESS=.*|SITE_ADDRESS=:80|; s|^AP_PUBLIC_URL=.*|AP_PUBLIC_URL=http://localhost|; s|^AP_CONSOLE_URL=.*|AP_CONSOLE_URL=http://localhost|' .env
docker compose config --quiet                 # silent = valid
# 1. build the image
docker compose build                          # ends with the image jiffy-ai:local
# 2. start
docker compose up -d
docker compose ps                             # postgres, api, worker, ingress, backup "healthy"/"running"; migrate "exited (0)"
docker compose logs migrate                   # "applied migrations: 1, 2, 3, ..." and no error
# 3. health
curl -fsS http://localhost/healthz            # {"ok":true}
curl -fsS http://localhost/readyz             # {"ok":true,"database":"up","migrations":N} with no missing ones
docker compose exec worker node -e "fetch('http://127.0.0.1:8788/readyz').then(r=>r.text()).then(console.log)"
# 4. first owner and sign in
docker compose run --rm -e AP_OWNER_PASSWORD='a long passphrase' api pnpm ops create-owner --email you@example.test
curl -fsS -X POST http://localhost/v1/auth/login -H 'content-type: application/json' -d '{"email":"you@example.test","password":"a long passphrase"}'
# 5. scale workers
docker compose up -d --scale worker=3 && docker compose ps worker
# 6. a backup and its restore test (do not wait a day)
docker compose run --rm --no-deps --entrypoint /bin/sh backup /deploy/backup.sh
docker compose run --rm --no-deps --entrypoint /bin/sh backup /deploy/restore-test.sh   # RESTORE TEST PASSED
# 7. the schema survives a restart of Postgres
docker compose restart postgres && sleep 10 && curl -fsS http://localhost/readyz
# 8. clean up if this was only a trial
docker compose down -v
```

On Windows with Docker Desktop use WSL or Git Bash for the `sed` and `curl` lines.

## Not done yet

- Building on a hosted stack (see "What the hosted console can do"). The stack also loads only the library's boxes, so a workflow with its own client-folder boxes cannot run there yet, and a Gmail sign-in cannot be saved (the server's secret store is read only).
- Object storage for files, a cloud secret manager adapter, a shared (not per process) login throttle.
- pg-boss as the queue; today the Postgres queue in `packages/adapters/src/queue.ts` runs.
- Zero-downtime deploys: `docker compose up -d --build` replaces the API and workers one service at a time with a short gap. Runs in flight resume from their checkpoints.
- Alerting on a failed backup where no compose `backup` service runs: the operator check watches the age of the backup heartbeat, which only `deploy/backup-loop.sh` writes. With another backup tool, watch it there.
