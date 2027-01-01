# Code Hands AI architecture

This is the one document to read if you want to understand the whole of Code Hands AI: what it is, how it runs, where code is made, where every kind of data lives, how a workflow is built and run, and which parts are real and which are not. It was written from the code, the tests and the other documents in this repository, not from memory of the design. Where something could not be verified, it says "not verified".

Written against branch `feat/jiffy-complete`, commit `e57447f` (22 November 2026). The folder and package names still say "agent platform" and `@ap/*`; the product is called Code Hands AI.

How to read it: plain words first, then the exact names and paths in backticks. Every important claim names the file, folder, command or screen where you can check it. Section 16 is the honest table of what is real, stubbed or never tried. Section 17 lists where the earlier design document (`docs/architecture.md`) differs from what was built.

## Contents

- [Start here in five minutes](#start-here-in-five-minutes)
- [1. What Code Hands AI is](#1-what-jiffy-ai-is)
- [2. The two ways to run it](#2-the-two-ways-to-run-it)
- [3. Repository map](#3-repository-map)
- [4. The life of a workflow: when and where code is created](#4-the-life-of-a-workflow-when-and-where-code-is-created)
- [5. The engine](#5-the-engine)
- [6. The harness around every box](#6-the-harness-around-every-box)
- [7. Prompt handling](#7-prompt-handling)
- [8. Models and multi-model](#8-models-and-multi-model)
- [9. Observability and monitoring](#9-observability-and-monitoring)
- [10. Security](#10-security)
- [11. Cost analysis](#11-cost-analysis)
- [12. Deployments and environments](#12-deployments-and-environments)
- [13. Connections, tools and documents](#13-connections-tools-and-documents)
- [14. Quality loop](#14-quality-loop)
- [15. Flow diagrams](#15-flow-diagrams)
- [16. Real, stubbed or untried](#16-real-stubbed-or-untried)
- [17. The design document versus the built system](#17-the-design-document-versus-the-built-system)
- [18. How to extend it, glossary and reading order](#18-how-to-extend-it-glossary-and-reading-order)

## Start here in five minutes

**What it is.** Code Hands AI is a platform for building and running business automations that use AI ("workflows" or "agent systems") for client companies. You describe a process in a chat (Ask AI), the platform turns the answers into a folder of files, an AI coding tool can write the missing pieces, you deploy it as a draft, run samples, and put it live. Live runs are recorded box by box, so you can see what happened, what it cost, and replay it with a different prompt or model.

**Run it.**

```bash
pnpm install
pnpm start          # builds the web app, starts one local server, opens http://127.0.0.1:8788
pnpm demo           # the order-intake story end to end, in memory, nothing outside the machine
pnpm test           # all tests, no network, no Docker (205 test files)
pnpm lint:layers    # the import rules between packages (prints "layers ok")
pnpm blueprints     # list the five ready-made workflows
```

Or run `C:\CodeHandsAI\Code Hands AI.exe` (the desktop app, section 2). First sign-in in the browser version: user `owner@codehands.local`, password in `.data/console/first-login.txt` (the desktop app signs you in by itself).

**Eight facts that explain most of the system.**

1. A workflow is a file, `workflow.yaml`: boxes, arrows, and where each box gets its input. The same file is drawn on the canvas, checked by the compiler, and turned into a LangGraph graph. AI never edits it at run time.
2. A box is an instance of a **component**: one TypeScript file with a contract (config, input, output) and one function. The library is `packages/components/src`; a client's own components are in `clients/<workspace>/<name>/components/`.
3. Every box runs inside the same wrapper, the **harness** (`packages/runtime/src/harness.ts`): check input, build context, run, check output, retry with feedback, record. Components never write this themselves.
4. Everything a run does is written to an append-only **event log** (the `events` table). Run lists, the live view, cost, rollups, alerts and replay are all built from it.
5. Every call to a model, tool, database or web API is recorded with its input and output. That is what makes **replay** possible: run the same input again, answer outside calls from the record, change one prompt or model, and nothing outside is touched.
6. A **deployment** is an immutable bundle: the compiled workflow plus the prompt versions and per-box settings frozen at that moment. Labels (`draft`, `staging`, `live`, `canary`) point at bundles. Going live or rolling back moves a label. A run stays on the bundle it started on.
7. Builders choose a model for Ask AI or Build it. Workflow authors choose a model for each step. In the console, DeepSeek, OpenAI and compatible APIs use the same provider credential for both kinds of work. The provider's environment key takes precedence over its saved AI settings key, so workflow calls can incur charges on the owner's saved account. A saved Anthropic key serves the builder only (section 8).
8. Nothing is committed, pushed or deployed to live by itself. Build it only proposes a diff; Accept writes files; committing, pushing and making a bundle live are separate clicks.

**Honest status in one paragraph.** The whole system is built and tested against stand-ins: a fake model, a fake ERP, fake mail, a fake coding agent, a local embedded Postgres. Real Claude Code, Codex, Anthropic, OpenAI, Gmail, HubSpot, Odoo, Business Central, Slack, WhatsApp, SMTP, GitHub and Google sign-in were never called by any test. The Docker deployment has been checked statically and in GitHub CI. The run on branch `fix/ci-green` (run `47070503898`, 3 December 2026) passed all three jobs: the image builds, the backup restore test passes on a real Postgres 16, and the tests pass on the Linux runner. No start of the whole stack from the image is known here. Row level security, a restart while a run waits, and a backup restored onto an empty server were tried on a real Postgres 18. Details in section 16.

**Where to look first.**

| I want to... | Go to |
| --- | --- |
| Understand what each folder is | [Section 3](#3-repository-map) |
| See how an idea becomes running code | [Section 4](#4-the-life-of-a-workflow-when-and-where-code-is-created) |
| Find a prompt, a generated file, a run event, a secret, a log or a cost | The "where to go and check" table in [section 3](#where-to-go-and-check) |
| Know what is safe to rely on | [Section 16](#16-real-stubbed-or-untried) |
| Add a component, tool or connector | `docs/extending.md` ([section 18](#18-how-to-extend-it-glossary-and-reading-order)) |

## 1. What Code Hands AI is

Code Hands AI is an agency's toolbox. The agency (the owner and their builders) uses it to build automations for client businesses, runs them, and lets the clients watch and approve the work. The first customer workflow is **order intake**: a customer emails a purchase order, the system reads each attached document, matches products and customers against the ERP, and either creates the order or asks the order desk to look at it.

It is deliberately not an "autonomous agent". Most business problems need a fixed path with a few model calls and a person at the risky points. In Code Hands AI the path (the arrows) is fixed and checked; the model is used inside boxes such as "read this order" or "which kind of email is this"; a person is asked in **review** boxes; and one component kind, `agents/long-run`, exists for long multi-step tasks (section 5).

**Who uses it** (roles are in `packages/services/src/accounts/roles.ts`):

| Person | Role id | Does what |
| --- | --- | --- |
| Agency owner | `agency-owner` | Everything: all client workspaces, people, AI settings and keys, models and prices, budgets, alert rules, putting a bundle `live`, rollback, data purge |
| Agency builder | `agency-builder` | Builds: Ask AI, client folders, Build it, deploy to draft and staging, connections, tests, runs. Cannot go live, change AI settings, budgets or alert rules, or manage people |
| Client admin | `client-admin` | Their own workspace only: the client view, answering reviews, runs, replays and cancels, test cases, memories, quality screens, their own colleagues. Prompts only when the owner switches `allowPrompts` on for that workspace |
| Client staff | `client-staff` | Their own workspace only: the client view, answering the review queue, starting runs, proposing memories |

A **workspace** is one client, and it is also the **tenant**: every tenant table carries a `tenant_id` and Postgres row-level security enforces it.

**The whole system on one screen.**

```mermaid
flowchart TB
  subgraph People["People"]
    OWN["Agency owner and builders"]
    CLI["Client admin and staff"]
  end
  subgraph Server["One server process on the machine"]
    WEB["Console web app"]
    API["Control API /v1 and console routes /api"]
    BLD["Ask AI builder: interview, generators, Build it"]
    ENG["Run engine: compiler, harness, LangGraph"]
    WRK["Worker loop"]
    SCH["Schedules loop and alert check"]
    DB[("Postgres: embedded PGlite or real")]
    FIL[("Files: attachments and originals")]
  end
  FOLD["Client folder: clients/workspace/name"]
  BAI["AI that builds: Claude Code, Codex, Anthropic API"]
  RAI["AI that runs: model gateway"]
  OUT["Outside systems: ERP, mail, CRM, web APIs"]
  OWN --> WEB
  CLI --> WEB
  WEB --> API
  API --> BLD
  API --> ENG
  BLD --> FOLD
  BLD --> BAI
  API --> DB
  WRK --> ENG
  SCH --> API
  ENG --> DB
  ENG --> FIL
  ENG --> RAI
  ENG --> OUT
  FOLD --> ENG
```

Reading it: the console talks to the API; the builder writes a folder and may call an AI coding tool; the engine runs workflows from the folder, saves everything to the database, and calls models and outside systems only through the harness. In the built system all of the boxes in the "Server" group are one process (section 2).

## 2. The two ways to run it

There are two ways to run the same server code (`apps/console/src/app.ts`, `createConsoleApp`).

| | Browser version: `pnpm start` | Desktop app: `Code Hands AI.exe` |
| --- | --- | --- |
| Start | `pnpm start` runs `pnpm console:build` then `tsx apps/console/src/main.ts` | Double-click `C:\CodeHandsAI\Code Hands AI.exe`; tray icon; closing the window hides it |
| Address | `http://127.0.0.1:8788` (`PORT` to change) | A free port on `127.0.0.1` (the last one used is tried first), shown only inside its own window |
| Sign-in | Real sign-in page. First start creates `owner@codehands.local` with a generated password in `.data/console/first-login.txt` | No password page. The Electron shell makes a per-launch secret and trades it for a session (`apps/console/src/desktop.ts`) |
| Where code and folders go | `clients/<workspace>/<name>/` inside this repository | `<project>\clients\<workspace>\<name>\` inside a project folder you create or open (its own git repository) |
| Data (database, files, vault, settings) | `.data/console/` in the repository (ignored by git) | `%APPDATA%\Code Hands AI\data\` (per-project state in `projects\<key>\`) |
| Logs | The terminal | `%APPDATA%\Code Hands AI\logs\server.log` and `shell.log` |
| Entry file | `apps/console/src/main.ts` | `apps/desktop/src/main.ts` (shell) starting `apps/desktop/src/server-main.ts` (server) |


### What runs where on one machine

Everything below runs in **one Node process** (in the desktop app, a child of the Electron shell), started by `apps/console/src/main.ts` or `apps/desktop/src/server-main.ts`:

| Piece | How it runs | Details |
| --- | --- | --- |
| HTTP server | Hono on `127.0.0.1` only | The control API at `/v1`, the console's own routes at `/api`, the built web app (`apps/console/dist`), `GET /healthz` and `GET /readyz` |
| Database | Embedded Postgres (PGlite, WebAssembly) in the same process | Folder `<data>/platform/db`. A real Postgres is used instead when `DATABASE_URL` is set (no embedded server then) |
| Files | A folder | `<data>/platform/files` (attachments and originals, one sub-folder per tenant) |
| Worker | `worker.loop(300)` in the same process | Takes run jobs from the Postgres queue, polls every 300 ms when idle |
| Schedules | `quality.schedules.loop(15000)` | Checks every 15 seconds which cron or interval schedules are due and starts runs |
| Alert check | `setInterval` every 60 seconds | Evaluates every alert rule of every workspace |
| Mail poll | `startMailboxPolling`, every 60 seconds (`AP_MAIL_POLL_MS` under `pnpm start`) | Reads new Gmail messages for enabled email sources that have a stored sign-in, and starts runs |
| The window (desktop) | Electron `BrowserWindow` | Context isolation on, sandbox on, no node integration, navigation locked to the console |
| AI coding tools | Child processes, only when you press Send, Build it or Test | `claude` or `codex`, found on the `PATH` |

What is **not** started by `pnpm start` or the desktop app: the RabbitMQ consumer, an MCP server, and a real coding-agent runner. The code for each exists (sections 5 and 13) but no running process calls it. IMAP is polled nowhere, so email that arrives that way does not start a run on its own.

### The planes

The design splits the product into a **control plane** (UI, API, builder, registry: always ours) and a **data plane** (workers, triggers, the client's data: ours, the client's cloud, or a person's machine). The code is layered that way (the engine, queue and ingress only talk to the database and the ports; the control API is a separate Hono app over the same services), but the two planes are **not separate processes** and there is no narrow API between them. Today:

| Plane or mode | What exists | What does not |
| --- | --- | --- |
| Local, one person | Everything above in one process | |
| Hosted or client cloud | `docker-compose.yml`: `postgres`, a one-off `migrate`, `api` (`pnpm ops api`: the API, the console's web page and the timers; does not run runs), `worker` (`pnpm ops worker`, scalable), `ingress` (Caddy, TLS), `backup` (scheduled `pg_dump`). Same image, same commands for a client's own cloud. See section 12 | Building (Ask AI, client folders, Build it) is not available on a hosted stack. |
| Local runner ("Code Hands" in the design) | `LocalRunner` in `packages/adapters/src/runner`: runs a coding agent in a private `git clone --local`, returns a diff and test result; used by the `code-change` blueprint through the `code-runner` tool | Tested with a fake agent program only; no server wires a real one; the real `claude` and `codex` output formats were never parsed from real runs |

## 3. Repository map

### Top-level folders and files

| Path | What it holds | Kind |
| --- | --- | --- |
| `packages/` | The twelve libraries (below) | source |
| `apps/` | The five programs (below) | source |
| `blueprints/` | Five ready-made, tested workflows (`order-intake`, `invoice-matching`, `support-ticket-triage`, `lead-qualifying`, `document-intake`), the `code-change` folder that is not offered (section 16), plus `_kit.ts` (fake outside systems) and `index.ts` | source |
| `clients/` | Folders written by Ask AI, `clients/<workspace>/<name>/`. The checked-in example is `clients/demo-shop/northwind-supplies` | generated by the builder, then hand-owned; ignored by git here except the example |
| `workflows/` | Two proof workflows: `claim-check` (proves the extension checklists) and `order-intake-documents` (order intake that reads a PDF) | source |
| `fixtures/` | Synthetic documents for tests (`fixtures/documents`, `fixtures/emails-pdf`) | source |
| `tests/` | Cross-package tests (about 40 files); each package and app also has its own `test/` folder | source |
| `tools/` | Scripts: `check-layers.ts`, `blueprints.ts`, `console-walk.ts`, `console-walk-operate.ts`, `walk-server.ts`, `walk-operate.ts`, `make-walkthrough-script.ts` | source |
| `deploy/` | `Dockerfile`, `Caddyfile`, `backup.sh`, `backup-loop.sh`, `restore.sh`, `restore-test.sh`, `upgrade.sh`, `env/` (two env templates) | source |
| `docs/` | 24 documents (section 18 gives a reading order) | source |
| `.github/workflows/ci.yml` | CI: types, layer lint, tests, compose check, image build, real-Postgres smoke | source |
| `docker-compose.yml` | The hosted stack (section 12) | source |
| `.data/` | Runtime data of `pnpm start`, the walk scripts and `pnpm demo --keep` | generated, ignored by git |
| `apps/console/dist/` | The built web app | generated by `pnpm console:build`, ignored |
| `apps/desktop/.build/` | The packaged desktop app, about 320 MB | generated, ignored |
| `node_modules/`, `pnpm-lock.yaml` | Dependencies | generated, lock file committed |

### Packages (`packages/*`)

The layer rule (`tools/check-layers.ts`, table `ALLOWED`): a package may import only the packages listed. Apps may import everything.

| Package | May import | Holds |
| --- | --- | --- |
| `core` (`@ap/core`) | nothing | `defineComponent` types and `KIND_INFO` (`component.ts`), the workflow format and IR (`ir.ts`), event types (`events.ts`), paths and template rendering (`paths.ts`), typed errors (`errors.ts`), ids |
| `ports` (`@ap/ports`) | core | Interfaces only: `Database`, `Http`, `Queue`, `Model`, `ModelProvider`, `Documents`, `Vault`, `PromptStore`, `Clock`, `ComponentContext`, mail (`index.ts`, `documents.ts`, `mail.ts`) |
| `runtime` (`@ap/runtime`) | core, ports | The only package that imports LangGraph: compiler (`compile.ts`, `typecheck.ts`), graph (`graph.ts`), harness (`harness.ts`), engine (`engine.ts`), recorder (`recorder.ts`), checkpointer (`checkpointer.ts`), call recording and replay (`calls.ts`) |
| `adapters` (`@ap/adapters`) | core, ports | Real implementations: Postgres via `pg` and PGlite and the migrations (`postgres/`), HTTP (`http/`), model gateway and providers (`models/`), queue (`queue.ts`), vault (`vault.ts`), SMTP mail client (`mail.ts`), local-folder and memory storage (`storage/`), local coding-agent runner (`runner/`), fakes for mailbox and broker (`ingress/fakes.ts`) |
| `services` (`@ap/services`) | core, ports | Logic over the database: prompts, memory, deployments, runs and worker, ingress, connections, budgets, policy, monitoring, test sets, retention, client view, accounts (`accounts/`) |
| `components` (`@ap/components`) | core, ports | The box library: `triggers/`, `agents/`, `routes/`, `decisions/`, `code/`, `actions/`, `reviews/`, `flow/`, `tools/`, plus `long-run/`, `demo/` (fake ERP and fake model) |
| `quality` (`@ap/quality`) | core, ports, services | Judges, prompt proposals, failure clusters, alerts, schedules, cron, cost dashboards, its own migrations |
| `connectors` (`@ap/connectors`) | core, ports | REST, SQL, Gmail, IMAP, SMTP, HubSpot, Odoo, Business Central, MCP in and out, signed review links and Slack buttons |
| `documents` (`@ap/documents`) | core, ports, connectors | Document readers (Docling, pdf.js, mammoth, exceljs), page and field-link storage, document tools |
| `blueprints` (`@ap/blueprints`) | core, ports | The blueprint registry: load, search, closest match |
| `builder` (`@ap/builder`) | not covered by the lint | Interview state machine, spec, generators, client folder writer, Build it, canvas edits, desktop projects (`project/`) |
| `ai-providers` (`@ap/ai-providers`) | not covered by the lint | The three "Ask with" providers, readiness checks, settings file |

### Apps (`apps/*`)

| App | What it is | Entry |
| --- | --- | --- |
| `control-api` | The Hono API (`app.ts`), the guard (`auth.ts`) and the table of who may call what (`permissions.ts`), `createPlatform` that wires every layer together (`platform.ts`), quality routes, account routes, review-channel routes, demo seed | `apps/control-api/src/index.ts` |
| `console` | The local server (`src/`) and the React web app (`web/src/`, built to `dist/`): routes for Ask AI, client folders, builds, deploy, test runs, projects, vault | `apps/console/src/main.ts` |
| `desktop` | Electron shell, packaging scripts and a verification script | `apps/desktop/src/main.ts` |
| `web` | The console and the engine in one browser tab: a worker, stand-ins for Node's modules | `apps/web/page/main.ts` |
| `cli` | `pnpm demo`, `pnpm api` (`main.ts`) and `pnpm ops` (`ops.ts`: `migrate`, `api`, `worker`, `create-owner`, `reset-link`, `outbox`, `backup`, `restore`, `export-workflow`, `import-workflow`) | `apps/cli/src/main.ts`, `apps/cli/src/ops.ts` |
| `mcp` | Code Hands AI as an MCP server for outside agents (`pnpm mcp`) | `apps/mcp/src/main.ts` |

### Where to go and check

| Question | Answer |
| --- | --- |
| Where is the prompt text? | First version: `clients/<workspace>/<name>/prompts/<key>.md`. Live text: table `prompt_versions` (labels in `prompt_labels`). On screen: Workflows, open the workflow, click a box, **Prompt** tab. The exact text one run sent: Runs, open the run, open the box, **Prompt** tab (`GET /api/runs/:id/prompts`) |
| Where did my generated files go? | `clients/<workspace>/<name>/` in the repository (browser version) or `<project>\clients\<workspace>\<name>\` (desktop). The Generate answer names the folder; the client folder page lists the files. `.jiffy/manifest.json` there holds hashes so a re-generate keeps your hand edits |
| Where is AI-written code? | `clients/<workspace>/<name>/components/<folder>/<box>/component.ts`, only after you press Accept. Until then it is in a working copy (next row) |
| Where is the Build it working copy and its record? | `.data/console/tenants/<workspace>/sandboxes/<client>-<id>/` (copy, deleted on Accept or Reject) and `.data/console/tenants/<workspace>/builds/<id>.json` (record). In the desktop app they sit under `%APPDATA%\Code Hands AI\data\projects\<key>\tenants\<workspace>\` |
| Where are interviews? | `.data/console/interviews/<id>.json` (desktop: `data\projects\<key>\interviews\`) |
| Where are the run events? | Table `events` (one row per event, `seq` per run). Screen: Runs, open a run, **Events**. API: `GET /v1/runs/:id/events`, live `GET /v1/runs/:id/stream` |
| Where are per-box inputs and outputs? | Table `node_runs` (input, output, exit, tries, tokens, cost, model, prompt versions). Screen: Runs, open a run, click a box |
| Where are secrets? | Server environment variables, the encrypted connector vault (vault.enc.json, also Slack addresses of alert rules) and the encrypted AI vault for Anthropic, DeepSeek, OpenAI and compatible APIs (ai-keys.enc.json). An Anthropic key an older version left in settings.json is moved there at start. The local AI vault uses ai-keys.key or JIFFY_VAULT_KEY. |
| Where are logs? | Browser version: the terminal. Desktop: `%APPDATA%\Code Hands AI\logs\server.log`, `shell.log`. Hosted: container logs. Server events are one JSON line each on stderr; there is no tracing (section 9) |
| Where is the cost recorded? | Per call: `call.model` events (`costUsd`, tokens). Per box visit: `node_runs.cost_usd`. Per run: `runs.cost_usd`. Per box and hour: `rollups_hourly`. Per tenant and day: `usage_daily`. Screens: Cost, Runs, Models (section 11) |
| Which code and prompts did a run use? | `runs.bundle_id`, then table `bundles` (`ir`, `tuning`, `code_ref`, `code`). Screen: Runs, open a run, the deployment link; Deployments, **What changed** |
| Who changed what? | Table `audit_log` (`GET /v1/audit`) for prompts, labels, bundles, memories, budgets, purge, MCP calls; table `account_events` (`GET /v1/account-events`) for sign-ins and people |
| What is waiting for a person? | Table `reviews` (`status = 'asked'`); screen Review queue; Home |
| What is in the queue? | Table `queue_messages`; `GET /v1/queue` |
| Is the server healthy and migrated? | `GET /healthz`, `GET /readyz`; `pnpm ops migrate --status`; table `schema_migrations` |
| Where is the database and its files? | `.data/console/platform/db` and `.data/console/platform/files` (desktop: `%APPDATA%\Code Hands AI\data\platform\`) |
| Where are test cases and scores? | Tables `test_cases`, `test_results`, column `bundles.test_score`; screen Tests |
| Where are the first-login password and the generated owner? | `.data/console/first-login.txt` (browser version only; deleted when you change the password) |

Database size: a fresh database has 78 tables in the `public` schema (two of them migration bookkeeping), 61 of which have row-level security policies (counted by script on a fresh database). Migrations are in `packages/adapters/src/postgres/migrations.ts` (ids 1 to 49, with gaps), `migrations-accounts.ts` (100, 101, 103), `packages/quality/src/migrations.ts`, `packages/connectors/src/migrations.ts` (300) and `packages/documents/src/store.ts`; one call, `migrateAll` in `apps/control-api/src/platform.ts`, applies all of them.

## 4. The life of a workflow: when and where code is created

The short version: **no code is written by AI until you press Build it, and then only for boxes that no library component covers.** Everything before that is a conversation producing a JSON document (the spec) and fixed generators that turn the spec into files. Everything after is deterministic: compile, deploy, run.

### The path, step by step

| # | Step | Who does the work | AI? | Where it happens and what it writes | Model calls |
| --- | --- | --- | --- | --- | --- |
| 1 | Pick a workspace (client), or in the desktop app a project | Fixed code | No | A workspace is a row in `tenants`. A desktop **New project** makes the folder, runs `git init` (branch `main`), writes `.gitignore`, `README.md`, `CLAUDE.md`, `tsconfig.json`, `jiffy.project.json`, `clients/`, a vendored copy of the component contract and `zod` in `.jiffy/sdk/`, and makes the first commit under your own git identity (`packages/builder/src/project/scaffold.ts`) | 0 |
| 2 | Describe the process, press Start in Ask AI (`POST /api/interviews`) | Fixed code, then the model | Yes, after a free text search | The closest **blueprint** is found by text ranking (`BlueprintRegistry.closest`, no AI) and becomes the starting spec, so the canvas is already a working workflow. Then the first interview turn goes to the provider you chose under **Ask with** | 1 |
| 3 | Answer questions (`POST /api/interviews/:id/turn`) | The model proposes, code checks | Yes | State is saved in `interviews/<id>.json` after every turn (`packages/builder/src/interview.ts`). The model must answer one JSON object: `say`, `spec_patch`, `checklist`, `questions`, `ready`. Code validates the patch, removes repeated questions and decides whether a topic really counts as known. The canvas is redrawn from the spec by code after each turn | 1 per turn, 2 if the reply was not usable |
| 3b | What changed, and locked boxes | Fixed code | No | Every builder message carries the list of what its turn changed in the spec (boxes and the fields that changed, arrows, trigger, test cases, shapes, connections, facts; `diffSpecs` in `packages/builder/src/spec-diff.ts`). A **locked** box cannot be changed, removed or rewired by the model: its part of the patch is dropped and the message names it (`holdLocked`), and the prompt lists the locked boxes. A box whose code is built is locked until the owner unlocks it (`PUT /api/interviews/:id/lock`). Before Generate, `GET /api/interviews/:id/changes` lists what changed since the last Generate, the files Generate would write or keep, and built boxes whose contract changed | 0 |
| 4 | The saved spec | Data | | `spec.json` content: trigger, steps (kind, label, library component or none, config, input mapping, contract fields, exits, prompt, connection), edges, shapes, connections, tests, facts (`packages/builder/src/spec.ts`) | 0 |
| 5 | **Write the workflow** (`POST /api/interviews/:id/generate`) | **Fixed generators** | **No** | `generateClientFiles` renders the files from the spec and `writeClientFiles` writes them (list below). Same spec, same files (golden-file tests in `packages/builder/test/golden`). Blocked only when there are no steps or no trigger; topics not discussed become "open points" in the README | 0 |
| 5b | Rebuild check (`GET /api/clients/:name/rebuild-check`, `pnpm rebuild:check`) | Fixed code | No | Generate saves its inputs besides `spec.json` (README open points, the blueprint) and a hash of every file in `.jiffy/rebuild.json`. The check makes every file again from `spec.json` and those inputs and lists any that would come out different, so a change to the generator, the library or a hand-edited `spec.json` shows up file by file. Generate uses only the platform's own components (library and blueprints), so accepting a Build never changes what the same spec makes (`packages/builder/src/rebuild.ts`) | 0 |
| 5c | Frozen accepted code (`.jiffy/frozen.json`) | Fixed code | No | Build accept records a hash of each accepted component's `contract.ts`, `tests/cases.yaml` and `component.ts`; the Code tab's Save updates the code's hash. Generate refuses (409) to rewrite the contract or cases of a box whose code is built unless the request names that box in `rebuild`; it then marks the box "needs a new build" until a new Build is accepted. The rebuild check reports accepted files changed outside the console (`frozenDrift`, `packages/builder/src/freeze.ts`) | 0 |
| 5d | Real test cases of a box (`components/<box>/tests/recorded.yaml`) | Fixed code | No | On the Run screen, a box whose code is in the client folder can keep what it got and gave in that run as a test case (`POST /api/runs/:id/boxes/:node/case`): the input, its settings in that run, the output, and the model and tool answers of the try that worked. Database and web calls cannot be given back, so such a case is reported "not run". The same input is kept once. Generate never writes the file and a Build may not change it (`diffSandbox`); every Build, Code tab Save and `POST /api/clients/:name/boxes/:box/cases/run` runs these cases and says what the code gives now against what it gave in the run. `ignore` lists fields that change every run (`packages/builder/src/box-cases.ts`) | 0 |
| 6 | Compile check (`POST /api/clients/:name/check`) | Fixed code | No | The same compiler the engine uses runs over `workflow.yaml`; every mapping is type-checked against the box contracts; errors name the box by its label with a hint. **Ask the builder to fix this** sends the errors back as another interview turn | 0 (1 if you press the fix button) |
| 7 | "Needs code" boxes | Fixed code | No | A box whose `use` names a component that is not in the registry is listed as needing code. A box that uses a library component (for example `agents/read-order`, `reviews/person`) needs none | 0 |
| 8 | **Build it** (`POST /api/clients/:name/builds`) | The chosen provider | **Yes** | Details below. Adds test cases to each box, then writes `component.ts` for each needing-code box, in a working copy | 1 per box for test cases, 1 run for all boxes, up to 3 more runs to repair |
| 9 | Accept or Reject (`POST /api/builds/:id/accept`, `.../reject`) | You | No | Accept copies the allowed files into the client folder and deletes the working copy. A build with a failed check needs a written reason. Reject deletes it. **Nothing is committed or pushed** | 0 |
| 10 | Edit by hand (Code tab, canvas) | You | No | The Code tab saves one client component file to disk (`PUT /api/components/source`) and type-checks and tests it in a throwaway copy. The canvas editor adds a box, connects, disconnects or deletes a box by editing `workflow.yaml` (`POST /api/clients/:name/edit`; `packages/builder/src/edit.ts`). Library code is read-only | 0 |
| 11 | Commit and push (desktop projects only) | You | No | **Commit these changes** commits only the files you pick, with a message you edit (`POST /api/projects/current/commit`). **Create a private GitHub repo and push** runs `gh repo create ... --push` after a confirm dialog naming the account, repo and visibility. **Push** is a separate button. See "The git side" below | 0 |
| 12 | **Deploy as draft** (`POST /api/clients/:name/deploy`) | Fixed code | No | Checks the folder, takes each `prompts/*.md` that changed since it was last taken (a screen edit is never replaced by an unchanged file; when both changed it writes nothing and asks which to keep), gives a blueprint-based folder its stand-in systems (fake databases and web services that live in the server), copies stand-in connections to staging, creates a **bundle** and points the `draft` label at it. A real system never gets an automatic staging copy | 0 |
| 13 | **Run a test** (`POST /api/workflows/:name/test-run`) | The engine | Only if the boxes call a model | Runs the draft on a sample (from the folder's `tests/cases.yaml`, the blueprint's cases, or a made-up one) on the `draft` label, which uses the **staging** connections. The result is shown in words: finished, waiting for a person, failed (box and cause) or refused (budget, input, rule, missing connection). Times out after a minute | 1 or more per model box (section 11) |
| 13b | Repeat score (`GET /api/runs/:id/repeat-score?last=5`) | Fixed code | No | Under a test's result, this test and up to four earlier tests with the same input, deployment and label (matched as the previous-test comparison matches them) are compared from their records; no run is started, **Run it again** adds one. It says how many ended the same way (status and where), took the same path, and, box by box, gave the same answer, leaving out the run's own id and timestamps. A box that differed gets a cause: an earlier box gave it something else, an outside system answered differently (a new order number each time, which is expected), the model answered differently, or its own code did. **Repeatable** means every run ended and travelled the same way and no box differed because of the model or its code (`apps/console/src/repeat.ts`) | 0 |
| 14 | Move the bundle to staging or live | You (owner for live) | No | Deployments screen (`POST /v1/workflows/:name/labels`). Only an agency owner can set `live` or roll back | 0 |
| 15 | Real runs | The engine | Only in model boxes | Started by a webhook, the API, a schedule, a person (console, MCP). Each is recorded (sections 5, 6, 9) | per box |

### Which files are made by the fixed generators

Into `clients/<workspace>/<name>/` (or the desktop project), all by `generateClientFiles` (`packages/builder/src/generate.ts`):

| File | What it is |
| --- | --- |
| `workflow.yaml` | Boxes, arrows and input mappings. Library components are used where the contract fits; the rest point at a new component name and are marked "needs code" |
| `schemas/<Shape>.ts`, `schemas/index.ts` | Shared data shapes as Zod |
| `components/<folder>/<box>/contract.ts` | For each box that needs code: Zod `config`, `input` and `output` |
| `components/<folder>/<box>/README.md` | What the box receives and returns, its exits, prompt key and the rules for its code |
| `components/<folder>/<box>/tests/cases.yaml` | Test cases for that box |
| `tests/cases.yaml` | Workflow-level sample cases. From a blueprint: the blueprint's cases, with its `fixtures/` copied. Otherwise the one real example the owner gave, or a case marked "Made up sample" |
| `prompts/<key>.md` | First version of each prompt (the text comes from the spec, so the model wrote the words and the generator wrote the file) |
| `connections.yaml` | Connection names and kinds only. No secret is ever written |
| `README.md` | Boxes, connections, volumes, failure handling and open points |
| `spec.json` | What the interview learned. Everything above is generated from it |
| `blueprint.json` | Which blueprint the interview started from, when there was one |
| `.jiffy/manifest.json` | A hash of every generated file. Regenerating overwrites a file only if it still matches what was written last time; a file you edited is kept and listed |

`component.ts` is **never** produced by a generator. It appears only through Build it or your own hands.

### Build it, exactly

`BuildManager` in `packages/builder/src/build.ts`.

1. **A working copy** of the client folder is made at `.data/console/tenants/<workspace>/sandboxes/<client>-<id>/` (without `node_modules` and `.jiffy`). It gets `BUILD_TASK.md` (the contracts and rules), a `tsconfig.json`, and `reference/` with the nearest library components (same kind first, then shared words) as style examples.
2. **Extra test cases first.** The provider is asked once per box for normal, edge and bad input cases (`packages/builder/src/ai-cases.ts`). They are added to the box's `tests/cases.yaml` marked `writtenBy: AI`; the cases already there are not changed, the code must pass them, and accepted code keeps them. Then **one provider run** covers every needing-code box. The provider is whatever you picked under **Ask with**:
   - Claude Code CLI: `claude -p --output-format json --no-session-persistence [--model M] --tools Read,Write,Edit,Glob,Grep --permission-mode acceptEdits`, working folder = the copy, prompt on stdin, 15 minute limit. No shell tool, so it cannot run commands. It runs **without** `ANTHROPIC_API_KEY` by default, so it bills your Claude subscription (`packages/ai-providers/src/registry.ts`).
   - Codex CLI: `codex exec --skip-git-repo-check --ephemeral --json -s workspace-write -C <copy> -o <file> [-m M] -`.
   - Anthropic API key: one Messages API request (`max_tokens` 8192) that must answer a JSON object of files; Code Hands AI writes them, refusing any path outside the copy. It cannot open `reference/` itself.
3. **Checks** (`runComponentCases`, `typeCheck`, `diffSandbox`): the changed files are listed, and anything outside `components/<box>/` of the requested boxes is flagged and will not be accepted; `tsc` runs in the copy; **Code rules** (`code-rules.ts`) reads the code and fails imports, network, file or environment access a component may not have; each component that passes is loaded and its `tests/cases.yaml` cases run with a stub context (a case written as a sentence only checks the contract; a case that needs a model or connection is reported "not run", shown as not tested).
4. **Repair.** When a check fails, the same provider gets the failing lines and the current files in the same copy and everything is checked again: 2 extra attempts unless changed (0 to 3). Changing or removing a test case fails the build. Every attempt and its checks stay on the build record (`attempts`).
5. You see the summary, the attempts, the checks, what stays untested, the tokens and cost (or that the cost is unknown) and a diff, then **Accept** or **Reject**. A failed check needs a reason ("Accept anyway"), kept on the record as `override`. Accept is refused when a file it would write changed in the client folder since the build started, and never copies files outside the boxes. After Accept the component is loaded into the running platform (`loadClientComponents`) and the workflow compiles with no box missing.

Important honest limits, from the code: the "sandbox" is a copy of the folder plus the provider's own tool limits, not an operating-system sandbox. The checks run the new `component.ts` **before you have read the diff**, in a process of its own without the server's files and environment, but with the network (section 10). Code that breaks a code rule is not loaded, but the rules are **not a security boundary**: code written to hide what it does can pass. Tokens and cost are stored per attempt and per build as the provider reports them (Claude Code reports both; Codex and the API providers report tokens only, so their cost shows as unknown). `pnpm build:eval` runs Build it on three fixed specs to measure it (`docs/builder.md`); it has only run with prepared answers.

### Where the library code comes from

The shared library (`packages/components/src`) is ordinary source in this repository. It is written and reviewed through git by developers and coding agents working on the repo, not by the console. A client's own components are the only code the console creates.

### The git side

| Action | Browser version (`pnpm start`) | Desktop app |
| --- | --- | --- |
| Project scaffold | none (`clients/` is ignored by git here, apart from the sample) | made at New project, with `git init` and a first commit |
| Commit | You keep `clients/` in a private repository of your own. Code Hands AI never commits | **Commit these changes** (`gitCommit` in `packages/builder/src/project/git.ts`) commits only the files you tick, under `user.name` and `user.email` (it asks and saves them in that repository only if unset). No co-author line, no tool credit |
| Push | You | **Push** runs `git push -u origin <branch>`, a separate click |
| Create the GitHub repo | You | **Create a private GitHub repo and push** uses the `gh` CLI you already signed in with, after a dialog that names the account, repository and visibility and needs a tick |
| Not built | Fetch, pull, branches, merging and pull requests from the console | The same. The `code-change` blueprint has a pull-request **box** (`actions/open-pull-request`) but it was only run against a fake code host |

## 5. The engine

### The workflow file and its IR

`workflow.yaml` is parsed by `packages/core/src/ir.ts` into a checked model called the **IR** (`WorkflowIR`). Nothing else reads the YAML: the compiler, the console canvas and the builder all work on the IR. Example (`blueprints/order-intake/workflow.yaml`, shortened):

```yaml
workflow: order-intake
nodes:
  email:     { use: triggers/email, config: { mailbox: orders } }
  kind:      { use: routes/classify, config: { prompt: route.kind, model: fake-fast, classes: [order, inquiry, other] },
               in: { subject: $.trigger.subject, body: $.trigger.body } }
  each_file: { use: flow/for-each, over: $.trigger.attachments }
  read:      { use: agents/read-order, config: { model: fake-reader, tries: 3 }, in: { text: $.nodes.text.text } }
  safe:      { use: decisions/checks, config: { checks: [all products found, total under 10000] }, in: { verified: $.nodes.verify } }
  desk:      { use: reviews/person, in: { data: $.nodes.verify } }
  create:    { use: actions/erp-create-order, in: { order: { first: [$.nodes.desk.data, $.nodes.verify] } } }
edges:
  - email -> kind
  - kind.order -> each_file
  - safe.yes -> create
  - safe.no -> desk
  - desk.approved -> create
```

The arrows say **order and branching**; the `in:` mapping says **data**. Paths: `$.trigger.x`, `$.nodes.<box>.x`, `$.item` and `$.index` (inside a for-each), `$.run.id`; `{ first: [path, path] }` takes the first that exists; anything else is a literal (a literal may not contain a path).

### Components and contracts

A component (`defineComponent`, `packages/core/src/component.ts`) has a `kind`, a `name` (`<folder>/<name>`), a Zod `config`, `input` and `output` (the **contract**), optional `ports` (named **exits**, which the database and events call `port`), and the allow-lists `tools`, `connections` and `prompts`. The kinds are in `KIND_INFO`: `trigger`, `agent`, `long-agent`, `route`, `decision`, `for-each`, `wait`, `code`, `review`, `action`. `KIND_INFO` also sets the default number of tries (agents 2, everything else 1) and whether the kind writes outside (`action` only), which turns on policy rules and replay stand-ins.

The library today (`packages/components/src/index.ts`): `triggers/email`, `triggers/document`, `routes/classify`, `agents/read-order`, `agents/read-file`, `agents/long-run`, `decisions/checks`, `decisions/rules`, `decisions/fact-check`, `code/attachment-text`, `code/verify-erp`, `code/call-tool`, `code/link-fields`, `reviews/person`, `actions/erp-create-order`, `actions/send-email`, `actions/http-request`, `flow/for-each`, `flow/wait`, `flow/run-workflow`. Each blueprint adds its own (for example `agents/read-invoice`, `actions/post-bill`, `code/run-coding-job`). Tools (callable through `ctx.tools.call`): `convert-to-text`, `search-memory`, the document tools, and `code-runner` when wired.

### Ports, adapters and the layer rules

A **port** is an interface the core depends on (`packages/ports/src/index.ts`); an **adapter** is a real implementation (`packages/adapters/src`). A component never opens a database, a URL or a secret; it asks `ctx` for a **named connection**. `pnpm lint:layers` (`tools/check-layers.ts`) enforces two rules: a package may import only the packages in its row of section 3, and a component never imports another component (static imports, `import()`, `require()` and relative paths into other packages are all checked). It prints `layers ok` today. It does not cover `builder`, `ai-providers` or the apps.

### The compiler and LangGraph

`compileWorkflow` (`packages/runtime/src/compile.ts`, `typecheck.ts`) reports every problem at once: unknown component, unknown setting, bad `tries`, `timeout`, `on_fail`, `retry_for` or `retry_every`, reserved box ids (`request`, `trigger`, `run`, `nodes`, `ports`, `visits`, `each`, `item`, `index`), not exactly one trigger, an edge to a box or exit that does not exist, an exit wired twice, a for-each with no body, a for-each nested in another, a box read from outside its loop, and every mapping checked against JSON Schema (type, optional, enum, nested, list items). `buildGraph` (`graph.ts`) then makes a LangGraph `StateGraph`. Only `packages/runtime` imports LangGraph, so it could be replaced later without touching components.

### State and mappings

The **run state** (`RunState` in `graph.ts`) has these channels: `request` (the trigger payload), `trigger`, `run`, `nodes` (each box's output by id), `ports` (the exit each box took), `visits`, `each` (for-each cursors), `item`, `index`. LangGraph saves it as a **checkpoint** after every box. The run's final output is `{ nodes }`; boxes inside a for-each land in `nodes.<for-each>.items[i].nodes`.

### Routes, decisions and loops

A route, decision or review returns `exit('name', output)`; a conditional edge sends the run along the arrow named `box.exit`. Loops are ordinary arrows that go back; a box that is not inside a for-each may run at most `max_visits` times (default 10) or the run fails with `LoopExceeded`. **For each** runs its body **one item at a time** (a cursor loop, `graph.ts`), is not allowed to nest, and a review inside the body works with plain checkpoints. With `parallel` (2 to 8) one graph step takes that many items through the body at once; `compile.ts` refuses it for a body with a review, a long-running agent, an Action, a cycle or `retry_for`.

### Review pauses and resume

A review box calls `ctx.askHuman`, which (`harness.ts`, `askHuman`) inserts a row into `reviews`, writes `review.asked`, then calls LangGraph `interrupt()`. The engine sees the interrupt, sets the run `waiting`, writes `run.waiting` and the worker lets go: nothing holds memory while a person thinks for days. `answerReview` (`packages/services/src/runs.ts`) marks the review answered with a conditional update (so two people answering at once give one winner), then enqueues a `resume` job with the dedupe key `resume:<reviewId>`. A worker picks it up and calls `engine.process(..., answer)`, which runs `graph.invoke(new Command({ resume: answer }))`. The paused box starts again from its first line and `interrupt()` now returns the answer, which is why the code before it writes events with a **key** (stored once however often written). A change made by the person is stored in `feedback` and as a `review.changed` event. With `due_in` the timer (`waits.ts`, `expire`) first names somebody else and gives the same time again, then marks the review `expired` in one transaction with its wait and enqueues a `wake`; the answer and the deadline both update the row only while it is `asked`, so one of them wins. With `need: 2` each yes is a row in `review_votes`, written and counted while the review row is locked, and the answer is the one that the last vote makes. The pause survives a restart: proven by closing and reopening the database in `tests/phase0.test.ts`.

### Checkpoints

`DbCheckpointSaver` (`packages/runtime/src/checkpointer.ts`) is a LangGraph `MemorySaver` that loads a run's thread from the tables `checkpoints` and `checkpoint_writes` on first use and writes every change through. A run keeps its last two checkpoints, and none once it is over. It works on any `Database` (embedded or real Postgres) because the official Postgres saver needs a `pg` connection that embedded PGlite cannot give (`docs/spikes.md`).

### Retries: two levels that must not be confused

| | Box retries | Step retries |
| --- | --- | --- |
| Who | The harness, inside one step | The worker and queue, around the whole run step |
| When | The component throws or returns a wrong shape | The process crashed, a database error, a timeout of the whole step |
| How | Runs the box again up to `tries` times (agents 2, others 1, or the box's `tries` setting) and passes the error text in as `ctx.feedback`, which components add to the prompt | The queue message is tried up to five times, waiting longer each time (5 seconds to 5 minutes); a worker that is still alive sends a heartbeat every 30 s; a message whose worker died is reclaimed after 5 minutes; when attempts run out the run is marked failed |
| Not retried | Fatal errors: invalid input, policy block, budget exceeded, loop limit, a replay miss, a connection or tool the box may not use | |

Step retries are only safe because of **idempotency**: every box gets `ctx.idempotencyKey = hash(run, box, visit)`, which an Action must pass to the outside system (a convention stated in `docs/blueprints.md` and followed by the blueprint actions, not enforced by code); ingress dedupes by a key per source; events and review rows carry keys so a repeated write is stored once; `node_runs` is an upsert. An unfinished box that was cut off repeats with the same key after a crash (proven in `tests/harness.test.ts`). A box that times out is told to stop, and its late calls are refused; a database query that is already running is not cancelled (`docs/review.md`, N-03).

### The queue

`PgQueue` (`packages/adapters/src/queue.ts`) is a table, `queue_messages`, claimed with `FOR UPDATE SKIP LOCKED`: several workers never take the same message. A worker takes several (`AP_WORKER_CONCURRENCY`, 4), at most 4 messages per tenant are active at once, and the tenant with the fewest in hand is served first; messages of one run never run at the same time; a dedupe key makes a repeat harmless. It was chosen over pg-boss because pg-boss needs several `pg` connections that embedded PGlite cannot give; pg-boss remains the intended production library behind the same `Queue` port (not written).

### Ingress and triggers

`IngressService` (`packages/services/src/ingress.ts`) turns something outside into a run request: tenant, workflow, **dedupe key**, payload (attachments go to object storage first, and the payload holds a reference). A repeated key returns the first run.

| Source | Entry | Dedupe key | Live in a running server? |
| --- | --- | --- | --- |
| Webhook | `POST /v1/ingress/:source` | `Idempotency-Key` or `X-Request-Id` header, else a hash of the body | Yes |
| API call, console test run, MCP `jiffy_start_run` | `POST /v1/workflows/:name/runs`, `ingress.api` | `requestId` or `Idempotency-Key` | Yes |
| Schedule | the schedules loop through the same path | `sched:<schedule id>:<scheduled time>` | Yes |
| Email | `pollMailbox(tenant, source, mailbox)` | the `Message-ID` header | Gmail: every process that runs the timers polls enabled email sources. IMAP: no running process calls it |
| RabbitMQ | `consume(tenant, source, broker, queue)` | the queue message id | Fake broker only |

### Schedules

A schedule (`packages/quality/src/schedules.ts`, `cron.ts`) is a five-field cron expression or an interval, per workflow, with an input, a time zone (IANA), a pause switch and a **missed-run policy**: `skip`, `run_one` (default) or `catch_up` (newest `maxCatchUp`, default 10). Two workers ticking together produce one run (compare-and-set on the next time plus the dedupe key). The loop runs every 15 seconds in `pnpm start`, the desktop app and `pnpm api`. It also runs in `pnpm ops api`, so the Docker stack fires schedules; `pnpm ops worker` does not run it.

### Long-running agents

`agents/long-run` (kind `long-agent`, `packages/components/src/long-run`) is for tasks of many steps. It writes a plan, works one step at a time with a check per step, writes a checkpoint file per finished step plus `progress.log` and `HANDOFF.md` under `<tenant>/longrun/<run>/<box>/` in object storage, can hand work to sub-agents with a fresh context, compacts old progress, and stops cleanly on budgets (turns, cost, tokens, seconds, no progress). A fresh worker continues from the saved state. Tested with scripted models (`tests/long-run.test.ts`, 27 tests). Not built: parallel steps, a UI for the plan and log. Details: `docs/long-running.md`.

### Budgets and policy

Per run (a workflow's row, else the workspace default) and per workspace per UTC day (`packages/services/src/budgets.ts`): cost, tokens, steps, seconds. The run limits are checked after every outside call and every box; the daily limit is checked before every model call. A breach writes `budget.exceeded`, fails the run, and (daily) writes `audit_log`. The **policy engine** (`policy.ts`) has one rule shape: compare a number in an Action's input (`gt`, `lt`, `equals`) and then `block` or require `review` (allowed only when a person approved exactly this data, for the same item, in this run). The demo seed has one: orders over 10,000 need a person.

## 6. The harness around every box

`Harness.runBox` in `packages/runtime/src/harness.ts` wraps every component call in the same steps. Components do none of this.

1. **Resolve.** Look the component up in the registry (`no_component` if missing). Build the box's config from the workflow's `config`, overlaid with the bundle's per-box tuning (`tuning.nodeConfig`), and parse it against the component's Zod config. `tries`, `timeout` (default 120 s), `on_fail` (`stop` or `skip`), `retry_for` and `retry_every` (durations: `30s`, `10m`, `2h`, `1d`) work on every box.
2. **Announce.** Write `node.started` and upsert a `node_runs` row with status `running`; count one step against the run's step budget.
3. **Check input.** Map the box's `in:` paths against the run state and validate with the component's input schema. A mismatch fails the box at once (`InputError`, not retried).
4. **Policy.** For an action, evaluate the workspace's policy rules.
5. **Build the context** (`ctx`), per attempt: `ctx.prompt(key, vars)` resolves a prompt (section 7); `ctx.model.generate` first checks the workspace's daily budget, then goes through the **call broker**; `ctx.tools.call` allows only the tools the component declares; `ctx.connections.database/http` allows only the connection names the component declares (`config.<key>` means "the name in this box's config"), wraps the connection so every call is recorded, and in replay never touches the real thing; `ctx.documents` is scoped to the tenant's own folder; `ctx.askHuman` pauses; `ctx.feedback`, `ctx.attempt`, `ctx.idempotencyKey`, `ctx.dryRun`, `ctx.customer`.
6. **Run** the component with a timeout.
7. **Check output.** The exit must be one the component declared; the output must match the output schema, or the harness raises a retry with the exact complaint as feedback.
8. **Retry with feedback** up to `tries`, writing `node.retried` each time. With `retry_for`, a box whose tries all failed gets another round after `retry_every` (default a tenth of `retry_for`, 5 s to 5 min), until `retry_for` has passed since the box first started (`node.retry_scheduled`). A wait up to 10 s happens in place. A longer one ends the pass: the `node_runs` row says `retrying`, the run goes back to `queued` (`run.retry_scheduled`), the worker puts a start on the queue for that time, and the next pass continues from the checkpoint with the tries still counting. A worker that dies is covered both ways: if it dies after the pass but before the queue hears back, the message comes back to another worker, the box sees its time has not come and asks for the same time again (no early try, and the dedupe key `retry:<run>:<time>` keeps one start); if it dies in the middle of a round, the next pass finds the box `running` and keeps its tries and its `retry_for` window instead of starting a new one. The idempotency key is made from the run, box and visit, so it is the same on every try and every pass, and an outside system sees one write. A replay never waits.
9. **Record.** On success: `node.finished` with `visit`, exit (`port`), `output`, `ms`, `attempts` and the prompts used; the `node_runs` row with input, output, exit, tries, tokens, cost and model (summed from this visit's `call.*` events). On failure: `node.failed` and a failed row; then `on_fail: skip` continues with a null output, otherwise the run fails with "box failed after N tries" ("... over 10m (retry_for)" when it kept trying).

**The call broker** (`packages/runtime/src/calls.ts`) records every outside call as `call.model`, `call.tool`, `call.connection` or `call.http` with `name`, `inputHash`, `input`, `output`, `ms`, `costUsd`, `tokensIn`, `tokensOut`, `attempt`, `visit`, `replayed` and `noop`. It also adds cost and tokens to the **run tracker**, which checks the run budget after every call.

**What is recorded in total:** the append-only `events` table (sections 9), `node_runs` per box visit, the full input and output of every outside call inside the events, the prompt text and version ids that went into each box, the review row and any correction, and the run row with status, bundle, trigger, customer, cost, tokens and steps. Recording is on by default for everything; redaction per client is not built, so inputs and outputs (which can hold a customer's data) are stored in full until the retention purge removes them.

## 7. Prompt handling

### Where prompts are written, stored and versioned

| Stage | Where | Notes |
| --- | --- | --- |
| Seed text | `clients/<workspace>/<name>/prompts/<key>.md` (blueprints: `blueprints/<name>/prompts/<key>.md`; the demo's: `defaultPrompts` in `packages/components/src/demo/fake-model.ts`; the long-run agent's: `packages/components/src/long-run/prompts.ts`) | The interview's model writes the words, the generator writes the file. A key looks like `read-order.main`. Placeholders are `{{name}}` or `{{a.b}}` (`renderTemplate` in `packages/core/src/paths.ts`); an unknown placeholder is left as written |
| Stored text | Tables `prompts` (one row per key), `prompt_versions` (immutable: `version` 1, 2, 3, text, note, who), `prompt_labels` (key, label, version id) | `PromptService` in `packages/services/src/prompts.ts`. Every edit is a new version; nothing is overwritten |
| Labels | `draft`, `staging`, `live` (`PROMPT_LABELS`), plus `proposed` (set when a prompt proposal is approved) | The first version of a key gets `live`; later versions get `draft` unless you name a label. Moving a label is one call (`PUT /v1/prompts/:key/labels/:label`) and is written to `audit_log` |
| Customer layer | Table `prompt_layers` (key, customer, text, active) | One active layer per key and customer, added to the end of the prompt only when the run has that `customer`. Added and edited under a box's **Prompt** tab or Quality, Prompts, or with `PUT /v1/prompts/:key/layers/:customer`; there is no switch-off on screen |
| Memories | Table `memories` (scope `global`, `workflow`, `node` or `customer`; status `proposed`, `approved`, `rejected`, `retired`; use count) | Only **approved** memories are used; at most five per prompt (a constructor option; the limit is not a stored setting) |

### The exact resolution order

When a box calls `ctx.prompt(key, vars)`, `PromptService.resolve` builds the text in this order:

1. **Base text.** In replay with an override, the override. Otherwise the version **pinned by the run's bundle** (`bundle.tuning.prompts[key]`, a version id; if that id no longer exists the run fails, it never silently falls back). If the bundle pins nothing for the key: the version the `live` label points at, else the newest version, else a not-found error.
2. **Customer layer**, if the run has a customer and an active layer exists: appended after the line "Extra instructions for this customer:".
3. **Approved memories** that apply (scope matches this workflow, box or customer), appended after "Things to remember (approved by a person):".
4. **Values** are filled into the placeholders.

**What the run records:** the `node.finished` event carries `prompts`: for each prompt used, its `key`, the final `text`, the `template` before values, every version id that went in (base, layer, memories) and the memory ids; `node_runs.prompt_versions` keeps the version ids; a `memory.used` event lists the memories used; and the `call.model` event stores the exact prompt sent. "Which prompt produced this?" always has an exact answer (Runs, open the run, open the box, **Prompt**). Retry hints (the earlier error) are added by the component after resolution and appear only in the model call, not in the prompt store.

Scope of the freeze: a bundle pins the **base version** of each prompt and the per-box settings. The customer layer and the approved memories are read at run time, not frozen, which is why they are recorded in each run.

### How a prompt change becomes a new bundle

A prompt edit alone never changes a running bundle. In the console:

1. Workflows, open the workflow, click a box, **Prompt**, edit, **Save as a new version** (a new version, label `draft`). Version history under it compares any version with the draft and can go back to it.
2. **Label version N live** moves the `live` label. That affects only bundles created from now on, and prompts a bundle does not pin; runs already started keep the version they began with.
3. To use the change on a deployment, make a new bundle that pins it: **Deploy as draft** on the client folder (which snapshots the `draft` labels), or `POST /v1/workflows/:name/bundles` with `baseBundleId` and `prompts` (this "retune" keeps the same workflow and code and swaps the prompt version ids; it points the `draft` label at the new bundle). Then move the bundle to staging or live on the Deployments screen.

**Deploy as draft and the `prompts/*.md` files** (`apps/console/src/prompt-sync.ts`): a file is taken only when it changed since it was last taken, so an unchanged file never replaces a screen edit (the answer lists those keys in `promptsKept`). When both the screen and the file changed, nothing is written and the console shows both texts and asks which to keep. A screen edit is not written back into the file.

### Prompt proposals and replay scoring

`POST /v1/workflows/:name/prompt-proposals { key, model }` (`packages/quality/src/proposals.ts`): replay every test case with the live prompt, take the failing cases as evidence, ask the model for a better full prompt (refused if it is unchanged or drops a placeholder), replay every case again with the new text, store both mean scores and a per-case table. A person approves or rejects once; **approval only saves a new version under the label `proposed`**. It never moves `draft`, `staging` or `live` and makes no bundle. Needs test cases (section 14). The replay answers outside calls from the recording and re-asks the model only for the boxes whose prompt changed, so a proposal costs model calls for those boxes times the number of cases (twice, before and after).

### What the screens let you edit

| You can | Where |
| --- | --- |
| Read and edit a box's prompt, save a new version, label it live, compare versions and go back to one, add or edit a customer's extra text | Workflows, a box, **Prompt** tab; Quality, Prompts |
| See the exact text a run sent and the version it used | Runs, a run, a box, **Prompt** tab |
| Compare two deployments' prompts as a line diff | Deployments, **What changed** |
| Try another prompt text on one box of a finished run | Runs, a run, a box, **Rerun from here** |
| Request, compare, approve or reject proposals | Quality, Prompt proposals |
| Approve or reject memories, see where each applies and how often it was used | Memory |
| Mark a finished run, or one step of it, good, bad or cannot tell, with a reason (marks for judges and the learning loop) | Runs, a run; Quality, a judge, Mark runs |
| Not on any screen | Removing a customer's extra text, moving the `staging` label |

## 8. Models and multi-model

Builder and workflow models are selected separately. In the console they share a Chat Completions client and credentials for DeepSeek, OpenAI and compatible APIs.

### 8a. Models used by the platform to build things

Code: `packages/ai-providers`. Used by Ask AI (interview turns, "fix this") and Build it. Every place shows an **Ask with** choice and remembers the last pick. Readiness is checked without spending anything (`--version`, `claude auth status`, `codex login status`); the **Test** button on AI settings makes one small real call.

| Choice | Chat (interview turns) | Build it | Whose login is billed | What is limited |
| --- | --- | --- | --- | --- |
| **Anthropic API key** (`anthropic.ts`) | `POST https://api.anthropic.com/v1/messages`, header `x-api-key`, `anthropic-version: 2023-06-01`, model `claude-sonnet-5-5` unless changed in AI settings, `max_tokens` 8192, 3 minute timeout. Every turn sends the full context (no sessions) | One request that must answer a JSON list of files; Code Hands AI writes them, refusing paths outside the copy | The API key: `ANTHROPIC_API_KEY` in the environment, or the key saved in AI settings (encrypted, `ai-keys.enc.json`). The environment wins | The model cannot run or read anything itself; it only returns text |
| **Claude Code CLI** (`claude-cli.ts`) | First turn: `claude -p --output-format stream-json --verbose --include-partial-messages --session-id <id> [--model M] --tools "" --permission-mode dontAsk`, in an empty scratch folder per interview so no project file or `CLAUDE.md` leaks in. Later turns use `--resume <id>` and send only what changed; a lost session restarts with the full context. A one-off chat uses `--no-session-persistence` | `claude -p --output-format json --no-session-persistence [--model M] --tools Read,Write,Edit,Glob,Grep --permission-mode acceptEdits` with the copy as working folder, prompt on stdin, 15 minute limit | **Your Claude subscription by default**: `ANTHROPIC_API_KEY` and `ANTHROPIC_AUTH_TOKEN` are removed from the child's environment unless you tick "Let Claude Code use ANTHROPIC_API_KEY" in AI settings. The screen reports who is billed from `claude auth status`, and warns when the key comes from Claude's own settings file | Chat has no tools. Build has file tools only, no shell, no web |
| **DeepSeek, OpenAI, OpenAI-compatible** | Chat Completions through chatApis() | Returns proposed files as JSON for Code Hands AI to write | The provider's environment key takes priority over the owner's saved key in the encrypted AI vault. Workflow steps assigned to the provider share this credential. | The provider receives prompts and returns text |
| **Codex CLI** (`codex-cli.ts`) | First turn `codex exec -s read-only -C <scratch folder> --skip-git-repo-check --json -o <file> [-m M] -`; later turns `codex exec resume ... <thread id> -`, so only what changed is sent. A one-off chat is `codex exec --skip-git-repo-check --ephemeral --json -s read-only -C <dir> -o <file> [-m M] -`. Prompt on stdin | The same with `-s workspace-write` | Whatever `codex login status` says: your ChatGPT plan or an OpenAI API key | Codex's own sandbox: edits only the copy |
| Scripted (`scripted.ts`) | Replays a JSON file of replies | | Nothing | Tests and the walk-through only (`JIFFY_AI_SCRIPT`) |

The flags were read from `claude --help` (2.1.314) and `codex exec --help` (0.164.0) at the time. The real CLIs were only checked for readiness; no automated check ever made a real call (section 16). Build it records the tokens and cost a provider reports, on the build record and the build screen; interview turns are not recorded.

### 8b. Models used inside running workflows

A box calls `ctx.model.generate({ model, system, prompt, schema, temperature, seed, maxTokens })`. The path: daily budget check, then the call broker (record or replay), then `ModelGateway` (`packages/adapters/src/models/gateway.ts`).

| Topic | What is built |
| --- | --- |
| Which provider | The workspace model catalog selects the provider for registered model IDs. Unregistered models use name matching, including the fake, Claude, DeepSeek and GPT model families. DeepSeek, OpenAI and compatible workflow steps in the console share the corresponding credentials from AI settings. The server environment key takes priority. Anthropic workflow calls use ANTHROPIC_API_KEY from the worker vault. |
| Per-box model | `config.model` of the box in `workflow.yaml` (agents and routes take one). A bundle can override it per box with `tuning.nodeConfig[box].model` |
| Model catalog and prices | The Models screen and table `models`: name, kind, input and output price per million tokens, enabled, `fallback` (`PUT /v1/models/:name`, owner only). A new workspace starts with two stand-ins, `fake-fast` and `fake-reader` |
| Fallback | If a model is switched off, errors or times out, the gateway tries its `fallback`, then that model's fallback, and so on (a model is tried once). Any error counts, not only rate limits |
| Timeouts | 120 seconds per model call in the gateway; 120 seconds per box try in the harness (`timeout` setting per box) |
| Structured output | The OpenAI-compatible adapter forwards the seed when supplied and defaults temperature to zero. Object schemas use native json_schema format, except on DeepSeek, which uses JSON object mode. Anthropic uses a structured output tool for object schemas. The component validates the answer. |
| Long inputs | The gateway estimates the size before the call and, when it is over the model's limit, goes to the fallback or fails naming size and limit, with no retries. No chunking, truncation or summarising. Only `agents/long-run` compacts its own context |
| Cost counting | Providers report tokens (Anthropic `input_tokens`, `output_tokens`; OpenAI `prompt_tokens`, `completion_tokens`) and cost 0; the gateway multiplies tokens by the price in `models`. A model with no row costs 0 silently (section 11) |
| Not built | Prompt caching, streaming, multi-message conversations to a provider, a native tool-calling loop in the gateway, per-box rate limits on model calls |
| Fake provider | `FakeProvider` (`packages/adapters/src/models/providers.ts`): a handler plays the model, counts calls so tests can prove nothing paid was called, estimates tokens as characters divided by 4, costs 0 (the gateway still prices it from the table). The default handler is the order-intake demo model; the console merges every blueprint's fake (`combinedFakeModel`). Every test and demo uses it |
| Local models | For a local Chat Completions server, register the model ID with the matching provider in the model catalog. The `openai` route accepts a keyless operator-configured `OPENAI_BASE_URL`. The `compatible` route requires an endpoint and its key. |

### 8c. Using different models for different boxes and comparing them

Each box's `model:` setting accepts `ModelSpec` (`string | ModelPolicy`, `packages/core/src/models.ts`): either a single model name or a policy (`fallback`, `route`, `cascade`, or `consensus`). `agents/long-run` also accepts per-role `models` (`plan`, `step`, `subagent`, `compact`, `replan`). Models in the catalog can declare `capabilities` (`json`, `vision`, `tools`, `long_context`) and `ModelGateway` enforces them along with a server-wide per-model circuit breaker (opens for 30s after 3 transient/429 failures). There are still no first-class "variants". The pieces that exist, from cheapest to most thorough:

1. **Choose per box.** Put a different `model:` on each box in `workflow.yaml`, for example a cheap model on `routes/classify` and a stronger one on `agents/read-order`. On screen: the client folder, **Box model policy**, picks the model or policy of a box and writes it to that file (the interview can also pick from the workspace's models when it generates).
2. **Rerun from a box** (Runs, a run, a box, **Rerun from here**). Choose another model, another prompt text, or both. The dialog estimates the cost first (`POST /api/runs/:id/rerun-box/estimate`: this box and the ones after it at the tokens they used, on the model each would use) and warns when the model is real. It makes a retuned **bundle** (not labelled) with that box's model changed and a new run in `replay` mode linked to the original (`parent_run_id`); earlier boxes answer from the recording, nothing outside is called or written, the original is untouched. A different model means a different recorded call name, so that box (and any later box whose input changed) really calls its model. The run page shows the two results side by side.
3. **Score bundles on a test set.** Mark good runs as test cases (Runs, **Save as a test case**, or add and import cases on the Tests screen), make bundles that differ in a box's model (`POST /v1/workflows/:name/bundles` with `baseBundleId` and `nodeConfig`; API only), then **Run now** on the Tests screen scores each bundle by replaying every case. The Tests screen shows pass rate per deployment and what each change fixed or broke. Scoring really calls the changed model, so it costs real money.
4. **What-if cost.** `POST /v1/workflows/:name/cost-estimate` with `model` answers "what would a run cost if every model box used this model" from the recorded test-case runs and the Models price list.
5. **Compare live.** Give a `canary` label a bundle with another model and a share of live runs (`splitPercent`); compare `GET /v1/monitoring/:workflow?bundleId=` per bundle (success, retries, time, cost per box, from `rollups_hourly`).
6. **Judges.** A judge is a model-graded pass or fail on one box, calibrated against people's marks (section 14); it can grade runs of different bundles.

## 9. Observability and monitoring

### The event log

Table `events` (append-only; columns `run_id`, `seq`, `type`, `node_id`, `ts`, `data` JSON, optional `event_key`; unique on `(run_id, seq)` and `(run_id, event_key)`), written by `Recorder` (`packages/runtime/src/recorder.ts`). The recorder refuses a type not listed in `EVENT_INFO` (`packages/core/src/events.ts`). The 27 types:

| Type | When |
| --- | --- |
| `run.requested`, `run.started`, `run.waiting`, `run.resumed`, `run.finished`, `run.failed`, `run.cancelled`, `run.retry_scheduled` | Run life |
| `node.started`, `node.finished`, `node.failed`, `node.retried`, `node.retry_scheduled` | Each box visit |
| `replay.unanswered` | A replay of a case with no recording needed an outside answer or a person, and there was none |
| `call.model`, `call.tool`, `call.connection`, `call.http` | Every outside call, with input, output, time, cost and tokens |
| `runner.event` | Progress from a long tool such as a coding agent on the local runner (capped at 400 per job, then counted) |
| `review.asked`, `review.answered`, `review.changed` | People |
| `memory.used` | Approved memories went into a prompt |
| `budget.exceeded`, `policy.blocked` | A limit or rule stopped the run or an action |
| `memory.proposed`, `audit` | Declared but **not written** by anything (control-plane changes go to `audit_log`) |

### Run tables and views

| Table | Holds | Written by |
| --- | --- | --- |
| `runs` | One row per run: workflow, bundle, status (`queued`, `running`, `waiting`, `finished`, `failed`, `cancelled`), mode (`live` or `replay`), trigger, dedupe key, customer, input, output, error, cost, tokens, steps, parent run | `RunEngine` |
| `node_runs` | One row per box visit: input, output, exit, tries, status, times, model, prompt versions, tokens, cost | `Harness` |
| `reviews`, `feedback` | The question, the data, the answer, who; and what the person changed | `Harness`, `answerReview` |
| `rollups_hourly` | Per tenant, workflow, bundle, box and hour: runs, ok, failed, retries, time, cost, tokens. **Live runs only**: replays are excluded so they never skew success rates | `MonitoringService` listener on every event |
| `usage_daily` | Per tenant and day: cost, tokens, runs | `BudgetService.record` |

Run tables are not pure views over events: `runs` and `node_runs` are written directly alongside the events. Rollups, the live stream, replay and the failure clusters are built from events.

### Live stream, run detail, replay

- `GET /v1/runs/:id/stream` is Server-Sent Events: it polls the `events` table every 300 ms (up to about 3 minutes) and sends each new event with its `seq` as the id. The Runs list refreshes every 5 seconds while open.
- **Run detail** (Runs, open a run): header with status, cancel, save as test case, rerun; a failure banner naming the box, the tries and the reason; a timeline of every box visit with exit taken, tries, time and cost; per box the tabs **What changed**, **Input**, **Output**, **Prompt**, **Calls**, **Rerun from here**; the workflow picture with each box's status; **Events** in words with details; **Replays** made from this run.
- **Replay and rerun** are in sections 8 (8c) and 15.

### Monitoring, alerts and failure analysis

- **Rollups and summary**: `GET /v1/monitoring/:workflow` returns a summary (runs, finished, failed, waiting, success rate, cost, open reviews, oldest review age) and per-box rollups by hour or day, optionally for one bundle.
- **Alert rules** (`packages/quality/src/alerts.ts`; screen Alerts; owner edits): `success_drop` (live bundle's success rate at least `dropPoints`, default 5, below the previous live bundle, with at least `minRuns`), `time_doubling` (a box's average time at least `factor` times the previous bundle's), `review_waiting` (a review older than `hours`, default 24), `connection_failures` (`count` failures within `windowMinutes`), `budget` (a cost budget at its warning percent). Channels: `console` (the stored list), `email` (through the account mailer), `slack` (an incoming webhook URL, never shown back). A failed delivery is recorded on the alert. The same cause does not fire again inside the cool-down (default 60 minutes). **Automatic rollback is off by default**; a `success_drop` or `time_doubling` rule with `autoRollback: true` for a named workflow moves `live` back (audit actor `alert:<rule id>`); creating one needs the owner role. Rules are evaluated every 60 seconds for every workspace in `pnpm start`, the desktop app and `pnpm api`, and on request with `POST /v1/alerts/evaluate`. `pnpm ops api` runs it too, so the Docker stack checks the rules. There is no paging service.
- **Failure clusters**: `GET /v1/workflows/:name/failure-clusters` groups failed live runs by cause (ids and numbers removed, so "order 4411 not found" and "order 9 not found" are one cause) and corrected runs by what the person changed. The Runs screen shows "Why runs failed".
- **Client view**: `GET /v1/client/overview`, `.../runs`, `.../costs` give a client their own status, runs, waiting questions and cost with no code or prompts (`packages/services/src/client-view.ts`).

### Logs, health and tracing

| What | State |
| --- | --- |
| Logs | One JSON line per server event on stderr, with level, workspace, run id and the error message, secret shapes masked (`packages/adapters/src/log.ts`, [docs/deploy.md](docs/deploy.md)). Desktop writes `server.log` and `shell.log`; Docker writes container logs. No log shipping |
| Health | `GET /healthz` (process alive) and `GET /readyz` (database answers and every migration is applied, else 503) on the API; the worker (`pnpm ops worker`) serves the same two on `HEALTH_PORT` (8788) and reports ready only if its loop ran in the last 60 seconds |
| OpenTelemetry or tracing | **None.** No OpenTelemetry, Langfuse or trace headers exist in the code (searched). The run id is the correlation id inside Code Hands AI (events, queue payloads, idempotency keys), and our tables are the only store |
| Queue visibility | `GET /v1/queue` and table `queue_messages` |

## 10. Security

### Sign-in, sessions and roles

- **Passwords** are hashed with scrypt (N=2^15, r=8, p=1, 16-byte salt) from Node's own library; 12 to 200 characters, not a common password, not containing the email name. Sign-in answers the same for a wrong password and an unknown email. After 8 failures per email (64 per address) in 15 minutes it answers 429; this counter is **in memory per process** (`packages/services/src/accounts/accounts.ts`).
- **Sessions**: a random token `jfs_...`; only its SHA-256 hash is stored; 7 days idle and 30 days at most; sent as an HttpOnly, SameSite=Lax cookie `jiffy_session` (Secure on https) or as a bearer token; a cookie used for a write from a foreign `Origin` is refused. A password change ends the other sessions.
- **People get in only by** first-run setup (`POST /v1/auth/setup`, optionally guarded by `AP_SETUP_TOKEN`), `pnpm ops create-owner`, or an invitation link (single use, 7 days, hash stored). No self-service sign-up. Optional GitHub and Google sign-in (PKCE, verified email, never creates an account alone) were tested only against a stand-in.
- **Roles and permissions**: `apps/control-api/src/permissions.ts` gives every route one gate (`public`, `session` or a permission). `auth.ts` runs before every `/v1` and `/api` handler; a route with no entry is refused with 503, so a forgotten route is never open. Today 185 control API routes and 71 console routes (`apps/console/src/gates.ts`) have an entry; the permission-to-role matrix is `PERMISSIONS` in `packages/services/src/accounts/roles.ts`. Tests walk every route against every role (`tests/auth-api.test.ts`). The public routes outside the guard are the Slack and email-link answer paths (each verified by its own signature) and the two health paths.

### Tenancy and row-level security

Every tenant table has a `tenant_id` and a Postgres policy `tenant_isolation` (`packages/adapters/src/postgres/migrations.ts`, `TENANT_TABLES`; also quality, connectors, documents, memberships and invitations). The database handle a service uses is bound to one tenant and switches to a non-superuser role (`ap_app`) per transaction with `app.tenant_id` set, so the database refuses another tenant's rows even if a query has a bug. Only the root handle (queue claiming, migrations, tenant creation) sees all rows. The tenant id is validated (letters, digits, `-`, `_`, 63 characters) before it reaches storage keys; object storage is scoped per tenant and attachment names are made safe. A client user asking for another workspace gets 403 (an unknown one looks the same). `tests/rls.test.ts` checks every tenant table. The account tables belong to the installation and have no tenant id.

### Desktop mode

Off in `pnpm start` and in any hosted use; only the desktop server turns it on (`apps/console/src/desktop.ts`). The shell makes a random 32-byte secret for each launch and keeps it; the shell, not any web page, trades it at `POST /desktop/session` for a session and puts the cookie into its own window. The server binds `127.0.0.1` only and answers only a request whose `Host` is exactly `127.0.0.1:<port>` (so `localhost`, other names and DNS-rebinding pages are refused); refuses any request naming another `Origin` or marked cross-site or other-port by `Sec-Fetch-Site`, reads included; refuses a write that does not say where it comes from; answers no preflight and sends no CORS header; counts wrong secrets and stops after 20. The window runs with context isolation and sandbox on and no node integration, and its navigation is locked to the console.

### Secrets: the vault and connection secrets

Connection rows hold only the **name** a secret is stored under (`secretRef`), never the secret. Secrets typed into Connectors go browser to server to an AES-256-GCM encrypted file (`vault.enc.json`, key in `vault.key` with file mode 600, or derived with scrypt from `JIFFY_VAULT_KEY`), under the name `ws/<workspace>/<connection>/<env>`. Environment variables are looked at first (`LayeredVault`). No API answer carries a secret; it carries the name and whether it is set. A vault that cannot be opened is never overwritten. Everything else (Slack webhook URLs, signing secrets, model keys) is also read through the same vault from the environment.

### API keys and machine access

`AP_API_KEY` is a shared machine key for scripts and webhooks. With no `x-role` header it acts as `client-staff`; a caller can claim any role with `x-role`, so treat it as an **owner credential** and keep it out of browsers. Leave it empty to switch it off. `pnpm api` refuses to listen on a non-local address without it (`resolveBindHost`); `pnpm ops api` (the Docker `api`) listens on all interfaces and relies on real sign-in. The MCP server over HTTP needs a bearer token (`--token` or `AP_MCP_TOKEN`) and writes every call to `audit_log` as `mcp.call`.

### What the builder, agents and the console can and cannot do

| Can | Cannot |
| --- | --- |
| Ask AI proposes a spec and the platform writes files into the client folder | Run a command, touch a connection, or write outside the folder (CLIs get file tools only; the API provider's paths are checked) |
| Build it writes `component.ts` in a working copy | Write into the client folder until you press Accept; commit or push anything |
| A review box asks a person | Approve itself. There is no auto-approve: only `POST /v1/reviews/:id/answer` (a person with a seat), a signed Slack or email-link answer (both off until the owner turns them on), or an authenticated MCP client with `jiffy_answer_review` can answer; each answer is idempotent |
| Alert rules may roll `live` back (opt-in, owner-created) | Put anything **on** live. Only an agency owner can set `live` (`POST /v1/workflows/:name/labels`) |
| The desktop app can create a GitHub repo and push | Do either without a dialog and a separate click; there is no auto-push |
| Connections used by a box | Reach a connection or tool the component did not declare (scoped credentials, tested) |

### Policy, budgets, audit, backups

- **Policy rules** and **budgets** are safety limits (section 5). A run over its budget fails with `budget.exceeded`.
- **Audit**: `audit_log` records prompt versions and label moves, bundle creation, label moves and rollbacks, memory decisions, tenant-day budget breaches, retention purges and MCP calls (`GET /v1/audit`); `account_events` records sign-ins, failures, password changes, invitations and role changes (`GET /v1/account-events`). Changes to models, connections and budget settings, run cancels, accepting a build, saving in the Code tab and editing the canvas are **not** written to `audit_log` (searched: `AdminService.writeAudit` exists but no route calls it). Build records are kept as JSON files.
- **Backups**: section 12.

### Honest list of security gaps and what was never tested

1. **AI-written code runs apart, not in a sealed box.** A component of a client folder runs in a process of its own, during Build it's checks and in runs, tests, replays and scoring, whether it comes from the folder or from a deployment, with no file access and none of the server's environment (`packages/builder/src/isolation`). It can still reach the network and send out what it was given, and Node's permission model is not a defence against hostile code. With `AP_BOX_ISOLATION=off` it runs inside the server with the server's privileges. Read the diff before Accept.
2. **The boxes of the library and the blueprints run in the server process.** They ship with the product. A client's own box is known only to its workspace and cannot replace a library box or another client's (`tests/isolation-workspaces.test.ts`). A deployment runs the boxes stored in it; in the builder a client folder sees its own boxes, then the others of its workspace, then the library (`ComponentRegistry.scoped` in `packages/core/src/component.ts`). The Code tab finds a component by name only, so when two workflows of one workspace have a component of the same name, it opens the first one.
3. **Two kinds of secret can still be read in a database.** Working invitation and reset links are kept there while they work, so the owner can hand them on (backups leave them out). Slack addresses that an older version saved on alert rules stay readable on a hosted stack, whose secret store is read only ([docs/deploy.md](docs/deploy.md), Upgrading), and in the copy the desktop app keeps from before an upgrade (`platform\db-before-upgrade`). In the browser version the generated first password is in `first-login.txt` until it is changed. Separately, the vault key file sits beside the vault file unless you set `JIFFY_VAULT_KEY`, so a copy of the data folder holds both.
4. Two-step sign-in is off until a person or the owner's rule turns it on. There is no SSO for a client's own identity provider and no lockout beyond the in-memory throttle (a second API replica counts its own, and a server reached from a private network without the proxy believes `X-Forwarded-For`).
5. The shared machine key can claim any role.
6. Recorded payloads show markers for what the patterns recognise, and patterns miss things ([docs/recording-privacy.md](docs/recording-privacy.md)). Nothing is purged until the owner turns it on for a workspace (or calls `POST /v1/retention/purge`; the defaults are 30 days full and 90 days for runs that became test cases or had a review).
7. The score gate for going live is advice in the console; the server enforces a minimum score only if the caller sends `minScore`.
8. Read-only SQL is enforced by a conservative text check plus a read-only transaction; **SQL Server has no read-only transaction**, so it rests on the text check and a login that only has `db_datareader`.
9. Where the owner turned it on, whoever holds an email link can answer as that person until it expires, and neither email links nor Slack buttons ask for the two-step code.
10. Races on real Postgres are tested for two workers, a repeated event and two reviewers (`tests/postgres-races.test.ts`), and the load test ran on a local Postgres 18 (section 16). No other load has been tried there.
11. **Never tested at all:** TLS and the Caddy ingress, SMTP over TLS against a real provider, GitHub and Google sign-in, Slack in both directions, WhatsApp sending, MCP with a real third-party client, and any outside penetration test or independent security review. `docs/review.md` is a "fresh eyes" code review with 40-odd findings, most fixed and proved by tests.
12. The desktop app is unsigned and has no auto-update.

## 11. Cost analysis

### Where cost is recorded

| Level | Where | Notes |
| --- | --- | --- |
| Per model call | `call.model` event: `costUsd`, `tokensIn`, `tokensOut`, `name` (the model), `attempt`, `visit` | The source of every other number |
| Per box visit | `node_runs.cost_usd`, `tokens_in`, `tokens_out`, `model` | Summed from that visit's `call.*` events |
| Per run | `runs.cost_usd`, `tokens`, `steps` | Saved even when the run fails or is cut off |
| Per box and hour (live runs) | `rollups_hourly.cost_usd` | Also per bundle |
| Per workspace and day | `usage_daily` | What the daily budget reads |
| Per customer, workflow, model | Computed by `GET /v1/cost/dashboard` from the above (`runs.customer`; runs with none are `(none)`) | Replays are excluded unless asked for |

**How a call is priced:** providers report tokens and cost 0; `ModelGateway` computes `(tokensIn x inputPerMTok + tokensOut x outputPerMTok) / 1,000,000` from the workspace's `models` row. A model with no row or no price costs 0, so set prices on the Models screen before trusting any dollar figure.

### Budgets and what happens at a limit

| Budget | Set by | At the limit |
| --- | --- | --- |
| Per run (`PUT /v1/budgets/run`: cost, tokens, steps, seconds; per workflow or workspace default) | Owner | Checked after every outside call and box. The run fails with `budget.exceeded` (event and error). Spent amounts are saved |
| Per workspace per UTC day (`PUT /v1/budgets/tenant-day`: cost, tokens) | Owner | Checked **before** every model call; the call throws and the run fails; an `audit_log` row is written |
| Cost budgets with a warning percent (`PUT /v1/cost/budgets`: per workspace, workflow or customer, per day or month) | Owner | Only warn (state `ok`, `warning`, `exceeded`) and feed the `budget` alert rule. They never stop a run |
| `agents/long-run` budgets (turns, cost, tokens, seconds, no progress) | The workflow | The task stops cleanly with a reason and its state saved |

The demo seed sets a per-run limit of 0.50 USD, 200 steps and 300 seconds and a daily limit of 5 USD (`apps/control-api/src/demo.ts`). A new workspace made in the console has no limits until the owner sets them.

### Dashboards and estimates

- **Cost** screen (`/v1/cost/dashboard`): totals, average per run, per day (bar chart with a text table), by workflow, customer, box, model, most expensive runs, budgets as meters.
- **New workflow estimate** (`POST /v1/workflows/:name/cost-estimate`): from the recorded runs behind the workflow's test cases, cost per run (mean, p90, max), per box, and a projection for `runsPerDay`; `model` asks the what-if question.
- **Rerun** and **Run now** (Tests) estimate before they spend.

### A worked example with real numbers

These come from `pnpm demo` run on this machine on 22 November 2026, read from its database. The model is the fake provider, so **token counts are the fake's estimate (characters divided by 4) on tiny synthetic emails**, and **prices are the demo's stand-in price list** (`apps/control-api/src/demo.ts`: `fake-fast` 0.25 input and 1.25 output USD per million tokens, `fake-reader` 3 and 15). The dollars show how the arithmetic works, not what a real model would charge.

One clean order (a run that finished with no person):

| Box | Model | Tokens in | Tokens out | Cost (USD) |
| --- | --- | --- | --- | --- |
| `kind` (which kind of email) | `fake-fast` | 50 | 14 | 0.000030 |
| `read` (read the order) | `fake-reader` | 85 | 57 | 0.001110 |
| Run total | | 135 | 71 | 0.001140 |

Across the six runs of the demo the event log reported 6 finished, cost 0.0066 USD in total (`read` 0.00641, `kind` 0.00017); one `read` retried (second call 110 in, 40 out, 0.000930, on top of its first at 0.000843, because the first answer did not match the order shape), and the box that retried cost about 2x the others. The Review box, the ERP check and the order creation cost 0 because they call no model. The **replay** in the demo (same run, one prompt changed) cost only the box whose prompt changed: `read` 0.001167 USD, while `kind` and the tool and connection calls were answered from the record at 0.

Scaling it, **assumed** sizes (not measured): a real attachment of 2,000 input tokens and 400 output tokens on a model priced like `fake-reader` is 2,000 x 3 / 1,000,000 + 400 x 15 / 1,000,000 = 0.012 USD for the read, plus about 0.0001 USD for the route on a 300 and 20 token email at `fake-fast` prices, about 0.0121 USD per attachment; at 1,000 attachments a day that is about 12.1 USD a day before retries. Replace the sizes and the prices with your own, or let `cost-estimate` do it from real recorded runs.

### The cost of building versus the cost of running

| | Building | Running |
| --- | --- | --- |
| What spends | Ask AI turns (1 model call each, 2 if the reply is unusable; with a Claude Code or Codex session later turns send only what changed; with the API key every turn sends the full catalog, spec, question log and recent messages) and Build it (one call per box for test cases, one provider run for all boxes, up to 3 repair runs; a CLI may make many model calls inside one run) | Model boxes in live runs, retries (each retry is another model call), test runs, replays that change a prompt or model, judge grading, prompt proposals, long-run agents |
| Who is billed | The login or API key selected under Ask with (section 8a) | The credential for the workflow model's provider (section 8b) |
| Recorded by Code Hands AI | Build it: tokens and cost as the provider reports them, per attempt and build. Ask AI turns: **no** | **Yes**, per call, box, run, workflow, customer, model and day |
| Spend cap | A 15 minute timeout on Build it and 3 to 5 minutes per chat turn; no token or dollar cap (the builder does not pass Claude's `--max-budget-usd`) | Run and daily budgets, per-box `tries` and `timeout` |

**API key versus subscription.** Claude Code runs on your Claude subscription by default and the AI settings screen shows which login is billed; Codex uses your ChatGPT plan or an OpenAI key per `codex login status`; the Anthropic option always bills an API key. The Test button on each provider "costs a few cents". Workflow runs never use a subscription: they use API keys.

**Keeping both low.** Build: use a library component or a blueprint instead of Build it where one fits; build several boxes in one go; prefer the Claude Code subscription over an API key for building; read the diff instead of rebuilding. Run: put a cheap model on routes and checks and a stronger one only where it matters; keep prompts short; keep `tries` at 1 or 2; set a per-run and a daily budget before the first live run; use **replay, rerun and score** (which answer unchanged calls from the record for free) instead of re-running live traffic; look at the Cost screen's most expensive runs and boxes. Claude calls use prompt caching for the system text and a stored prompt's fixed opening; OpenAI and DeepSeek cache on their own.

## 12. Deployments and environments

### Bundles, labels and the score gate

A **bundle** (`bundles`, `packages/services/src/deployments.ts`) is one immutable record: the compiled workflow (`ir`), a `code_ref` (a text such as `clients/<workspace>/<name>`, or `local`), the **tuning snapshot** (`tuning.prompts`: prompt key to version id; `tuning.nodeConfig`: per-box settings), a `test_score` and who made it. It also holds the sources of the workflow's own components and the local files they import (`code`, with a hash in `code_hash`). A worker checks the hash and bundles them from there (`apps/control-api/src/deployed-components.ts`), never from the folder, and runs each box in a process of its own. Only a bundle made before the code was stored runs from its folder, on a server that has it mounted. The library is not in it: that is whatever version of the app is running.

**Labels** (`bundle_labels`, history in `label_history`): `draft`, `staging`, `live`, `canary`. A label points at one bundle. Rules: a `draft` may still contain a box with no component ("needs code"); `staging`, `live` and `canary` may not; a bundle is validated when it gets a label (not at rollback, which must always work). `live` can send a share of new runs to `canary` (`splitPercent`, chosen by a hash of the run id), so a canary is a gradual rollout. A run resolves its label to a bundle when it first starts and is **pinned** to that bundle (`runs.bundle_id`); later passes (after a review) reuse it, so a deploy during a three-day wait does not change the run.

**Promote**: `POST /v1/workflows/:name/labels { label, bundleId, minScore?, splitPercent? }`. Only an agency owner can set `live`. **Score gate**: a bundle's `test_score` is the mean score of replaying the test cases on it (Tests, **Run now**); the Deployments screen requires at least the live bundle's share of passing cases or an explicit tick; the server enforces a minimum only when `minScore` is sent. **Roll back**: `POST /v1/workflows/:name/rollback` (owner) walks the label back one step in `label_history`, never flips between a good and a bad bundle, and is audited. Runs that already started finish on their own bundle. **Shadow mode** (new bundle beside live with Actions as no-ops) is **not built**. **Moving a waiting run to a newer bundle** is not built; runs always finish where they started.

### Environments

A connection has a `live` and a `staging` row (Connections screen). A run on the `draft` or `staging` label uses the **staging** connections; any other label uses `live` (`STAGING_LABELS` in `packages/runtime/src/engine.ts`). A staging connection can set `dryRunWrites` so writes are skipped or answered with a stand-in. Test runs from the console always use `draft`.

### Local, Docker Compose, client cloud

| Mode | What it is | State |
| --- | --- | --- |
| Local | One process, embedded database (section 2) | Works; walked in a real browser and, for the desktop app, driven by `pnpm desktop:verify` (40 of 40 checks, with stand-ins) |
| One browser tab | `apps/web`: the same console and engine in a web worker, the database and the files in the browser's storage, model calls straight from the browser with the visitor's key. Practice systems only | Walked in Chrome by `apps/web/scripts/walk.mjs` with a stand-in for the AI provider; never with a real key, and in no other browser |
| Docker Compose | `docker-compose.yml`: `postgres` (16.4), `migrate` (one-off `pnpm ops migrate`), `api` (`pnpm ops api`, port 8787 inside the network, runs nothing), `worker` (`pnpm ops worker`, scale with `--scale worker=3`, health on 8788), `ingress` (Caddy on 80 and 443, certificates by itself when `SITE_ADDRESS` is a domain), `backup` (`pg_dump` every 24 h, keeps 14 days). Env templates: `deploy/env/agency-cloud.env.example`, `client-cloud.env.example`. `api` and `worker` refuse to start while a setting still says `CHANGE` | Compose file validates in CI and the image builds in CI (pnpm is installed with npm, not corepack, since the corepack signature check broke); the stack has never been started with Docker (`docs/deploy.md`) |
| Client's cloud | Same image and commands on their infrastructure, their Postgres 14+ with TLS (`?sslmode=require`), their secret manager injecting the environment, files on a shared volume | Instructions only. Object storage and a cloud secret-manager adapter are not written |

The hosted `api` service serves the console's web page and runs the timers (schedules, Gmail polling, alert rules, review notices, retention purge). What the hosted stack does **not** include: building (the console's `/api` routes) and the blueprint registry route. `AP_DEMO=1` reads `blueprints/order-intake/workflow.yaml`, which the Dockerfile does not copy (not verified by running it).

### Backups and restore

- **Local and desktop**: no schedule. The desktop app has **Back up data** in the tray and copies its built-in database aside before an upgrade. Otherwise stop the server and copy the data folder (`.data/console` or `%APPDATA%\Code Hands AI\data`; the database is `platform\db`), or run `AP_DATA_DIR=<data>\platform pnpm ops backup --out file.json` while the server is stopped (a logical JSON backup of every table except sessions; it holds password hashes and client data). Client folders belong in a private git repository.
- **Docker**: the `backup` service writes `jiffy-<time>.dump` (the database) and `jiffy-<time>.files.tar` (the uploaded files), each with a `.sha256`, into the `backups` volume (a `.part` file first, so a half-written file is never mistaken for a good one). The volume is on the same machine, so copy it elsewhere. `deploy/restore-test.sh` restores the newest dump into a scratch database and compares checksums, migrations and RLS policies. Files in `AP_FILES_DIR` are not in the dump. In CI the script first failed on a `pg_dump` client newer than the Postgres 16 server (`unrecognized configuration parameter "transaction_timeout"`); CI now runs `pg_dump` and the restore test inside the same `postgres:16.4-alpine` image as the server, and the restore test passes there.
- **Restoring a dump**: `deploy/restore.sh` puts one backup, the database and its files, into an empty server or over an existing one, and creates the `ap_app` role a dump does not hold. It was joined from two scripts, which were each tried (one on a real Postgres 18, one inside the compose stack); the joined one was not run yet.
- **Logical restore**: `pnpm ops restore --in file.json` into a fresh, migrated database (`tests/backup.test.ts`: every table, sign-in still works, tenants still apart).

### CI

`.github/workflows/ci.yml` has six jobs: a scan of the whole history for committed keys; (1) install, `pnpm typecheck`, `pnpm lint:layers`, `pnpm test`; (2) validate the compose file, build the image, parse the shell scripts; (3) against a real Postgres 16 service: `pnpm ops migrate`, `migrate --status`, the race tests, the load test, `create-owner`, `backup`, then `pg_dump` and the restore test; (4) `compose-smoke`: start the compose stack, run a workflow that waits, restart, approve, back up and restore; (5) `postgres-tests`: the whole test suite on a real Postgres 16 under a login that is neither superuser nor `BYPASSRLS`. **No run of the key scan, of jobs 4 and 5 or of the load test is known here.** The last run of the first three known here, on `fix/ci-green` (run `47070503898`, 3 December 2026): all three jobs pass. The fixes were: the image installs the pinned pnpm with npm because the corepack in `node:22.11-slim` could not verify the new signing keys; `pg_dump` and the restore test run inside the `postgres:16.4-alpine` image so client and server versions match; the git and `gh` stand-ins in the tests now work on Linux as well as Windows (a shell script instead of only a `.cmd`, the platform PATH separator); and `runCapture` ignores a closed stdin pipe (an EPIPE race).
### Desktop packaging, where the app and its data live

`pnpm desktop:package` (`apps/desktop/scripts/package.mjs`) builds the web app and one server bundle (`server.mjs`, esbuild) and packages Electron 45.3.2 with `@electron/packager` into `apps/desktop/.build/out/Code Hands AI-win32-x64` (`asar` off because the server reads data files and starts programs from inside the folder). The app lives wherever you put the folder (here `C:\CodeHandsAI`); data in `%APPDATA%\Code Hands AI\data`; shell settings in `%APPDATA%\Code Hands AI\shell-settings.json`; projects wherever you create them (default `Documents\Code Hands AI\projects`). Nothing from a project lands in the app folder and nothing from app data lands in a project. The app never edits the Windows startup list unless you turn on "Start with Windows" and confirm. A named pipe made from the data folder's path stops a second server from opening the same data. Not done: code signing, an installer, Linux and macOS builds, auto-update, one database per project (runs share the platform database and are indexed per project).

### Upgrade and migration behaviour

- Migrations are SQL, recorded in `schema_migrations`, applied in id order, and **add only**; there are no down migrations, so older code still runs on a newer schema. One that older code cannot live with has a name that starts with `breaking:`, and an older version then refuses to start and says so.
- `pnpm start` and the desktop app apply pending migrations at start (`autoMigrate` is on by default in `createPlatform`). In Docker the `migrate` service runs first, and `api` and `worker` only wait for it (up to two minutes). Run one migrator at a time.
- The shared library is **not pinned per workflow**: after an upgrade every existing bundle runs on the new component code. A bundle whose component was removed fails at run time; rolling back a label to it is allowed anyway.
- Upgrading the desktop app means replacing its folder; the data folder survives and migrates at the next start.

## 13. Connections, tools and documents

### The connection factory

A box asks `ctx.connections.database('erp')` or `ctx.connections.http('erp-api')` and gets a port, never a driver, URL or secret. `ConnectionService` (`packages/services/src/connections.ts`) does the work:

1. Looks up the connection **by name** for this workspace and environment (`live` or `staging` column on the Connections screen).
2. Fetches the secret from the vault by `secretRef`, keeps it in memory only.
3. Picks the driver by **kind**.
4. Wraps it: **read-only** connections refuse writes (databases: a conservative one-statement text check plus `SET TRANSACTION READ ONLY`; HTTP: only GET and HEAD); a per-connection **rate limit** (`rateLimitPerMin`); on staging with `dryRunWrites` a write is skipped or answered with a stand-in.
5. The harness adds recording (every call becomes an event) and the allow-list (a box can open only the names its component declares).

Kinds registered by `createPlatform`: built in `postgres`, `pglite` (an in-process database registered by name), `fetch`, `fake`; from `connectorDrivers` (`packages/connectors/src/index.ts`) `rest`, `gmail`, `smtp`, `hubspot`, `odoo`, `business-central`, `mysql`, `mssql`, `sql-postgres`, `slack`, `whatsapp`. The Connectors screen (`GET /v1/connector-library`) lists them with the fields to fill in; **Test** makes one read-only call per kind (Gmail profile, one HubSpot contact, Business Central companies, Slack `auth.test`; SMTP and Odoo have no safe probe).

### Each connector and its status

"Docs" means the endpoint, auth and limits were read from the vendor's official documentation on 2026-11-15 and the code follows it. "Tests" means behaviour is tested against a fake. **None has run against a real account.** Source: `docs/connectors.md`.

| Kind | What | Auth | Status | Code |
| --- | --- | --- | --- | --- |
| `rest` | Any web API | API key, bearer, basic, OAuth 2 client credentials or refresh | Tests (stub `fetch`, local HTTP server); retries 429 and 5xx, refuses hosts outside `allowHosts` | `packages/connectors/src/rest.ts`, `auth.ts` |
| `sql-postgres`, `mysql`, `mssql` | Read-only lookups | Connection string in the vault | Postgres tested through the real driver code on PGlite; MySQL and SQL Server against fake pools. Row cap `maxRows` 10,000 | `sql.ts` |
| `gmail` | Read, label, send | OAuth refresh token (`gmail.modify`, `gmail.send`) | Docs and tests; polling by history id, dedupe by `Message-ID`, `watch` for Pub/Sub; send checks `rfc822msgid` first so a repeat does not send twice | `email/gmail.ts` |
| `smtp` | Send (the IMAP reader is in the code and no process starts it) | App password | Tests with a fake IMAP session and JSON transport; a crash between send and record can send twice | `email/imap.ts`, `adapters/src/mail.ts` |
| `hubspot` | Contacts, companies, deals | Private app or OAuth token | Docs and tests | `systems/hubspot.ts` |
| `odoo` | Odoo 19 JSON-2 API; draft sale orders | API key | Docs and tests | `systems/odoo.ts` |
| `business-central` | Dynamics 365 API v2.0; sales orders by deep insert | OAuth client credentials | Docs and tests | `systems/business-central.ts` |
| `slack`, `whatsapp` | Messages a workflow sends | Bot token, Meta token | Docs (WhatsApp partly: the signature header and 24-hour rule were only partly verified) and tests | `index.ts`, `humans/slack.ts` |

Components that use them: `actions/send-email`, `actions/http-request` (non-GET calls are stand-ins during replay and carry the idempotency key), `triggers/email`.

### MCP in and out

- **As a tool source** (`packages/connectors/src/mcp.ts`, `connectMcp`): connects to any MCP server (stdio or HTTP) and returns platform tools named `mcp.<name>.<tool>`; a box calls them with `code/call-tool`, so each call is a `call.tool` event and replay serves it from the record (tested with the server closed). An `allow` list limits which tools workflows can reach. They are passed in with `createPlatform({ extraTools })`; **no console setting or screen does this**, so today it is a code-level option.
- **As a server** (`apps/mcp/src/main.ts`, `pnpm mcp`): exposes the platform's tools plus `jiffy_start_run`, `jiffy_get_run`, `jiffy_list_reviews`, `jiffy_answer_review`, over stdio or Streamable HTTP at `/mcp` with a bearer token (never open), as one tenant (`--tenant`, default `demo-shop`), every call audited as `mcp.call`. By default it opens its **own in-memory database**; with `--data-dir` it uses a saved one (an embedded database can be open in one process at a time, so it cannot share the running console's data; not verified). Tested with stdio, HTTP and in-memory transports; never with a real third-party client.

### Reviewers outside the console

The Review box always writes a `reviews` row and pauses the run. People answer in the console and, where the owner turned it on, from a signed email link (`GET` and `POST /hr/<token>`) or Slack buttons (`POST /hooks/slack/<workspace>`), both checked by `packages/services/src/review-answers.ts`. WhatsApp review answers are not available.

### Reading documents

`packages/documents`. For PDF, Word, Excel and scans, the `convert-to-text` tool keeps its `{ text }` answer and also returns `documentId`, `reader`, `ocr`, `pages`, `warnings`. `ReaderChain.fromEnv` tries **Docling** (Python, run as a child process on a temporary copy; layout, tables, boxes, OCR) when `DOCLING_PYTHON` is set, else pure JavaScript readers: `pdfjs` (text PDFs), `mammoth` (.docx), `exceljs` (.xlsx, one page per sheet, cell addresses), `plain` (text, CSV). A scan or image without Docling fails with a clear "needs OCR" error instead of returning empty text. Stored: the original file in object storage, and tables `document_reads` (one per distinct content hash, reader, OCR, page count), `document_pages` (text per page, size, every block with its box or cell), `document_fields` (per extracted field: value, page, box or cell, how it matched). `code/link-fields` fills `document_fields`; fields found nowhere on the pages come back in `missing`, which a decision box can send to a person (the model may have made them up). Matching is a heuristic: it finds where a value is printed, not that the model read the right row.

**Scans without Docling**: the step `agents/read-file` reads files with text through `convert-to-text`, and hands only photos and PDF pages without text to a Claude model. A model request names stored files (`ModelRequest.files`); the engine loads them right before the call, so the record of a run holds the storage key and never the file.

### Knowledge

`packages/documents/src/knowledge`: `chunk.ts` cuts a document into passages (by heading, paragraph, sentence, size or not at all), `search.ts` ranks them (BM25, the closest word for a mistyped one, cosine of embeddings, joined by reciprocal rank fusion), `store.ts` keeps them in `knowledge_bases`, `knowledge_documents`, `knowledge_chunks` (vectors as `real[]`, compared in memory, no pgvector) and `knowledge_questions` (migration 311), and `read.ts` turns files into text with headings. The step `code/search-knowledge` calls the tool `search-knowledge`, so its answer is recorded and a replay uses the same passages. Embeddings come from OpenAI or a compatible server (`apps/control-api/src/embeddings.ts`); tried for real with Ollama, with OpenAI only against a stand-in, and their cost is not part of a run's budget. [docs/knowledge.md](docs/knowledge.md) has the measurements and the limits.

**The "page links" have no screen and no API route yet**: the data is stored for a later UI. Docling was run for real on this machine (2.150.1, CPU; the PDF order and a scanned image were read; 1 to 3 minutes per read) and those two tests are skipped when `DOCLING_PYTHON` is not set (`packages/documents/test/docling.test.ts`). Disk cost is several GB.

## 14. Quality loop

The rule behind all of it: a model may suggest, score and warn, but a person approves anything that changes what the system does. Code: `packages/quality` and `packages/services/src/testsets.ts`. Detail: `docs/quality.md`.

| Piece | What it does | How |
| --- | --- | --- |
| **Test sets** | A case is an input and an expected output. It comes from a finished live run a person marked correct (which also has the run's recording), or is written by hand or imported on the Tests screen. A bundle is scored by running every case on it and comparing. A case with no recording calls the models; writes by Action boxes get a stand-in, and if it needs any other outside answer or a person it scores 0 as "cannot be checked" | Runs, a finished live run, **Save as a test case** (`POST /v1/runs/:id/mark-correct`); Tests, add, edit, delete, import and export (JSON, CSV). `scoreOutput` returns the share of expected leaf values reproduced; a case passes at score 1; the bundle's score is the mean, stored in `bundles.test_score`. Per workflow, **Scoring rules** can relax a field: ignore, number tolerance, text ignoring case and spaces, contains, any order, or ask a judge. A client folder's `tests/cases.yaml` samples feed **Run a test**; they are **not** scored test cases |
| **Replay** | Same input, outside calls answered from the record, one prompt or model changed. Nothing outside is called except the model for boxes whose input changed. Works after old checkpoints are pruned, because it needs only the old run's events | `RunEngine.replay`; section 15 |
| **Judges and calibration** | A judge is a model-graded pass or fail on one box with its own versioned prompt (`{{input}}`, `{{output}}`). Calibration grades every labelled live run and stores agreement, Cohen's kappa, a confusion table and the runs where it disagrees; below `minAgreement` (default 0.8, with at least `minSamples`, default 5) it warns | Quality, Judges. People's labels come from review answers (approved with no change is a pass; reject or any change is a fail) and from hand labels (Pass or Fail on a finished run, `PUT /v1/runs/:id/human-label`). Calibration runs when a person starts it |
| **Learning loop** | Review corrections and runs marked wrong become one proposed memory for the box that made the mistake; a person approves or rejects it, and no prompt gets it before that | Feedback, **Learn from these**, then Memory (`packages/quality/src/learning.ts`, `GET` and `POST /v1/memory-suggestions`). A review rejected with only a reason is not used |
| **Prompt proposals** | A model suggests a better prompt; replay scores before and after; a person approves | Section 7 |
| **Failure clusters** | Groups failed and corrected runs by cause | Section 9 |
| **Hardness** (how often a case fails across versions) | **Not built.** Test results per bundle are stored, so it could be computed | |
| **Blueprint library** | Five ready-made, tested workflows by business type, each a folder with `blueprint.yaml`, `workflow.yaml`, `README.md`, `prompts/`, `fixtures/`, `tests/cases.yaml`, extra components and fake outside systems: `order-intake` (10 cases), `invoice-matching` (7), `support-ticket-triage` (7), `lead-qualifying` (6), `document-intake` (7). The `code-change` folder (7 cases) is not in the library | `blueprints/`; `pnpm blueprints` (list), `pnpm blueprints search <words>`, `pnpm blueprints run [name]`; `GET /v1/blueprints`. `BlueprintRegistry` (`packages/blueprints`) searches by business type, by components used and by free text, and `closest(text)` starts the Ask AI interview. `docs/blueprints.md` reports every case passing; For this document only the blueprint list and `pnpm demo` were run, not the full blueprint run |

Rules every blueprint follows: actions are idempotent; nothing reaches a customer on its own (support replies are suggestions, leads are filed not contacted); a box declares the connections it may use; models are asked for a shape and checked; prompts are seeds; a person decides what is risky.

## 15. Flow diagrams

### Interview to generated files

```mermaid
sequenceDiagram
  actor Owner
  participant Web as Console web app
  participant Srv as Console server
  participant Reg as Blueprint registry
  participant AI as Chosen AI provider
  participant Gen as Generators, no AI
  participant FS as Client folder
  Owner->>Web: Describe the process, press Start
  Web->>Srv: POST /api/interviews
  Srv->>Reg: Find the closest blueprint by text
  Reg-->>Srv: Starting spec
  Srv->>AI: Turn 1 with catalog, spec and checklist
  AI-->>Srv: JSON with say, spec_patch and questions
  Srv->>Srv: Validate the patch, drop repeated questions, redraw the canvas
  Srv-->>Web: Questions and the workflow so far
  loop Until the owner is happy
    Owner->>Web: Answer
    Web->>Srv: POST /api/interviews/id/turn
    Srv->>AI: One call, only what changed in a session
    AI-->>Srv: JSON reply
  end
  Owner->>Web: Write the workflow
  Web->>Srv: POST /api/interviews/id/generate
  Srv->>Gen: The spec
  Gen->>FS: workflow.yaml, schemas, contracts, prompts, cases, README, spec.json, manifest
  Srv->>Srv: Compile check in plain words
  Srv-->>Web: Files written and the compile result
```

### Build it

```mermaid
sequenceDiagram
  actor Owner
  participant Srv as Console server
  participant Box as Working copy
  participant AI as Claude Code, Codex or API
  participant Chk as Checks
  participant Fold as Client folder
  Owner->>Srv: Build it
  Srv->>Box: Copy the folder, add BUILD_TASK.md and reference files
  Srv->>AI: Ask for extra test cases, once per box
  AI-->>Srv: Normal, edge and bad input cases
  Srv->>Box: Add them to tests/cases.yaml
  loop Until no check fails, at most 1 run and 3 repairs
    Srv->>AI: One run for all boxes that need code, or the failing check lines
    AI->>Box: Write component.ts files
    AI-->>Srv: Summary, tokens and cost if reported
    Srv->>Chk: List changed files, flag strays
    Srv->>Chk: tsc type check and code rules
    Srv->>Chk: Load each component and run its cases
  end
  Chk-->>Owner: Attempts, checks, untested list, cost and diff
  alt Accept (a failed check needs a reason)
    Owner->>Srv: Accept
    Srv->>Fold: Copy the allowed files
    Srv->>Srv: Load the components into the registry
  else Reject
    Owner->>Srv: Reject
    Srv->>Box: Delete the copy
  end
```

### A run with a review pause and resume

```mermaid
sequenceDiagram
  participant In as Ingress
  participant Q as Queue
  participant W as Worker
  participant E as Engine
  participant DB as Database
  participant API as Control API
  actor P as Person
  In->>DB: Create run row and run.requested
  In->>Q: Enqueue start with a dedupe key
  W->>Q: Claim the message
  W->>E: process run
  E->>DB: Pin the bundle, run.started
  E->>DB: Each box through the harness, events, node_runs, checkpoint
  E->>DB: Review box inserts a reviews row and review.asked
  E->>DB: run.waiting, status waiting
  W->>Q: Complete the message, the worker lets go
  P->>API: Answer in the console, an email link, a Slack button or MCP
  API->>DB: Mark the review answered, one winner
  API->>Q: Enqueue resume with dedupe key resume and review id
  W->>Q: Claim the resume
  W->>E: process run with the answer
  E->>DB: Load the checkpoint, run.resumed
  E->>E: The review box returns the answer and the run continues
  E->>DB: run.finished with cost and output
```

### Deploy, promote and roll back

```mermaid
flowchart LR
  F["Client folder"] -->|Deploy as draft| D["New bundle labelled draft"]
  D -->|Run a test and Run now| S["Test score on the bundle"]
  S -->|Owner moves the label| ST["staging"]
  ST -->|Agency owner moves the label| L["live"]
  L -->|Roll back| P["Previous live bundle"]
  L -.->|canary share of new runs| C["canary bundle"]
  R["Run starts"] -->|pinned to the bundle behind the label| L
```

### A prompt change and its proposal

```mermaid
flowchart TD
  A["Edit a prompt on a box: new version, label draft"] --> B["Make live: the live label moves"]
  A --> C["Deploy as draft or retune: a new bundle pins the version"]
  C --> D["Run now: replay the test cases, bundle score"]
  D --> E{"Score at least the live score"}
  E -->|yes| F["Owner moves the bundle to staging then live"]
  E -->|no| G["Stay on draft and edit again"]
  H["Request a proposal: a model suggests a better text"] --> I["Replay the cases before and after, store both scores"]
  I --> J{"A person decides"}
  J -->|approve| K["New version under label proposed, no bundle, no label moved"]
  J -->|reject| L["Closed"]
  K --> C
```

### Rerun from a box with another model

```mermaid
sequenceDiagram
  actor Owner
  participant UI as Run detail
  participant Srv as Console server
  participant Dep as Deployments service
  participant Eng as Engine
  participant GW as Model gateway
  Owner->>UI: Rerun from here, choose model B
  UI->>Srv: POST rerun-box/estimate
  Srv-->>UI: Cost of this box and the later boxes
  Owner->>UI: Confirm
  UI->>Srv: POST rerun-box
  Srv->>Dep: retune the bundle with the box model set to B
  Dep-->>Srv: New bundle, no label moved
  Srv->>Eng: replay the source run on the new bundle
  Eng->>Eng: Earlier boxes are answered from the recording
  Eng->>GW: This box calls model B for real
  Eng->>Eng: Later boxes use the record, or call a model if their input changed
  Eng-->>Srv: New run in replay mode with the original as parent
  Srv-->>UI: Result and a comparison with the original
```

### A desktop start and the first project

```mermaid
sequenceDiagram
  actor Owner
  participant Exe as Code Hands AI shell
  participant Srv as Server child process
  participant Win as Window
  participant Git as git
  Owner->>Exe: Start the app
  Exe->>Exe: Take the single-instance lock, make a launch secret
  Exe->>Srv: Spawn the server with the secret and a free port
  Srv->>Srv: Open the database, migrate, create the owner if none
  Srv->>Srv: Start the worker, schedules and alert check
  Srv-->>Exe: Ready line with the port
  Exe->>Srv: POST /desktop/session with the secret
  Srv-->>Exe: Session token
  Exe->>Win: Load the console with the session cookie
  Win-->>Owner: Projects screen
  Owner->>Win: New project
  Win->>Srv: POST /api/projects
  Srv->>Git: git init, write the scaffold, first commit under your identity
  Srv-->>Win: Project open, Home
```

## 16. Real, stubbed or untried

Status words: **Built and tested with fakes** (works in tests and the walk-throughs with stand-ins; never touched the real thing), **Tried for real** (run against the real thing at least once), **Stubbed** (a stand-in is what runs), **Not built** (designed or mentioned only).

| Capability | Status | Notes |
| --- | --- | --- |
| Workflow IR, compiler, LangGraph graph | Built and tested with fakes | `packages/runtime/test`, `tests/phase0.test.ts` |
| Harness, recording, replay, budgets, policy | Built and tested with fakes | Replay proven by counters on the ERP database, ERP API and model |
| Review pause surviving a restart | Tried on real Postgres | Closed and reopened embedded database in the tests; by hand on a real Postgres 18 that was restarted while the run waited. An answer that comes before the pause is saved is kept and applied |
| Crash recovery (next worker continues, cut-off box repeats with the same key) | Built and tested with fakes | `tests/harness.test.ts`. A sweep every minute moves on runs lost between two writes; one lost for more than 7 days is marked failed (`tests/recovery.test.ts`). `tests/load.test.ts` kills a real worker process with jobs in hand and passed on a local Postgres 18 |
| For-each | Built and tested with fakes | One item at a time unless the box sets `parallel` (2 to 8). Refused when the loop can wait for a person (a review or a long-running agent), has an Action or a cycle, or uses `retry_for`; a code box that writes through a connection is not detected. No nesting |
| Box time limit | Built and tested with fakes | A try over its `timeout` is told to stop through `ctx.signal` and its late answer is never recorded; the process of a client's own box is ended. The time starts when that box has its process, not while it waits in line. Cancelling a run gives the working box the same signal. A statement or email already being sent cannot be recalled; Gmail is checked once more right before the mail goes out |
| A client's own boxes run apart | Built and tested with fakes | A box from a client folder runs in a process of its own, with no file access and none of the server's environment, under `pnpm start`, in the desktop app and on a server (`packages/builder/src/isolation`). A box is known only to its workspace and cannot take the name of a library box. `AP_BOX_ISOLATION=off` puts boxes back inside the program, except on a server stack. It does not block the network and is not a defence against hostile code. Run on Windows only: not on Linux, macOS or in the Docker image |
| Run queue | Built; races tried on real Postgres | `PgQueue`. A worker does 4 runs at once and serves the workspace with the fewest runs in hand first; a stopping worker hands long runs back after 20 seconds without spending a try. A failed job gets five tries, 5 seconds to 5 minutes apart. `tests/postgres-races.test.ts` (two workers on one run, one event twice, two reviewers on one review) passed against Postgres 16 in a local container and against a local Postgres 18, and skips without `AP_TEST_POSTGRES_URL`; its CI step has not run yet. pg-boss: not built |
| Saved steps (checkpoints) | Built and tested with fakes | Only the last two of a run are kept, and none once it is over. A daily pass removes other rows nothing reads (`tests/checkpoints.test.ts`, `tests/housekeeping.test.ts`) |
| Load | Tried once on real Postgres | `tests/load.test.ts` (a year of history, many workspaces, a killed worker) passed on a local Postgres 18 and, with fewer live runs, on the embedded database. The limits it holds were set on one PC; its CI step has not run |
| Real Postgres | Partly tried | On a local Postgres 18, under a login that is neither superuser nor `BYPASSRLS`: the row-level security, adapter, race, review queue, paging, test-run, cancel, webhook, mail intake, alert and repeated-migration tests pass, and a run waited for a person, survived a server restart, was approved and finished. On Postgres 16: migrations, owner, backups in CI (run `47070503898`) and the race tests. The whole suite on real Postgres is the CI job `postgres-tests`, which has not run yet |
| Choosing the database | Built and tested with fakes; check tried on real Postgres | The owner's **Database** screen tests a connection string (reachable, version, rights, row security) and saves it, encrypted, for the next start. `DATABASE_URL` wins. Data does not move. `pnpm ops` and the other command line tools read only `DATABASE_URL`. The packaged desktop app has not been run with it |
| Hidden values in recorded runs | Built and tested with fakes | Run history, events and answered reviews show markers such as `[REDACTED_EMAIL]`; the real values are kept sealed beside them for replay and for an open question. Each workspace has its own policy. Patterns miss things, and a run recorded before this is unchanged ([docs/recording-privacy.md](docs/recording-privacy.md)) |
| The key for hidden values | Built and tested with fakes | The start stops when the key is missing or is not the one the database was sealed with; `AP_ACCEPT_NEW_EXECUTION_KEY=1` goes on without the old values (`tests/execution-key.test.ts`). Not run against a real Postgres |
| Client data tables | Built and tested with fakes | Declared in `tables.yaml`; only the agency owner applies the SQL that was shown; `tenant_id` and row level security; boxes use only `table-insert`, `table-find`, `table-update`. No removing, extra indexes or foreign keys; the console does not show the rows; Ask AI does not write the file |
| Row-level security | Tried on real Postgres | `tests/rls.test.ts` passes on a real Postgres 18 under a normal login, and on the embedded one |
| Prompt store, labels, customer layers, memories | Built and tested with fakes | Screens: version history with a comparison and going back, customer text (add and edit; it cannot be removed on screen), Good or Bad on a finished run. Deploy as draft never replaces a screen edit with an unchanged file, and asks when both changed (section 7) |
| Learning loop (corrections and fail marks to a proposed memory) | Built and tested with fakes | Feedback, **Learn from these**, then approve or reject on Memory. No rule has been written by a real model. The stand-in models cannot write one, so the request fails with a plain message and stores nothing |
| Bundles, labels, score gate, promote, rollback, canary | Built and tested with fakes | Shadow mode: not built. Pinning library versions per workflow: not built |
| Test sets, judges, proposals, clusters, alerts, schedules, cost dashboards | Built and tested with fakes | Cases from live runs, by hand or imported (JSON, CSV), with per-field scoring rules. A case with no recording that needs an outside answer or a person scores 0 as "cannot be checked". A case whose run was purged is left out of the score and of the go-live gate. Draft, staging and test runs never count in costs, success rates, alerts or client views. Proposals and cost estimates use only recorded cases. Hardness: not built; no paging service |
| Ask AI interview, generators, compile check | Built and tested with fakes | Scripted provider and golden files; the interview has never run on a real provider in any test |
| Build it | Built and tested with fakes | Extra AI-written test cases, code rules, repair attempts, an accept gate and recorded tokens and cost. Scripted provider and fake executables; the type check really runs. Real Claude Code, Codex and API never called by a test, so how good the code is with a real AI is not known. `pnpm build:eval` measures it and has only run with prepared answers |
| Anthropic and OpenAI-compatible model providers | Built, never called | Tested with a stub `fetch` and a local stand-in HTTP server. Request options follow `packages/core/src/model-facts.ts`, and a refused option is dropped and the call tried again; an input too large for the model fails or goes to the fallback before the call (the count is a low estimate); Claude calls use prompt caching and cached tokens are recorded and priced. Request shapes and figures come from public documentation only |
| Claude Code and Codex CLIs | Readiness checked only | `--version` and auth status; flags read from `--help`. Whether the owner has pressed Test since: not verified |
| Console web app | Tried for real in a browser | `pnpm console:walk` drives Chrome over every screen at two widths and two themes with stand-ins |
| Desktop app | Tried for real, with stand-ins | `pnpm desktop:verify` passed 40 of 40 against the packaged exe on 24 December 2026, shortly before the last branches were joined, among them an empty data folder that gets to a finished test run and a project box that runs apart. Unsigned, no installer, no auto-update |
| Desktop GitHub create and push | Stubbed | A stand-in `gh`; the tests pass on Windows and on the Linux CI runner |
| Accounts, sessions, invitations, reset | Built and tested with fakes | The owner can change roles, remove access, disable people and hand out reset links on screen. A suspended workspace starts no runs, from webhooks, Slack or mail either. Too many wrong passwords lock an account or an address for a while (counted in memory, per process). SMTP TLS paths and real GitHub or Google sign-in never run |
| Two-step sign-in | Built and tested with fakes | Codes from an authenticator app, recovery codes, a rule that requires it, and a way back after a lost phone (`tests/two-factor.test.ts`). Never tried with a real authenticator app or behind a real HTTPS proxy. Email answer links and Slack buttons do not ask for the code |
| Guest visit | Built and tested with fakes | Off unless `AP_GUEST_LOGIN=1`. A guest only reads a sample workspace ([docs/accounts.md](docs/accounts.md#guests)) |
| Connectors (REST, SQL, Gmail, SMTP, HubSpot, Odoo, Business Central, Slack, WhatsApp) | Built and tested with fakes | Docs-verified; none ever run against a real account. WhatsApp only sends. Cloud metadata addresses are refused, and a secret goes only to the address of its own connection. A connection or trigger that no live workflow uses can be removed on screen |
| Mailbox polling in a running server | Built and tested with fakes | The process that runs the timers (`pnpm start`, the desktop app, `pnpm api`, `ops api`) polls Gmail for enabled email sources, beside schedules, alert rules, review notices and the retention purge. A message that cannot be taken in is tried again without holding up the rest, and raises one alert after ten polls. IMAP is not polled; never run against a real mailbox |
| Telling reviewers that a run waits (email, Slack webhook) | Built and tested with fakes | Set up per workspace under **Alerts**, with a test message; once per review and recipient, for live runs only. A notice cut off by a stopped server is sent again after 15 minutes. No real email or Slack message has been sent |
| Queue triggers (RabbitMQ) | Not available | The code runs against a fake broker only and no process starts it; the API refuses a trigger of this kind. Reading mail over IMAP is not available either |
| Review answers from email links and Slack buttons | Built and tested with fakes | Off until the owner turns them on. Never run against real Slack or a real mail provider. WhatsApp answers are not available |
| MCP server and MCP tool sources | Built and tested with fakes | Not tried with a real client; tool sources not configurable from the console |
| Document reading | Tried for real (Docling), tested (JavaScript readers) | Docling needs Python and several GB; page-link data has no screen |
| Local coding-agent runner (`LocalRunner`) | Stubbed | Fake agent; no server wires a real one, so the `code-change` blueprint is not offered; real CLI output formats never parsed |
| Vault | Built and tested with fakes | Environment and encrypted file. A connection may only name its own typed secret or an `AP_CONNECTION_` variable. A server stores typed secrets only when `JIFFY_VAULT_KEY` is set; otherwise it reads them from its environment. Cloud secret manager: not built |
| Object storage | Built (local folder, memory) | S3 or R2: not built |
| Long-running agent | Built and tested with fakes | Scripted models; no UI |
| Observability: events, run views, rollups, alerts | Built and tested with fakes | Server logs are one JSON line per event with known secret shapes masked, and a request id. OpenTelemetry or tracing: not built |
| Telling the operator that something stopped | Built and tested with fakes | Workers, timers, the database, the queue, failing runs, disk and backup age are checked every minute and told by Slack webhook, email or an outside ping. `pnpm ops status` and `GET /metrics` show the same. No real Slack, mail, ping service or Prometheus has been used |
| Retention purge | Built and tested with fakes | Per workspace, off until the owner turns it on under **Data retention**; the timers purge every 10 minutes and write an audit entry. Rows in client data tables are never purged |
| Docker Compose stack | Built; not started since these changes | The CI job `compose-smoke` (`tools/compose-smoke.mjs`) starts it, runs a workflow that waits, restarts, approves, backs up and restores; no run of that job on this version is known here. Its API steps pass in a test without Docker (`tests/compose-smoke.test.ts`), and once by hand with the image's own commands (`migrate`, `api`, `worker`) as plain processes on a local Postgres 18, restart included. The image, the ingress and the volumes, `./clients` among them, have not been tried |
| What a hosted stack does | Built and tested with fakes | It runs workflows, takes reviews, connects systems, signs in to Gmail, imports a workflow made elsewhere and loads the client folders in `clients/`. Building stays on your own machine (Ask AI, client folders, AI settings, the Database screen), and the console says so there. The sign-in throttle is per process |
| Backups | Tried on real Postgres | `deploy/backup.sh` and `deploy/restore.sh` took a dump from one Postgres 18 to a new, empty one: same rows, and a waiting run was approved and finished there. The restore test passes in CI against Postgres 16. A JSON backup restores into this version also when it lacks newer columns (tested with a backup cut down to look older, not with a real old file). Not yet tried inside the compose stack |
| Upgrading an old data folder | Tried once by hand | A data folder made with the version before this work (finished, draft and waiting runs, a scored test case, an alert rule with a Slack address, a plain Anthropic key) opened with everything there; the waiting run was approved and finished; the key and the address moved to the encrypted stores. No test repeats this, and it was not repeated with the changes of December 2026 |
| Upgrading and releasing | Built, never run for real | `deploy/upgrade.sh` backs up first and goes back when the upgrade fails; a database changed by a newer version in a breaking way is refused. The release workflow builds the image and the desktop zip and starts the packaged app before it makes a draft. Neither has run outside tests |
| CI | Partly run | An earlier version passed the check, image and Postgres jobs on `fix/ci-green`. The jobs `secret-scan`, `compose-smoke` and `postgres-tests`, and the load step, have no run known here (section 12) |
| Two planes with a narrow API between them | Not built | One process; the layering exists |
| Database per client | Not built | The `Database` port allows it |
| Client code in its own repository per client | Not built | Folders in this repo or in a desktop project |
| Single sign-on (SSO) | Not built | |

### Known limits and open issues

- In the console, DeepSeek, OpenAI and compatible keys saved in AI settings also pay for workflow steps assigned to that provider. The saved Anthropic key serves the builder. Configure ANTHROPIC_API_KEY on the worker for Anthropic workflow calls.
- A box's model is set on the client folder screen (**Box model policy**); the Workflows screen only shows it (section 8).
- A prompt edited on a screen is not written back into `prompts/*.md` (section 7).
- Nothing chunks or summarises a long input. Cached tokens are recorded for workflow runs, not apart for the builder's calls. Ask AI interview turns record no tokens or cost (Build it does).
- Page links have no screen.
- Build it: the code rules and running a box apart are not a security boundary against hostile code. A box can reach the network.
- With 4 runs per worker and 4 per workspace, one workspace with four long runs fills a single worker.
- A client's page of a finished run shows markers in the result where a value was hidden.
- A review answered with corrections and then, by a second person, approved without any: the second person is told the answer was taken, and the run uses the first one's corrections.
- Connecting Gmail from the packaged desktop app has not been tried. The sign-in must finish in the browser that started it, and links inside Google's pages may open in the system browser instead.
- A client user's run page does not say when a workflow uses pretend systems; the agency's own run page does.
- On Home, the "Run a test" step stays open after running a blueprint's sample.
- When Gmail was not polled for so long that Google dropped its history (about a week), only the newest 50 messages are looked at again.
- Nothing stops a job that hangs in the worker; `/readyz` of the worker shows how long the current one has been going.
- A test case marked from a run with a hand-given expected output outside `nodes` exports but cannot be imported again (API and CLI only).
- Known engine issues written down on purpose in `docs/review.md`: a paused box counting a step again on resume, memory `uses` counted for retries, and the exit being called `port` in code and the database. The same page says which of the others are fixed.

## 17. The design document versus the built system

`docs/architecture.md` is the early design (status "draft for discussion"). Checked point by point against the code:

| Design said | Built system |
| --- | --- |
| Two planes (control and data) talking through one narrow API | The layering exists; both planes are one process, and no narrow API exists |
| Workers: one pool per live bundle | One worker pool; any worker runs any bundle, and the engine compiles a bundle once and caches it in memory (`RunEngine.compileFor`) |
| A bundle holds built code (an image or package), the compiled IR, a tuning snapshot and a test score; CI builds it from a commit | A bundle holds the IR, a `code_ref` text, the sources of its custom components, a snapshot of prompt version ids and per-box settings, and a score. No CI step makes bundles; the platform creates them (`Deploy as draft`, the API) |
| Prompt change creates a new bundle that reuses the same image | True in effect (`retune`), but nothing makes the new bundle automatically; a person or a Deploy as draft does |
| Event list of 18 types | 24 types: adds `run.failed`, `call.http`, `runner.event`, `budget.exceeded`, `policy.blocked` and `audit`; `memory.proposed` and `audit` are declared but never written |
| Run tables are views over the event log | `runs` and `node_runs` are written directly alongside events; rollups, the stream, replay and clusters are built from events |
| Logs and traces with OpenTelemetry, run id as trace id | JSON log lines that carry the run id; no tracing |
| Alerts can page someone or roll back automatically | Alerts go to the console, email and Slack; automatic rollback is opt-in per rule; no paging |
| Builder runs an AI agent in a sandbox, opens a pull request on the client repo, CI builds a bundle, a person merges | Builder works in a copy under the data folder; Accept writes into the folder; no pull request, no CI bundle, no merge step. The only "pull request" is a workflow box in the `code-change` blueprint, run against a fake code host |
| Code tab shows code at the live commit from GitHub and edits make a pull request | The Code tab reads the file from the client folder on disk (library code is read-only) and Save writes the file and checks it; no commit, no pull request |
| The UI writes `workflow.yaml` as a commit | The canvas editor writes the file on disk; nothing commits it |
| For-each fans out with `Send` | A cursor loop, one item at a time or up to 8 at once with `parallel`; no nesting |
| Rerun from a box forks from a saved checkpoint | Replay in a new run with a recorder that answers calls from the record; needs no old checkpoint (`docs/spikes.md`) |
| Shadow mode and "hardness" from recording | Not built; recording and replay are, canary is |
| Moving a waiting run to a newer bundle when the state shape is compatible | Not built; runs finish where they started |
| Prompt resolution: bundle version, customer text, approved memories, then values | Built as designed; only the base version is frozen by the bundle, the layer and memories are read at run time |
| Model gateway with fallback, timeouts, cost, hosted and local models, our own fine-tuned models | The gateway supports fallback, timeouts and catalog-based cost estimates. Local or fine-tuned models served through Chat Completions can use the compatible endpoint and a catalog entry (section 8b). |
| Adapters for Postgres, MySQL, HTTP, RabbitMQ, S3 or R2, a model gateway, a mailbox | Postgres (and PGlite), MySQL and SQL Server (read-only, in `connectors`), HTTP, fake RabbitMQ, local folder and memory storage, a gateway, Gmail, IMAP and SMTP. No S3 or R2 |
| Secrets in a vault | A `Vault` port with environment and encrypted-file adapters; no cloud secret manager |
| Choice per client: shared database with RLS, or their own database | Shared with RLS only |
| Retention per client and redaction before data leaves the data plane | An age the owner sets per workspace, purged on a schedule (30 and 90 days by default); recorded values are redacted with markers |
| Memory limit on the Memory screen | A constructor option, not stored |
| Tables listed (`deployments` and others) | `deployments` is three tables (`bundles`, `bundle_labels`, `label_history`); a fresh database has 78 tables in all |
| Repos: the platform plus one private repo per client | Client folders in the `clients/` folder beside the code (ignored by git) or in a desktop project (its own git repository) |
| Phase 0 proofs | All five are tests (`tests/phase0.test.ts`, `tests/order-intake.test.ts`) |
| "Nothing AI writes reaches live without a merge and a passing test set" | Nothing AI writes reaches the folder without Accept, a running deployment without Deploy, or live without an owner moving the label. A passing test set is advice in the UI, not enforced for accepting code |

## 18. How to extend it, glossary and reading order

### How to extend it

`docs/extending.md` has checklists that name the exact files, and `tests/extending.test.ts` keeps them honest (the `claim-check` workflow was built by following them literally). In short:

| To add | Do |
| --- | --- |
| A component | One file `packages/components/src/<folder>/<name>.ts` with `defineComponent`, one `import` and one array entry in `packages/components/src/index.ts`, and a test. A client repo passes `createPlatform({ components })` instead |
| A component kind | One line in `KIND_INFO` (`packages/core/src/component.ts`) and a folder; only a kind that changes how the graph is built also touches `compile.ts` and `graph.ts` |
| A tool | A file in `packages/components/src/tools/`, one line in `packages/components/src/tools/index.ts`; a tool that needs a new service adds it to `ToolServices` in `packages/ports/src/index.ts` and one line in `toolServices` in `apps/control-api/src/platform.ts` |
| An adapter | Implement the port in `packages/adapters/src`, import only `core` and `ports`, plug it in through `createPlatform` options |
| A connection kind | Write the driver and pass `createPlatform({ drivers })` |
| A trigger | A `triggers/` component for the payload, and an ingress method that calls `ingress.accept` with a dedupe key |
| A workflow | `workflows/<name>/workflow.yaml`, validate it, deploy it, give it prompts, models and connections |
| A blueprint | A folder in `blueprints/` and a line in `blueprints/index.ts`; `tests/blueprints.test.ts` compiles it and runs every case |

### Glossary

| Term | Meaning |
| --- | --- |
| Action | A box kind that changes something outside (creates an order, sends mail). Policy rules apply to it and replay gives it a stand-in answer |
| Adapter | A real implementation of a port (Postgres, fetch, the model gateway) |
| Agency | The company that builds and runs agent systems: owner and builders |
| Agent | A box kind that uses a model to read or decide; `long-agent` is the long-task variant |
| Alert rule | A stored check on rollups (success drop, slow box, review waiting, connection failures, budget) with channels and a cool-down |
| Ask AI | The interview screen that builds a spec from a conversation |
| Ask with | The choice of AI used to build: Anthropic API key, Claude Code CLI, Codex CLI |
| Audit log | The `audit_log` table of control-plane changes |
| Blueprint | A ready-made, tested workflow for one business problem |
| Box | One node of a workflow, an instance of a component |
| Box retry | The harness running a box again with feedback inside one step |
| Bundle | An immutable deployment: compiled workflow, code reference, tuning snapshot, test score |
| Call broker | The part of the runtime that records or replays every outside call |
| Canary | A label that gets a share of new live runs |
| Checkpoint | A saved copy of the run state after each box, used to resume |
| Client folder | `clients/<workspace>/<name>/`: everything Generate writes |
| Client view | The screens and routes a client sees: status, runs, questions, costs, no code |
| Component | The code of a box: a contract and one function |
| Connection | A named outside system with a kind, settings and a secret name, per environment |
| Console | The web app and its local server |
| Contract | A component's config, input and output shapes (Zod) |
| Control plane, data plane | The design's split of "always ours" and "runs near the client's data"; one process today |
| Customer layer | Extra prompt text for one customer, added at run time |
| Dedupe key | A value that identifies an incoming event so a repeat starts no second run |
| Desktop mode | The stricter server mode only the desktop app turns on |
| Draft, staging, live | Bundle labels (and prompt labels) |
| Event | One row of the append-only log |
| Exit | A named way out of a route, decision or review; called `port` in code and the database |
| Fake, stand-in | A test double: the fake model, fake ERP, fake mailbox, fake coding agent |
| For each | A box that runs its body once per item of a list, one at a time unless `parallel` is set |
| Gateway (model) | The one place every model call goes through: provider choice, timeout, fallback, cost |
| Generator | Fixed code that turns the spec into files, with no AI |
| Harness | The steps wrapped around every box |
| Idempotency key | A value derived from run, box and visit that an Action passes on so a repeated step does no second write |
| Interview | The Ask AI conversation; its state is a JSON file |
| IR | The checked model a `workflow.yaml` is read into |
| Judge | A model-graded check on one box, calibrated against people |
| Label | A name (`draft`, `staging`, `live`, `canary`) pointing at a bundle or prompt version |
| Layer rule | The import rules enforced by `pnpm lint:layers` |
| Local runner | `LocalRunner`: runs a coding agent in a private clone and returns a diff |
| MCP | Model Context Protocol: how tools are shared between programs |
| Memory | An approved rule or fact added to prompts |
| Migration | A SQL change recorded in `schema_migrations` |
| Mode | `live`, `test` (draft, staging and console test runs: they run for real but never count) or `replay` on a run |
| Needs code | A box whose component does not exist yet |
| Node run | One row of `node_runs`: one box visit |
| Policy | A stored rule that blocks or requires review for an Action |
| Port | An interface the core depends on (hexagonal sense); also, in code, an exit |
| Project | The desktop app's folder with its own git repository |
| Prompt | Text for a model, stored as versions under keys |
| Proposal | A model's suggested prompt, scored by replay, approved by a person |
| Queue | The Postgres table of run jobs |
| Replay | Running a past run's input again, answering outside calls from the record, with a change |
| Rerun from a box | Replay with another model or prompt for one box |
| Review | A box that pauses the run until a person answers |
| RLS | Row-level security: the database refuses another tenant's rows |
| Rollup | Per box and hour numbers built from events |
| Route | A box that picks one exit from several |
| Run | One execution of a workflow, with an id |
| Run state | Everything a run has produced so far, saved as a checkpoint |
| Schedule | A cron or interval that starts runs |
| Score gate | The advised minimum test score before going live |
| Seat | A person's role, and for client roles a workspace |
| Spec | The JSON document the interview builds |
| Step retry | The queue running a failed step again after a crash |
| Tenant | A workspace; every row carries its id |
| Tool | A function a box may call through `ctx.tools.call`, recorded and replayed |
| Trigger | The box that starts a run |
| Vault | Where secrets live: environment and an encrypted file |
| Visit | One pass of a box (a box in a loop or for-each has several) |
| Workflow | `workflow.yaml`: boxes, arrows and mappings |
| Workspace | One client |

### Reading order for the other documents

1. `README.md` (what is in the folder).
2. `docs/console.md` and `docs/desktop.md` (how you use it).
3. `docs/builder.md` (Ask AI and Build it).
4. The design document `docs/architecture.md` (why it is shaped this way; section 17 shows where it differs).
5. `docs/accounts.md`, then `docs/api.md` (people, roles and every route).
6. `docs/operate-screens.md` and `docs/quality.md` (running and improving).
7. `docs/connectors.md`, `docs/blueprints.md`, `docs/long-running.md`.
8. `docs/deploy.md`.
9. `docs/extending.md`, `docs/review.md`, `docs/spikes.md`.
10. Background: `docs/reading.md`, `docs/open-source.md`; screens: `docs/design-system.md`.
