# System architecture

Status: the design written before the build. This document covers the whole system around them: which processes exist, how a run travels through them, how code is layered, and how deployments, tenants, monitoring and testing work.

## Seven decisions that shape everything

1. **Two planes.** A control plane (UI, API, builder, registry) that we always run, and a data plane (workers, triggers, the client's data) that can run in our cloud, the client's cloud or on a person's machine. The planes talk through one narrow API.
2. **One workflow model.** `workflow.yaml` is read into a checked, typed model (the workflow IR). The UI draws the IR, the compiler builds LangGraph from the IR, the code builder reads the IR. Nothing reads the yaml directly.
3. **Ports and adapters.** Components depend on interfaces (ports) such as `Database`, `Http`, `Queue`, `Model`, `Documents`. Real implementations (adapters) are plugged in at run time. Components never see a driver, a URL or a secret.
4. **An event log is the spine.** Every run writes an append-only list of events. Run tables, the live view, metrics, alerts, learning and replay are all built from it.
5. **Every outside call is recorded.** Model calls, tool calls and connection calls are stored with their inputs and outputs. That lets us replay any past run against new code or a new prompt, with no real side effects.
6. **A deployment is an immutable bundle.** Built code, the compiled IR and a fixed set of tuning versions, with one id. Runs are pinned to the bundle they started on.
7. **Tenant on everything.** Every row, event, file, log line and metric carries a tenant (client) id, checked by the database, not just by code.

## The processes

```mermaid
flowchart LR
  subgraph CP[Control plane: always ours]
    UI[Console web app]
    API[Control API]
    REG[Registry: workflows, components, deployments]
    TUNE[Tuning store: prompts, models, thresholds, memories]
    BLD[Builder: AI writes components, opens pull requests]
    MON[Monitoring: rollups, alerts]
  end
  subgraph DP[Data plane: ours, client's cloud, or local runner]
    IN[Ingress: email, webhook, API, RabbitMQ, schedule]
    Q[(Run queue)]
    WK[Workers, one pool per live bundle]
    EV[(Event log)]
    ST[(Checkpoints)]
    DOC[(Documents: object storage)]
    AD[Adapters: client DB, ERP, mail, models]
  end
  GH[(GitHub: client repo)]
  UI --> API
  API --> REG & TUNE & BLD & MON
  BLD --> GH
  GH -->|CI builds a bundle| REG
  IN --> Q --> WK
  WK --> AD
  WK --> EV & ST & DOC
  WK -->|pull bundle and tuning| API
  EV -->|stream| MON
  EV -->|live view| UI
```

| Process | Job | Scales by |
| --- | --- | --- |
| Console | The app you have in the prototype | users |
| Control API | Reads and writes the registry and tuning store, serves runs to the UI, accepts review answers | users |
| Builder | Takes "needs code" boxes, runs an AI coding agent in a sandbox, opens a pull request | build jobs |
| Ingress | One small listener per trigger kind. Turns an email, webhook, queue message or tick into a run request | incoming traffic |
| Run queue | Holds run requests and resumed runs until a worker takes them | |
| Workers | Load a bundle, run the graph, call adapters, write events | runs |
| Monitoring | Reads the event stream, keeps per-box rollups by minute, hour and day, fires alerts | events |

Why two planes: it is the only way to offer "runs in your own cloud" and "use your own CLI" without forking the product. The data plane needs the control plane only to fetch bundles and tuning, and to send events back. A client's data never has to leave their side if they do not want it to; then only events with redacted payloads go back.

The local runner (Code Hands) is a one-machine data plane: ingress, queue and worker in one process, dialling out to the control API.

## How a run travels

1. **Ingress** receives something. It builds a run request with a tenant, a workflow, a **dedupe key** (the email's Message-ID, the queue message id, the API caller's request id) and the payload. Large payloads such as attachments go to object storage first; the request holds a reference.
2. **Dedupe.** If a run with that key already exists, nothing new starts. Email polling and queue redelivery will send the same thing twice; this makes that harmless.
3. **Queue.** The request waits for a worker. Limits apply here: runs at once per tenant, per workflow, and per connection (so we never flood a client's ERP).
4. **Worker** picks the bundle that the `live` label points at now and pins the run to it. It creates the run id, which is also the trace id.
5. **Graph runs.** For every box the harness writes `node.started`, calls the component, records every outside call, checks the output, retries with feedback, writes `node.finished` or `node.failed`. LangGraph saves a checkpoint after each step.
6. **Pause.** A Review box or a "wait for reply" writes `run.waiting` and the worker lets go. Nothing holds memory while a person thinks for three days.
7. **Resume.** A review answer, a reply email or a timeout puts a resume request on the queue. A worker on the **same bundle** picks it up and continues from the checkpoint.
8. **End.** `run.finished` with the outcome. Monitoring updates rollups; the learning loop picks up any human corrections.

Retries have two levels and they must not be confused. **Box retries** are the harness retrying a model with feedback, inside one step. **Step retries** are the worker retrying a failed step after a crash or a timeout. Step retries are only safe if every Action is **idempotent**: an Action gets an idempotency key made from the run id and box id, and passes it to the outside system, or checks before it writes.

### What a paused run waits for

Before a run lets go of its worker it writes down what it waits for: one row in `run_waits` per box visit, with its kind (`person`, `time`, `message`, `child`), the time it ends by itself, and its state (`open`, `answered`, `expired`, `closed`). `runs.waiting_on` names the row the run is paused at now. Three rules make this safe after a crash:

- **A wait ends once.** Whoever ends it runs one update that only finds an `open` row. Of a deadline and an answer in the same second one wins, and the other does nothing.
- **The row is the truth, the queue message is a knock.** A wake-up carries no answer. The box runs again from its beginning, finds its row and reads how the wait ended; if the row is still open it goes on waiting. The deadline is the one of the first time.
- **A run that nobody woke is found.** A timer ends waits past their date every 5 seconds, 100 at a time. The sweep for lost runs queues a run whose own wait is over and that has no message. It never touches a run whose wait is still open, however old.

The engine reads the row once more after it marked the run as waiting, so a wait that ended in that moment costs nothing. Cancelling or failing a run closes its waits. A replay takes the end of the wait from the record and never waits. Code: `packages/ports/src/waits.ts`, `WaitsService`, `RunHarness.wait`.

**A reply by email.** When a later box waits for the reply, the box that sends an email writes a row in `run_messages` in the same transaction as its own result. An incoming email that names that message, or is in its conversation, gets a row too, in the same transaction that ends the wait. Both sides hold the run's row, so a reply that comes while the run is on its way to the wait is found by one of them. The row's key is the message's own id: a mail delivered again finds it, and only knocks once more. A reply that needs a run of its own keeps what is needed to start it until that run exists; the timer for waits starts what a crash left behind. Code: `packages/services/src/replies.ts`, `IngressService.accept`.

**A run that starts another one.** `flow/run-workflow` writes its wait first and then starts the other run, whose key is made of the run, the box and the visit: a box that starts again finds the run it started. `runs.caller_run_id` names the run that started it and `caller_wait_id` the wait it will end (empty when nobody waits). The new row is written while the caller's row is held, so a cancel of the caller comes before it or finds it. When the other run ends, its result goes into the wait and the caller is woken. The sweep for lost runs repairs both sides: it tells a caller that was not told, and cancels a run whose caller is over. Code: `packages/ports/src/called-runs.ts`, `RunEngine.startCalled`.

## Code layers

```
core         contracts, defineComponent, IR types, event types. No dependencies.
ports        interfaces: Database, Http, Queue, Model, Documents, Memory, Prompts, Clock
runtime      IR compiler, LangGraph adapter, harness, recorder, replay
adapters     postgres, mysql, http, rabbitmq, s3/r2, model gateway, mailbox
services     prompts, memory, documents, connections, search
components   the library: triggers, agents, routes, decisions, code, tools, actions, reviews, flow
apps         console, control-api, worker, ingress, builder
```

One rule: a layer may only import the layers above it in this list. `components` imports `core` and `ports`, never `adapters` or `runtime`. A lint check enforces it in CI. This is what keeps a component testable on its own and runnable on any plane.

Three parts of the library make a chat that answers from documents (built after this design; see [assistants.md](assistants.md)):

- `triggers/chat` (trigger): one message of a conversation starts a run, with the earlier turns and the settings of the assistant in its input, so the run is the turn.
- `agents/assistant` (agent): answers from the collections, tables and tools its settings allow, with numbered sources, and says when nothing was found or a person should take over.
- `list-knowledge` (tool): lists the collections of documents the run may read; the assistant uses it to find those of the customer of its conversation.

### The connection factory

You mentioned a factory for databases. This is where it lives. A component asks `ctx.connections.database('orders_db')` and gets a `Database` port. The factory:

- looks up the connection by name for this tenant and this environment (staging or live column on the Connections screen),
- fetches the secret from the vault, keeps it in memory only,
- picks the adapter by kind (Postgres, MySQL, SQL Server, HTTP, RabbitMQ),
- wraps it: read-only connections refuse writes, every call is recorded, a per-connection rate limit applies, writes in staging go to the staging target or are dry-run.

The component never knows which database, which URL, or that a secret existed.

### The model gateway

One `Model` port for every model call. Behind it: provider adapters (hosted models, our own fine-tuned models, a local model on a runner), fallback order, timeouts, token and cost counting, and the recorder. This is what the Models screen manages. Our own models are just another adapter.

### Prompt resolution

A component asks for a prompt by key. The prompt service resolves it in a fixed order, and records the result:

1. the version pinned in the run's bundle for that key,
2. plus the customer's own text for that key, if any (or that text instead), with the customer's values filled in,
3. plus approved memories that apply, up to the limit on the Memory screen,
4. rendered with the run's values.

The run event stores the final text and every version id that went into it. "Which prompt produced this?" always has an exact answer.

## Events: the spine

Events are small, typed and append-only. A first list:

| Event | When |
| --- | --- |
| `run.requested`, `run.started`, `run.waiting`, `run.resumed`, `run.finished`, `run.cancelled` | run life |
| `node.started`, `node.finished`, `node.failed`, `node.retried` | each box |
| `call.model`, `call.tool`, `call.connection` | every outside call, with input, output, timing, cost |
| `review.asked`, `review.answered`, `review.changed` | people |
| `wait.started`, `wait.ended` | a box waits for a time, a message or another run |
| `memory.used`, `memory.proposed` | learning |

Everything the UI shows is a view over these: the run tables, the box-by-box run view, success rates, cost, "waiting on people", "was this feedback used later". Adding a new screen means adding a view, not changing how workers write.

The live view in the Runs screen streams new events to the browser as they are written.

For a first version all of this can be one Postgres table with indexes and a few summary tables. We only move to a dedicated event store or columnar store if volume demands it.

## Recording and replay

Because every outside call is in the event log, a past run can be **replayed**: same input, same tool and connection answers from the record, but new code, a new prompt or a new model for the boxes you choose. Recorded answers are served instead of calling the real ERP or database, so replay never writes anything anywhere.

This gives us, from one mechanism:

- **The Playground**: run a workflow again with another input, prompt or model, compare, save the version and make it live.
- **Regression tests from real traffic.** Any run a person marks as correct becomes a test case. Before a bundle goes live, it replays the test set and shows the score next to the live bundle's score.
- **Shadow mode.** A new bundle runs beside live on real input, with Actions turned into no-ops, and the two outputs are compared.
- **Hardness.** How often a case fails across versions tells us how hard it is.

This is the part I think is most valuable as IP, and it is cheap only if recording is in the harness from day one.

## Deployments

A bundle has:

| Part | Comes from |
| --- | --- |
| Built code (a container image, or a package for the local runner) | CI, from one commit of the client repo |
| Compiled IR | the same commit |
| Tuning snapshot: prompt versions, model choices, thresholds | the tuning store at the moment the bundle is made |
| Test score | replay of the test set |

Labels (`draft`, `staging`, `live`) point at bundles. Going live moves a label. Rolling back moves it back.

Tuning changes do not need new code: changing a prompt creates a new bundle that reuses the same image with a new snapshot. That keeps "every run knows exactly what it ran on" true without making prompt edits slow.

Workers run one pool per bundle that still has runs. A bundle's pool stays until its last waiting run finishes or is moved. Moving a waiting run to a newer bundle is possible only if the run state shape is compatible; the compiler can tell by comparing the two IRs.

Split rollout (1 run in 10) and shadow are just rules on the queue: which label a new run request goes to.

## Tenancy and security

- Every table has `tenant_id`, with Postgres row-level security. A bug in a query cannot leak another client's runs.
- Choice per client: shared database with row-level security (cheaper) or their own database (stronger, needed for their own cloud).
- Secrets live in a vault. The database holds connection names and settings only.
- Payload retention per client: how long inputs, outputs and recordings are kept, and which fields are redacted before they leave the data plane.
- The builder's AI agent runs in a sandbox with access only to the client repo branch and a test database. It cannot reach live connections.
- Every change in the control plane (prompt edit, label move, code edit) is an audit event with who and when.

## Monitoring over time

From the event stream, monitoring keeps rollups per tenant, workflow, box and bundle, by minute, hour and day: runs, success rate, retries, time taken, cost, runs waiting on people and for how long.

Alerts are rules on those rollups: success rate drops 5 points below the previous bundle, a box's time doubles, a review waits more than a day, a connection fails three times. An alert can page someone, or roll back automatically (the Deployments screen setting).

Logs and traces use OpenTelemetry with the run id as the trace id, so a run can be followed into the client's own systems if they also trace.

## How the build loop fits

The builder is a control plane service:

1. Reads the IR and finds boxes whose component does not exist.
2. For each one: the contract, the README, test cases, recorded examples from similar runs, and the closest components in our library.
3. Starts a coding agent in a sandbox on a branch of the client repo.
4. The agent writes the component and runs the type check, unit tests and replay tests.
5. Opens a pull request. CI builds a bundle; it appears on the Deployments screen as draft.

A person merges. Nothing AI writes reaches live without a merge and a passing test set.

## What changes from the earlier plan

- The single "worker" app becomes ingress, queue and worker pools, so triggers, dedupe and limits have a home.
- Run tables are now views over an event log, which also feeds monitoring, the live view and learning.
- Recording and replay are added; they power rerun, tests, shadow and hardness.
- Deployments are bundles that include a tuning snapshot, so a prompt edit is a fast new bundle, not an exception to versioning.
- Components depend on ports, and a lint rule enforces the layers.
- Two planes, so client cloud and local runner use the same code.

## Phase 0, revised

Prove the risky parts first, on order intake with sample emails, all on one machine:

1. Core contracts, IR, compiler to LangGraph.
2. Harness with the recorder writing to the event table.
3. One adapter each: Postgres, HTTP, model gateway, object storage.
4. A Review pause that survives a worker restart and resumes.
5. Replay of a finished run with one box's prompt changed, with no outside calls made.

If all five work, the rest of the architecture is building, not research.
