# The Code Hands AI console

The web app for the agency and its clients. It runs on one machine on top of the control API (real sign-in, roles and workspaces), adds the Ask AI builder, and starts everything one machine needs.

## Start it

```bash
pnpm install
pnpm start          # builds the web app, then starts the API, the workers, the timers (schedules, mail, alerts, review notices) and the console on http://127.0.0.1:8788
```

Add `--no-open` to keep the browser from opening. Other commands:

```bash
pnpm console:build  # build the web app only (apps/console/dist)
pnpm console        # start without building (needs a build)
pnpm console:dev    # Vite dev server on :5188, forwarding /v1 and /api to :8788
```

Environment: `PORT`, `JIFFY_DATA_DIR`, `JIFFY_CLIENTS_DIR`, `JIFFY_OWNER_EMAIL`, `JIFFY_OWNER_PASSWORD`, `ANTHROPIC_API_KEY`, `AP_API_KEY` (a machine key for scripts), `DOCLING_PYTHON` (reading scans), and the names of the secrets that connections point at. `JIFFY_CLIENTS_DIR` and `JIFFY_DATA_DIR` can be folders outside the repository: custom components load and type-check there too. The server listens on `127.0.0.1` only, refuses other `Host` values and refuses writes from other sites.

### The login the first start creates

On the first start (no users yet) one **agency owner** is created: `owner@codehands.local` (or `JIFFY_OWNER_EMAIL`). An installation made before this name was chosen keeps `owner@jiffy.local`. Its password is `JIFFY_OWNER_PASSWORD` when that is set. Otherwise one is generated and saved to `.data/console/first-login.txt` (outside git, and never printed, because output often ends up in a log; the file is deleted when you change the password). Lost it: stop the console (the built-in database takes one program at a time), run `pnpm ops reset-link --email owner@codehands.local --data-dir .data/console/platform`, and start the console again before you open the link.

## Who sees what

| Who | Sees |
| --- | --- |
| Agency owner | Everything: all client workspaces (switcher in the sidebar, "New client workspace"), the builder, going live, AI settings and the saved key, alert rules, budgets |
| Agency builder | The builder and the operating screens; cannot put a bundle live, or change AI settings, alert rules or budgets |
| Client admin, client staff | Their own workspace only, and only the client view: overview, runs, the questions waiting for them (they can answer), costs. Data is shown as labelled rows, rejecting asks first, and only workflows that are live or have really run are listed. A client admin can stop a run that is working or waiting. `AP_SUPPORT_CONTACT` is shown as who to ask for help. No code, prompts, wiring or other clients |

Sign-in, accept-invitation (`/accept-invite?token=`) and reset-password (`/reset-password?token=`, asked for under "Forgot your password?") are pages of the console. Where GitHub or Google sign-in is set up, sign-in and accept-invitation also show a button for each, and a failed one says why. Without a mail server the agency owner reads the link from `GET /v1/outbox` or `pnpm ops outbox`.

When an account has two-step sign-in on, or the installation requires it, the sign-in page asks for the code from an authenticator app (or a recovery code), and sets it up first where needed: a QR code drawn in the browser, the key to type by hand, and ten recovery codes shown once. This follows a password, an invitation, GitHub or Google (`#/two-step`). "Sign-in and security" in the account menu turns it on or off, makes new recovery codes, and lists where you are signed in, with a button to end each one or all others. The desktop app has no sign-in page and no such item. How it works on the server: [accounts.md](accounts.md).

## What is stored where

| What | Where | In git |
| --- | --- | --- |
| Client folders written by Ask AI | `clients/WORKSPACE/NAME/` | no: they hold a client's own work and this repository is public, so everything here except the sample is ignored. Keep them in a private repository of your own |
| Database (embedded Postgres) and stored files | `.data/console/platform/` | no |
| A Postgres saved on the Database screen (encrypted) | `.data/console/database.enc.json` and `database.key` | no |
| Interviews, build records, sandboxes | `.data/console/interviews/`, `.data/console/tenants/WORKSPACE/` | no |
| Settings | `.data/console/settings.json` | no |
| A saved AI API key, encrypted | `.data/console/ai-keys.enc.json` (key in `ai-keys.key`) | no |

