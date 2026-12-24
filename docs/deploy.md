# Running Code Hands AI for a client

Two ways, with the same image and the same commands: in our cloud, or in the client's. See [architecture.md](architecture.md) for the two planes; this page is only about getting one client's stack up and keeping it safe.

What is in the repo for this:

| File | What it is |
| --- | --- |
| `docker-compose.yml` | Postgres, the migration job, the control API, workers, the Caddy ingress, scheduled backups |
| `deploy/Dockerfile` | one image for the API (with the console's web page), the worker and the one-off commands |
| `deploy/Caddyfile` | the front door: TLS, everything to the API container |
| `deploy/env/agency-cloud.env.example`, `client-cloud.env.example` | every setting, with what it means |
| `deploy/backup.sh`, `backup-loop.sh`, `restore-test.sh` | Postgres dump on a schedule, and the proof that a dump restores |
| `.github/workflows/ci.yml` | install, type check, layer lint, tests, compose check, image build, real Postgres smoke |
| `apps/cli/src/ops.ts` (`pnpm ops ...`) | migrate, api, worker, create-owner, reset-link, outbox, backup, restore, export-workflow, import-workflow |

Tried once with Docker Desktop on Windows and a made-up client (December 2026): the first-run checklist, a workflow import, runs with reviews, an update, a rollback and a restore. Not tried yet: a Linux server, a real domain with its certificate, a client's own managed Postgres, review notices by email or Slack, a real model key, and the console's screens in a browser on a server. `tests/deploy.test.ts` checks the compose file and the scripts as text on every test run.

## The pieces

```
internet -> ingress (Caddy, TLS) -> api (control API) -> postgres
                                    worker x N        -> postgres
                          migrate (once)   backup (every 24 h)
```

- **postgres**: Postgres 16, data on the `pgdata` volume, reachable only inside the compose network.
- **migrate**: `pnpm ops migrate`. Runs once and exits; the API, worker and backup wait for it. Migrations are SQL in `packages/adapters/src/postgres/migrations*.ts`, recorded in `schema_migrations`. Re-running it is harmless.
- **api**: `pnpm ops api` on port 8787 inside the network. Serves the API and the console's web page, and does what happens by the clock: schedules, Gmail polling, alert rules and review notices. Does not run runs. Run one of it.
- **worker**: `pnpm ops worker`. Takes run jobs off the Postgres queue. Scale with `docker compose up -d --scale worker=3`; the queue hands each job to one worker. Port 8788 serves its health.
- **ingress**: Caddy on 80 and 443. With a domain name in `SITE_ADDRESS` it gets and renews a certificate itself.
- **backup**: `pg_dump` and a copy of the uploaded files into the `backups` volume every `BACKUP_INTERVAL_HOURS`, keeping `BACKUP_KEEP_DAYS` days.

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
   The `api` and `worker` commands refuse to start while a setting still says `CHANGE`.
3. Create the first owner (see below), open `https://SITE_ADDRESS`, sign in.
4. Create the client's workspace and invite their admin (`POST /v1/workspaces`, `POST /v1/invitations`, or the console).
5. Add the model keys to `.env` (`ANTHROPIC_API_KEY`), `docker compose up -d` again to apply.

### Required PostgreSQL upgrade before migration 7

1. Stop new submissions, drain active work and back up the database. If the deployment already has an `AP_EXECUTION_KEY`, keep that exact key.
2. Otherwise generate a key once with `openssl rand -hex 32`. Set `AP_EXECUTION_KEY` to the resulting 64 hexadecimal characters in the protected Compose `.env` or cloud secret manager. Inject the same value into the API and **every** worker. Store a recovery copy separately from database backups. PostgreSQL application processes refuse to start without it.
3. Run `pnpm ops migrate` before restarting the API and workers. Compose runs this job automatically. Check `pnpm ops migrate --status` for core migration 7 and verify readiness on each process before reopening traffic.
4. Retain the key for as long as any encrypted recording, test case or backup is needed. Changing it without re-encrypting those records makes them unreadable. See [recording privacy](recording-privacy.md).

Update: `git pull`, `docker compose up -d --build`. The migration job runs first. Roll back code by checking out the earlier commit; migrations only add, so the older code still runs on a newer schema (a migration that removes something would say so in its commit). Then run `docker compose up -d --build` again. A workflow that uses boxes the older code does not have fails with `component "..." does not exist` until you go forward again; stop it first if that matters.

## The client's cloud

The client owns the machines, the database and the keys; we own the image and the instructions. Same image, same commands, their infrastructure:

- **Database**: their Postgres 14 or newer (RDS, Cloud SQL, Azure Database, or their own). Create a database `jiffy` and a user that owns it, not a superuser. Require TLS: `DATABASE_URL=postgres://jiffy:...@host:5432/jiffy?sslmode=require`. The migration creates a role `ap_app` (the row-level security role) and needs `CREATE ROLE` once; if their policy forbids it, create `ap_app` (`NOLOGIN`) for them first and grant it to the user `WITH ADMIN OPTION` (the migration grants the role itself, so plain membership is not enough).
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

## What the hosted console can do

`https://SITE_ADDRESS` serves the console's web page. Signing in, the review queue, runs, schedules, alerts, tests, deployments, cost and people work there. What builds or connects needs the console on your own machine (`pnpm start`): Ask AI, client folders (their data tables too), AI settings, the Database screen (a hosted stack takes its database from `DATABASE_URL`), connecting a connector, and test runs from a run or folder screen. On a hosted stack Home leaves those parts out and says where building is done; on the other screens for them those parts do not work: some show an error, others (the interview list, the client folder list, AI settings, Database) keep showing the loading placeholder.

## Telling reviewers that a run waits

When a run stops to wait for a person, the server can email your reviewers and post to a Slack channel, with a link to the review. The link signs nobody in: the reviewer signs in with their own account, then answers. Each review is announced once per recipient (a failed send is tried again up to five times, five minutes apart). The message holds the workspace, workflow, step and link, and nothing from the run. Reviews that were already waiting when you turn this on are not announced, and neither are test runs (a run on the draft, or one started with Run a test in the console). An address or a mail server added later is told about every review that started waiting since then and still waits.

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

## Migrations as a command

```bash
docker compose run --rm migrate                       # apply what is pending
docker compose run --rm migrate pnpm ops migrate --status   # list applied and PENDING
pnpm migrate                                          # the same, from a checkout, with DATABASE_URL set
```

Run one migrator at a time: the compose file does, and on other platforms run it as a single task before starting the new API and workers. The API and worker do not migrate on their own (`autoMigrate` is off for them); they wait up to two minutes for the migrations to appear.

## How long run data is kept

Nothing is removed until the agency owner turns it on for a workspace, under Data retention in the console. The process that runs the timers (the `api` service, the console or the desktop app) then removes what is past its age every 10 minutes and writes what it removed to the audit log: how many runs and files, the days used, and the first 200 run ids. What goes: inputs, outputs, recorded calls, saved run state, review data, edited data and uploaded files. What stays: the run's status, cost, timings and error message (which can quote what an outside system answered), and what people or models wrote about runs elsewhere (test case files, memories, judge reasons, prompt proposals). Rows that boxes wrote into a client's own data tables are not run data and are never purged, even when they hold the same values as a purged run. Backups taken before still hold the data until they age out.

## Server logs

The API, the worker, the console and the desktop server write one JSON object per line to stderr:

```json
{"time":"2026-01-05T09:12:44.101Z","level":"error","event":"run failed","workspace":"acme","run":"run_...","error":"the ERP said no"}
```

`level` is `info`, `warn` or `error`. `workspace` and `run` are there when the line is about one. The events worth an alert are `run failed`, `run job failed`, `request failed` (an API answer of 500), `worker could not take a job` and the `... failed` lines of the timers; `sign-in refused` is a lock after too many wrong passwords. A request is named by its route as registered (`GET /v1/runs/:id`), never by the address that was called, and no header or body is written. Of an error only the message is kept, on one line, cut at 500 characters, with passwords in addresses, values named as a password, token, secret or key, bearer tokens, session, invitation and reset tokens, common provider keys and Slack webhook addresses masked. What another system answered or a model said (after `failed with 422:`, `answered 400:` and the like) is left out too, because it can repeat what was sent; the run record has the whole message, and the log line has the run id. The mask works on shapes: any other message, such as one a component of your own writes, can still quote data from a run, so do not put secrets or customer text in the errors you throw.

`docker compose logs api worker` shows them.

## Backups

Two layers:

1. **Scheduled backups.** Every 24 hours (first one a minute after start) the `backup` service writes two files with the same time in their name into the `backups` volume, each with a `.sha256`:
   - `jiffy-YYYYMMDDTHHMMSSZ.dump`: the database (custom format).
   - `jiffy-YYYYMMDDTHHMMSSZ.files.tar`: every uploaded file, from the `files` volume.

   Each goes to a `.part` file first, so a half-written one is never taken for a good one. Backups older than 14 days are deleted, but only after a whole backup worked. If the files cannot be copied, the log says `FILES BACKUP FAILED` and `BACKUP FAILED`, and the dump of that time stays without a files copy. Look for those lines: `docker compose logs backup`.

   Every backup holds all files, so the volume needs about 14 times the size of the uploads. Lower `BACKUP_KEEP_DAYS` if that is too much.
   **A volume on the same machine is not a backup against losing the machine.** Copy the backups to another one every night (see below).
2. **A logical copy**, for small installations and for moving between machines: `pnpm ops backup --out file.json` and `pnpm ops restore --in file.json` (into a fresh, migrated database). It is tested (`tests/backup.test.ts`: every table, sign-in still works, tenants still apart, ids continue). It skips sessions and uploaded files. The file holds password hashes and all client data: keep it as private as the database.

Run a backup by hand: `docker compose run --rm --no-deps --entrypoint /bin/sh backup /deploy/backup.sh`.

Copy the backups to another machine, for example from a nightly cron job on the server. They hold client data, so the other machine must be as private as this one:
```bash
docker run --rm -v jiffy_backups:/b:ro -v /srv/jiffy-copy:/out alpine cp -a /b/. /out/
rsync -a --ignore-existing /srv/jiffy-copy/ backup@other-machine:/srv/jiffy-backups/
```
Keep `AP_EXECUTION_KEY` and the rest of `.env` in a safe place too, apart from the backups. Without the key, saved recordings cannot be opened.

Restore (this replaces the database). `deploy/restore.sh` takes the dump and finds the files copy with the same time. It checks both before it changes anything:
```bash
docker compose stop api worker ingress
docker compose run --rm --no-deps --entrypoint /bin/sh backup -c 'ls -1t /backups/*.dump | head -3'   # pick one
docker compose run --rm --no-deps -v jiffy_files:/restore --entrypoint /bin/sh backup /deploy/restore.sh /backups/jiffy-20261115T020000Z.dump
docker compose up -d
```
The files are added to what is there; nothing is deleted. A dump without a files copy (from before files were backed up, or from a night when the copy failed) is refused; add `--no-files` after its name to restore the database alone. On a new machine, put `.env` and the backups in place first, start only the database with `docker compose up -d postgres`, then run the last two commands.

**Restore test.** A backup nobody has restored is a hope. `deploy/restore-test.sh` restores the newest dump into a scratch database (`jiffy_restore_test`), compares the restored data with the data inside the dump by checksum, checks every migration and every row-level security policy came back. It then unpacks the files copy of the same backup and checks that every uploaded file the database knows is in it. At the end it removes the scratch database and the unpacked files. It never touches the live ones.

```bash
docker compose run --rm --no-deps --entrypoint /bin/sh backup /deploy/restore-test.sh
# prints "RESTORE TEST PASSED for /backups/jiffy-....dump" or exits non-zero
```
Run it after the first backup, then monthly, and after any Postgres upgrade. The CI job `real-postgres` runs the same script against a Postgres service.

## When Docker is up: the first-run checklist

Run these in order on a machine with Docker. Each says what to expect. Tell us about anything that differs.

```bash
# 0. static check of the compose file with the example settings
cp deploy/env/agency-cloud.env.example .env
sed -i 's/^POSTGRES_PASSWORD=.*/POSTGRES_PASSWORD='"$(openssl rand -hex 24)"'/' .env
docker compose config --quiet                 # silent = valid
# 1. build the image
docker compose build                          # ends with the image jiffy-ai:local
# 2. fill in the CHANGE lines: AP_SETUP_TOKEN and AP_API_KEY (openssl rand -hex 24), AP_EXECUTION_KEY (openssl rand -hex 32)
#    to try it on your own machine without a domain, also set SITE_ADDRESS=:80 and both
#    AP_PUBLIC_URL and AP_CONSOLE_URL to http://localhost; then start
docker compose up -d
docker compose ps                             # postgres, api, worker, ingress, backup "healthy"/"running"; migrate "exited (0)"
docker compose logs migrate                   # "applied migrations: 1, 2, ..." with every number
# 3. health
curl -fsS http://localhost/healthz            # {"ok":true}
curl -fsS http://localhost/readyz             # {"ok":true,"database":"up","migrations":18} (the number grows)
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

## Moving a workflow to a server

### Export

On the computer where the workflow was built:

```sh
pnpm ops export-workflow --workspace acme --workflow order-intake --out order-intake.json
```

It exports the live deployment. Use `--label draft` or `--deployment ID` for another one. Without `DATABASE_URL` or `AP_DATA_DIR` it reads the console's own data folder. The embedded database is copied to a temporary folder first, so the console can stay open; the copy is deleted afterwards.

The file holds the workflow, its box settings, the prompts it uses, its custom components with the files they import, `tables.yaml`, a format version and a hash. Everything comes from the deployment, so later changes in the client folder do not matter and the same deployment always gives the same hash. Connections, models and data tables are listed by name only.

It does not hold secrets, connection settings, runs, documents, test cases, approved memories or extra prompt text for one customer. The export stops, and names the place, when a setting, prompt or file contains a saved secret of the workspace or looks like a key or password. That check cannot recognise every secret, so look through the file before you send it to anyone.

A deployment made before it could hold what the export needs is refused with "Deploy the workflow again".

Boxes that belong to the library or a blueprint are not in the file: the other installation must have them, so use the same version of the platform on both sides.

### Import

Only import packages your own team made. Custom code in a package runs on the server. The hash finds a damaged file; it does not prove who made it.

First look, then import. With Docker Compose the file goes in through a read-only mount:

```sh
docker compose run --rm -v "$PWD/order-intake.json:/tmp/in.json:ro" api pnpm ops import-workflow --workspace acme --in /tmp/in.json --dry-run
docker compose run --rm -v "$PWD/order-intake.json:/tmp/in.json:ro" api pnpm ops import-workflow --workspace acme --in /tmp/in.json
```

Without Docker it is `pnpm ops import-workflow` with `DATABASE_URL` or `AP_DATA_DIR` set. For the embedded database stop the console first: two programs at once would damage it, so the command refuses while another one has it open.

- The workspace must exist. The import always makes a new draft, never changes what is live, and is written in the audit log.
- Everything is saved together or not at all. A dry run does the same work and undoes it.
- A prompt text that is already in the workspace is reused. A new one is added with the label `draft`.
- A file that is damaged, was changed, has another format version or holds a path that is not allowed is refused. So is a workflow with boxes this installation does not have.
- It lists the connections (staging for a draft, live for live runs), secrets, models and data tables that are still missing. Set those up, run the tests, then make the draft live on the Deployments screen.

Data tables are never changed by an import. The owner applies them from a console that uses the same database, on the Data tables card of a client folder with the same `tables.yaml`.

## Not done yet

- Building on a hosted stack (see "What the hosted console can do"). A deployment carries its own custom boxes and the worker can run them, and a workflow built elsewhere can be imported (see "Moving a workflow to a server"). Also, a Gmail sign-in cannot be saved (the server's secret store is read only).
- Object storage for files, a cloud secret manager adapter, a shared (not per process) login throttle.
- pg-boss as the queue; today the Postgres queue in `packages/adapters/src/queue.ts` runs.
- Zero-downtime deploys: `docker compose up -d --build` replaces the API and workers one service at a time with a short gap. Runs in flight resume from their checkpoints.
- Alerting on a failed backup beyond the container log. Point the client's monitoring at the `backup` container's log, or at the age of the newest file in the volume.