## Screens

| Screen | What it does | Backed by |
| --- | --- | --- |
| Home | The first screen: one next step, a first-run checklist that follows what really exists (AI provider ready, project or client workspace other than Demo, interview, generated files, a built box, a deployed and run sample, a live version), what needs you (reviews, failed runs, alerts, prompt proposals, folders that do not compile) and the busiest workflows. On a server the owner gets the server's list instead: client workspace, import a workflow, connect its systems, make it live, invite the client | `/api/ai`, `/api/interviews`, `/api/clients`, `/v1/workflows`, `/v1/runs`, `/v1/reviews`, `/v1/alerts`, `/v1/prompt-proposals`; on a server `/v1/workspaces`, `/v1/connections`, `/v1/components`, `/v1/members`, `/v1/invitations` |
| Workflows | Deployed workflows and client folders | `/v1/workflows`, `/api/clients` |
| Ask AI | The interview, the checklist, the canvas, generate, fix. Lists what each turn changed, keeps locked and built boxes out of the builder's reach, and asks before Generate changes the contract of accepted code (that box then needs a new build). It adds a new workflow (from the closest blueprint, one you pick, or a blank start) or changes one you have, and knows the connector library and that PDF, Word and Excel can be inputs | `/api/interviews/*`, `/v1/blueprints` |
| Workflow | One page with tabs. Canvas (your files, the draft or the live version; the settings of a step or an arrow open beside it), Code (the files of the folder, what each is for, the step it belongs to, "Get the code" when there is no folder yet, and Open in VS Code, Folder, Claude Code or Codex for the owner on this computer), Prompts, Tests, Runs, Versions, Settings. Build it, diff, accept or reject, deploy as draft (which then says what still needs a test connection), Run a test (on a real test connection only after "Run once against your test system" and a confirm), [data tables](#data-tables) | `/api/clients/*`, `/api/builds/*`, `/api/workflows/:name/samples`, `/api/workflows/:name/test-run`, `/api/runs/:id/outcome` |
| Blueprints | The ready-made workflows: a list, and beside it what the picked one solves, works with, asks a person and asks you, with "Start from this". When a conversation from it was started, the button continues that one, or opens the workflow it wrote | `/v1/blueprints` |
| Prompts | Per workflow, its steps in the order they run, each with its prompt, model and version, and the text a customer has of their own. The editor stands beside what the model sees; every save is a new version, and an earlier one can be made live again. See [operate-screens.md](operate-screens.md#prompts) | `/v1/prompts`, `/v1/prompt-use`, `/v1/customer-texts` |
| Data | The tables behind the workflows, per system: their rows, and which step reads or writes them. A run and the Playground name the tables each step used and link here. See [operate-screens.md](operate-screens.md#data) | `/v1/data`, `/v1/data/rows`, `/v1/runs/:id/data` |
| Knowledge | The documents workflows answer from. Tabs of a collection: Documents (with their state and version; the page of a document has its details and earlier versions), Try a question, Compare ways to search, Test bench (two settings side by side), Settings, and Who may search it (customer, workflows, people, other products). See [knowledge.md](knowledge.md#the-screens) | `/v1/knowledge` |
| Assistants | Chats that answer from collections, tables and tools: add one, change its settings (the other tools are ticked from a list), try it in the test chat, read its conversations. See [assistants.md](assistants.md) | `/v1/assistants`, `/v1/conversations` |
| Customers | Who writes to the client, how a message is recognised as theirs, their values, prompts, own workflows and runs. See [operate-screens.md](operate-screens.md#customers) | `/v1/customers` |
| Connections | Connections of the workspace with their secrets; connect Gmail (on the desktop the sign-in finishes in your browser), MCP servers and the systems in the connector library; Test. Triggers (Gmail, Slack, webhook with its own token) can be added, paused and resumed, and warn when they cannot work yet. Works on a server too | `/v1/features`, `/v1/connector-library`, `/v1/connections...`, `/v1/vault`, `/v1/sources...`, `/v1/mcp-sources...` |
| Runs, Review, Tests, Deployments | Deployments also lists what starts each workflow (triggers and schedules) with Pause and Resume, and names them when a version is made live. A run page is a list of its steps with their times beside the readable detail of the chosen one, see [operate-screens.md](operate-screens.md#run-detail) | `/v1/runs`, `/v1/reviews`, `/v1/workflows/*` |
| Schedules | Cron or interval, preview of the next runs, pause, resume, remove | `/v1/schedules` |
| Alerts | What happened, what is being watched (the owner edits the rules), check now, and who is told when a run waits for a person (email, Slack, a test message) | `/v1/alerts`, `/v1/alert-rules`, `/v1/review-notices` |
| Cost | Totals, per day, workflow, customer, step and model, top runs, budgets that warn, and a daily limit that stops runs (the owner edits both) | `/v1/cost/*`, `/v1/budgets` |
| Quality (Judges, Prompt proposals, Corrections) | One navigation item, three tabs. Write a checklist for an open text, try it on a run, mark runs, see how far the judge and people agree, compare two outputs, use or go back to a version ([more](operate-screens.md#judges)); compare, approve or reject a proposed prompt | `/v1/judges` |
| Prompt proposals | Compare, approve (saved under the label `proposed`) or reject | `/v1/prompt-proposals` |
| Models, Memory | The models steps can call and their prices; the notes that go into prompts, with approval | `/v1/models`, `/v1/memories` |
| API keys | Owner only: make and revoke the keys that other products call with, and see what each is kept to. The page is in the agency console and not in the client view. See [external-api.md](external-api.md) | `/v1/api-keys` |
| Security | Owner only, not in the desktop app: who has to use two-step sign-in (nobody, the agency, everyone), who has it on, with Reset for a lost phone, and the last 100 sign-in events | `/v1/security/two-factor`, `/v1/users`, `/v1/account-events` |
| Data retention | How long this workspace keeps run data, turned on by the owner, and what has been removed | `/v1/retention` |
| AI settings | **Run workflows with** (owner): Claude Code or Codex on this computer, a model with an API key, or practice answers ([what it changes](builder.md#workflows-that-run-on-your-own-plan)). Provider readiness, connection tests, API keys and model names (owner). A refused key shows as not ready. Claude Code signed in with an API key is used only when the owner ticks that it may be | `/api/ai/*` |
| Database | Which database is in use, test a Postgres and save it for the next start (owner). See [Choosing the database](#choosing-the-database) | `/api/database` |

Built since: the Ask AI session per interview with live progress and the login that is billed; People (invitations with a role, pending list, copy link, revoke); Password and the first-password bar; Code tab editing for a client component (library code stays read only); canvas editing (palette, drag or form arrows, delete a box) on the client folder page; Rerun from this box on a run; Connectors with secrets in an encrypted local vault (`vault.enc.json` and `vault.key` in the data folder, or `JIFFY_VAULT_KEY`). Never committed or pushed by any of it. Still not built: editing the canvas from the Ask AI interview picture, editing library code, SSO.

## The console's own routes

They sit behind the same guard as `/v1`, one entry each in `apps/console/src/gates.ts`, and every call works in the workspace named by `x-tenant-id`.

| Routes | Needs |
| --- | --- |
| `GET /api/about` | any seat |
| `GET /api/ai`, `PUT /api/ai/last`, `POST /api/ai/test` | `builder.use` (agency) |
| `GET /api/ai/phase-usage/:client` (the recorded calls, tokens and costs of one workflow, per phase, provider and model; makes no model call) | `builder.use` |
| `PUT /api/ai/settings` | `ai.configure` (agency owner) |
| `GET /api/ai/run-with` (who answers the steps that name no real model, whether Claude Code and Codex are ready, what each live workflow runs with, and in `local` the names a step can use for them; `?offer=1` for Home, `?fresh=1` to check again) | `builder.use` |
| `PUT /api/ai/run-with` (`{ model, live? }`; `model: null` is practice answers; `live: true` also moves live and canary; 409 when that choice is not ready) | `ai.configure` (agency owner) |
| `GET /api/licence`, `POST /api/licence`, `POST /api/licence/check`, `DELETE /api/licence` | `licence.configure` (agency owner, no workspace). Desktop app only, see [Licence](desktop.md#licence-and-pro-off-by-default) |
| `GET /api/report?days&brand&client&customer&costs` | `licence.configure`. The client report of one workspace as an HTML file. Needs an active licence |
| `GET /api/database`, `POST /api/database/test`, `PUT /api/database`, `DELETE /api/database` | `database.configure` (agency owner, no workspace) |
| interviews, `GET /api/clients...`, `POST /api/clients/:name/check`, `GET /api/clients/:name/rebuild-check`, `GET /api/interviews/:id/changes`, `PUT /api/interviews/:id/lock`, `POST /api/clients/:name/builds`, `GET /api/builds/:id`, `POST /api/builds/:id/reject`, `GET /api/clients/:name/samples` | `builder.use` |
| `POST /api/clients/:name/continue` (`{ projectKey? }`; "Continue from files": starts a new interview from the saved plan and makes no model call; 409 when another project is open now, when the workflow was edited after it was generated, or when the files or the blueprint cannot be used) | `builder.use` |
| `POST /api/builds/:id/review` (`{ provider, model?, rates? }`; sends the proposed diff and the check results to that model and answers its remarks; accepts and rejects nothing; 409 when the build is not waiting for review or is being reviewed already) | `builder.use` |
| `POST /api/builds/:id/accept`, `POST /api/clients/:name/deploy` (409 with `confirm` and `folder` while a step would search a collection that was in the workspace before the folder, see [builder.md](builder.md)), `POST /api/clients/:name/run` | `build.write` (agency) |
| `GET /api/workflows/:name/graph`, `GET /api/components/source` | `platform.read` (agency) |
| `GET /api/clients/:name/export` (the workflow as one file for a server: YAML, prompt texts, model entries; 409 when it cannot move) | `builder.use` |
| `POST /api/workflows/:name/assistants` (makes the chat assistants of the blueprint a workflow came from, once it is live, and nothing else of the blueprint; for a workflow that was never deployed in the workspace it changes nothing. Answers `{ made, waiting }`, and each of `waiting` says why. Asking again makes nothing twice, also when it is asked twice at once, and an assistant that a person removed from the workspace is not made again: the answer then names it in `removed`. A test run and a try in the Playground make no assistant: their answer has `assistantsWaiting`) | `build.write` |
| `GET /api/workflows/:name/folder` (the client folder that holds a workflow, or null) | `builder.use` |
| `POST /api/workflows/:name/folder` ("Get the code": writes the folder of a workflow that has none, from the live version, else the draft, else the blueprint; an existing folder is never written over) | `build.write` |
| `GET /api/clients/:name/files` (the folder, its files, what each is for and which step it belongs to), `GET /api/clients/:name/file?path=` (one file of that list) | `builder.use` |
| `GET /api/clients/:name/changes` (which files differ from the live version, or from the draft while nothing is live) | `builder.use` |
| `PUT /api/clients/:name/file` (saves one file of that list; 409 when it was changed outside the page since it was opened, 400 when `workflow.yaml`, YAML or JSON would not read back; `component.ts` is type checked and tested) | `build.write` |
| `POST /api/clients/:name/steps/:id/copy` ("Make my own copy" of a built in step) | `build.write` |
| `POST /api/clients/:name/open` (`{ program: folder, editor, claude or codex, path? }`; only for a call from the computer the console runs on) | `programs.open` (agency owner) |
| `GET /api/clients/:name/tables` | `builder.use` |
| `PUT /api/clients/:name/tables` | `build.write` (agency) |
| `POST /api/clients/:name/tables/apply` | `tables.apply` (agency owner) |

`POST /api/clients/:name/builds` takes `{ provider, boxes?, repairs? }`. `repairs` is how many more times the provider may try when checks fail: a whole number from 0 to 3, 2 when left out. Before the first attempt the provider is asked once per box for extra test cases; what came of it is on the record (`extraCases`), and each check line of a test case has `testCase` (`own`, `ai` or `real`). The build record lists every attempt with its checks (`attempts`), and the tokens and cost the provider reported (`usage`, on the record and on each attempt; a figure that was not reported is absent). See [builder.md](builder.md#what-a-build-used).

`POST /api/builds/:id/accept` takes `{ reason? }` (up to 2000 characters). When a check of the build failed, a reason that is not blank is required, else the answer is `409` and nothing is copied.

## Choosing the database

The console uses the first of these, decided once at start: `DATABASE_URL` from the environment, then the Postgres saved on the **Database** screen, then the built-in one.

- `GET /api/database` says which is in use, what is saved for the next start and whether a restart is needed.
- `POST /api/database/test` takes `{ connectionString? }` (the saved one when left out) and answers `{ ok, address, message, steps }`. The steps are reachable, version (14 or newer), rights and row security. The last two are tried for real (create a table, create and take the role `ap_app`, read back one workspace's rows only) in a transaction that is always rolled back.
- `PUT /api/database` takes `{ connectionString }`, tests it again and saves it only when every step passes.
- `DELETE /api/database` removes the saved one.

A connection string is a secret. It is kept encrypted in its own file (not in the connector vault, so no workflow can name it), no answer returns it and it is shown only with the password as `****`.

Switching does not move data, and takes effect at the next start. An empty database gets its tables, the demo workspace and a first owner account as on a first start. Client folders and uploaded files stay on the machine. When the saved database cannot be reached, or the saved file cannot be opened, the console does not start and says why: falling back to the built-in database would look like lost data. Delete `database.enc.json` to go back, or set `DATABASE_URL`. The command line tools (`pnpm ops`) do not read the saved choice, except `export-workflow`.

## Data tables

A client folder may declare tables of its own in one file, `tables.yaml`. The **Data tables** card on the client folder screen edits it, shows the exact SQL it means, and lets the agency owner apply it. Saving the file changes nothing in the database. A deployment keeps the `tables.yaml` it was made with, so an exported workflow names the tables it needs.

```yaml
tables:
  orders:
    columns:            # text, integer, number, boolean, date, timestamp, json
      order_no: text
      customer: text
      total: number
    key: [order_no]     # tells rows apart; key columns are always required
    required: [customer]
```

- **Allowed changes:** a new table, a new column that may be empty, and letting a required column be empty. Everything that would drop or rewrite data is refused with the reason (removing or renaming a table or column, another type, another key, a new required column), and then nothing in the file is applied.
- **Walls:** each workspace gets its own table in the database, with `tenant_id` and row level security. A name belongs to one client folder of the workspace. In the desktop app the folder is known by its project (the creation time in `jiffy.project.json`), its workspace and its own name, so moving, renaming or cloning the project keeps its tables.
- **Test and live rows** are kept apart by the `env` column: draft and staging runs see only what draft and staging runs wrote.
- **Boxes** use four tools and never SQL. List the ones a component calls in its `tools` field. The library box `code/call-tool` can call them too.

| Tool | Input | Answer |
| --- | --- | --- |
| `table-insert` | `{ table, row }` | `{ inserted }`: false when a row with that key is already there, which is left as it is |
| `table-claim` | `{ table, key, about }` | `{ mine, runId, at, about }`: writes the row unless the key is taken, and says whose it is. `code/claim-once` uses it |
| `table-find` | `{ table, where?, limit? }` | `{ rows }` with equal values (`null` matches empty), in key order, 100 unless said, 1000 at most |
| `table-update` | `{ table, key, set }` | `{ updated }`: the one row with that key |

A date is `2026-01-31`; a timestamp carries its zone, `2026-01-31T09:30:00Z`. The calls are recorded like every tool call, so a replay reads the record and writes nothing. When a replay makes a call that is not in the record (a changed prompt, a hand written test case), an action box is told the write happened and nothing is written.

`GET /api/clients/:name/tables` answers the file, the plan (`changes`, `statements`, `refused`, `hash`), the applied tables and the history. `PUT` takes `{ content }` and saves only a file that reads. `POST .../tables/apply` takes `{ hash }` and runs exactly the statements of that plan, all or none; it answers 409 when the plan is no longer the one shown or something is refused. Applied changes are kept in `client_table_changes`, apart from the platform's own migrations, and a logical backup restores the tables from it.

## From a blueprint to a running draft

1. **Ask AI** with the first description. "Start from" names the closest blueprint (search over its type, tags and text), which becomes the starting spec, so the canvas is already a working workflow; pick another one, or a blank start. The name decides the folder, so a name that is in use is refused. To change a workflow you have, choose it under "Add it to": that goes on with its conversation, and is refused when its `workflow.yaml` was edited by hand, because writing it again would lose the edit. The model is told which blueprint it started from, what the blueprint's author would ask, which connector kinds exist and that documents are inputs.
2. **Generate** writes `clients/WORKSPACE/NAME/` (workflow, contracts, tests, prompts, `connections.yaml`, `blueprint.json`).
3. **Build it** writes the boxes the library lacks, with the provider chosen under "Ask with" (the same choice the interview used), in a sandboxed copy. It is first asked for [extra test cases](builder.md#extra-test-cases), which the code must pass. When checks fail the provider is asked to fix them, a few times at most. You see every attempt, the diff and the checks, then **Accept**.
4. **Deploy as draft** seeds the prompts, gives the workspace the blueprint's stand-in systems (fake databases and web services that live in this server), copies stand-in connections to staging, and labels the bundle `draft`. A real system never gets an automatic staging copy: set one up under Connectors. A prompt edited on screen is never replaced by a `prompts/*.md` file that did not change since it was last taken (the answer lists those keys in `promptsKept`). When the file holds the same words as the screen edit, that is noted as a new version from the folder. If the text changed both on screen and in the file, nothing is written and the answer is 409 with `promptConflicts` (`key`, `id`, `version`, `screenText`, `fileText`); the console shows both and asks which to keep. It is sent again as `{ "promptChoices": { KEY: { "take": "screen" | "file", "seen": ID } } }`. If either text moved in between, `seen` no longer matches and it asks again.
5. **Run a test** (workflow page, client folder, Deployments; the Home checklist step opens it) runs the draft on a sample and shows the path, outputs, cost and duration. It times out after a minute with Try again. It shows in Runs and Cost and, for the client, in their own view. A test makes no chat assistant: it names each one that waits and why, and when the workflow is live and has no folder of its own, it offers a button that makes the ones of its blueprint. After a deploy, here or on the workflow page, the screen lists the documents and chat that were set up for a folder, and a collection that was in the workspace before the folder has a button that confirms it. The words are tested, and these screens have not been looked at in a browser.

## Look and feel

Black accent on true neutrals, calm and quiet. Light, dark and auto themes (follows the system, the account menu in the sidebar overrides it), layouts checked at 375 px wide with no sideways scrolling, no outside fonts or requests. The scales (spacing 4, 8, 12, 16, 24, 32; radius 6, 8, 12; type 12 to 24), every shared piece (Button, Chip, Card, PageHeader, DataTable, EmptyState, Field, Dialog, confirmDialog, Toast, Tabs, Menu, Tooltip and the rest), the colour tokens and the rules for using them are in [design-system.md](design-system.md). A live copy of every piece in the light and the dark theme is at `#/design` (not in the navigation).

State never depends on colour alone (a coloured badge carries an icon, a failed field carries an icon and words), focus is a 2 px outline, motion is short and switched off by the system's reduced motion setting, and the browser's own confirm, alert and prompt boxes are never used.

## Navigation and keyboard

The sidebar is grouped by task: Home, Runs and Review first, then Build (Ask AI, Workflows with your own workflows listed under it, Prompts, Data, Customers), Operate (Deployments, Tests, Quality, Schedules, Alerts, Cost) and one Settings entry with its own list beside the page (Connections, Models, Memory, People, Security, Data retention, AI settings, Database). Feedback is a tab of Quality. Projects and Blueprints are found by search (Ctrl K); a project is also opened from the switcher at the top and a blueprint from Ask AI. Build and Operate collapse and the choice is remembered; the rail button collapses the whole sidebar to icons. Reviews waiting and alerts nobody has seen show as counts. The client workspace (and in the desktop app the project) is switched from the top of the sidebar. On a phone the groups sit in a drawer behind a bottom bar (Home, Ask AI, Runs, Review, More).

| Keys | What they do |
| --- | --- |
| Ctrl+K or / | Command palette: jump to a screen, project, workflow, client folder, run or interview, or run an action (new project, new interview, new client workspace, open the canvas full screen, change theme) |
| ? | List of shortcuts |
| g then h, a, w, r, q, c, p, b, t, d, s | Go to Home, Ask AI, Workflows, Runs, Review, Cost, Projects, Blueprints, Tests, Deployments, Schedules |
| F, Esc | Full screen canvas, leave it |
| Ctrl+Z, Ctrl+Shift+Z | Undo and redo on a canvas (moves, tidy, align, and on a client folder arrows and added boxes) |
| Delete | Delete the selected arrow (undoable) or box (asks first) on a client folder canvas |
| Ctrl+Enter | Send in Ask AI |

## The canvas

The workflow picture (Workflows, a run, a client folder, the interview) fits itself to its frame on load, on resize and when boxes change, never below a readable zoom (a longer flow shows its first part; pan or press Fit). Long flows wrap into rows to the width of the frame, branches stack, a single column on a phone runs top to bottom. Each box shows its kind (icon), name, component, state in a run, and, on a workflow page, its model, success rate and cost. The toolbar has Add box (client folder only), Tidy, Fit, Undo, Redo, Snap, Align (two or more selected boxes) and Full screen. Drag a box to move it, Shift and drag selects several, Ctrl and click adds one; moves are remembered in this browser. The box inspector has Prompt, Tools, Output, Behaviour, Code and History tabs. Only the client folder page can change boxes and arrows. The layout and fit code is `apps/console/web/src/layout.ts`.

## Ask AI

A workbench: the conversation on the left (each turn labelled, long answers fold and scroll inside their own box, answers are kept in this browser as you type, Skip is one click on the question, a failed send shows the error in the conversation with Try again and keeps what you typed, while the builder works the real elapsed time and the program's own progress lines show), and on the right what is known (the nine topics as a rail), the live workflow and Generate. "Ask with" is one line that says who answers and who is billed, and opens to change it.

## Check every screen

```bash
pnpm console:walk            # builds, starts the walk server on :8832, opens every screen at 1280 and 375 wide, light and dark
pnpm console:walk -- --quick # one size, light only
pnpm console:walk -- --shots .data/walk-shots
```

Fails on a console error, a failed request, sideways scrolling, clipped text, a control or field with no name, text under 12 px, a focusable control with no visible focus outline, a browser confirm, alert or prompt box, or a spinner that never stops. It also opens the command palette, the shortcut list, the collapsible rail, the phone bottom bar, the switcher, the dialogs and the confirm dialogs. Needs Chrome or Edge (`JIFFY_BROWSER` names another). What it found and fixed:

## Walk it with a scripted model

```bash
npx tsx tools/make-walkthrough-script.ts .data/walk/script.json support
JIFFY_AI_SCRIPT=.data/walk/script.json JIFFY_DATA_DIR=.data/walk/data JIFFY_CLIENTS_DIR=.data/walk/clients JIFFY_OWNER_PASSWORD="pick a long one" pnpm start
```

This adds "Scripted replies (testing only)" to the Ask with choice. Make a client workspace, start an interview with that choice, press Generate, Build it, Accept, Deploy as draft and Run it. Keep the data and clients folders inside the repository so the sandbox type check can find `node_modules`. The `orders` mode of the script tool plays the older three-turn order intake interview instead.

## What needs you

Pressing Test on the real AI providers (Anthropic API key, Claude Code CLI, Codex CLI) and on a real connection. Nothing in the tests or in this walk-through calls a real model or system.

## New console routes

| Routes | Needs |
| --- | --- |
| `GET /api/interviews/:id/progress` | `builder.use` |
| `PUT /api/components/source`, `POST /api/clients/:name/edit` | `build.write` |
| `GET /api/clients/:name/cases/:index` (one test case with its input) | `builder.use` |
| `PUT /api/clients/:name/cases/:index` (`{ was, name, input?, expect? }`), `DELETE /api/clients/:name/cases/:index?was=` (`was` is the name the case had when it was opened; 409 when the file changed since) | `build.write` |
| `GET /api/runs/:id/prompts`, `GET /api/runs/:id/box/:node`, `GET /api/runs/:id/case-boxes` | `platform.read` |
| `GET /api/runs/:id/repeat-score` (this test and the earlier ones with the same input, box by box, from the records) | `platform.read` |
| `POST /api/runs/:id/boxes/:node/case` (keep a box's real input and answer as its test case; when the run holds hidden values it answers 409 with `hiddenValues` until `keepHiddenValues: true` is sent, see [recording-privacy.md](recording-privacy.md)), `POST /api/clients/:name/boxes/:box/cases/run` | `builder.use` |
| `GET /api/workflows/:name/playground` (`?run=`, `?sample=`, `?version=`: the input, the steps with their prompts and models), `GET /api/workflows/:name/playground/tries` | `builder.use` |
| `POST /api/workflows/:name/playground/run` (a test run with other prompt texts, models or input; `record: true` answers outside systems from the run it starts from), `POST /api/workflows/:name/playground/keep` (saves them as versions, on draft), `POST /api/workflows/:name/playground/draft` (the first draft of a workflow that has none). `draft`, and `run` when it had to deploy, answer with `documentsAndChat` and `assistantsWaiting` when there is something to say | `build.write` |
| `POST /api/runs/:id/rerun-box` | `build.write` |
| `POST /api/runs/:id/rerun-box/estimate` | `platform.read` |
| `GET /api/vault`, `PUT /api/connections/:name`, `PUT` and `DELETE /api/connections/:name/secret` | `connections.write` |

## Look at every screen without spending anything

```bash
pnpm --filter @ap/console exec vite build --outDir ../../../.data/walk-dist --emptyOutDir
npx tsx tools/walk-server.ts --port 8791 --data .data/walk --dist .data/walk-dist
```

Stand-in Claude Code and Codex programs (slow on purpose), a scripted model, a stand-in network, and a client folder already built and run. It uses its own data folder and port, so it can run beside `pnpm start`. It prints the ids of five runs made for looking at the run page (`tools/walk-runs.ts`): one that finished with a for-each, a retry and a person's correction, one that failed after three tries, one that waits, a replay, and one with more steps than the page loads at once.
