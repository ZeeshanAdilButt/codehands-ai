# Extending Code Hands AI

How to add things to the framework, as checklists that name the exact files. Every checklist here was
followed literally to build the `claim-check` workflow (see "The proof" at the end), and
`tests/extending.test.ts` keeps it honest. Read [architecture.md](architecture.md) first for the layers:

```
core  ->  ports  ->  runtime / adapters / services  ->  components  ->  apps
```

A package may only import the ones listed for it in `tools/check-layers.ts` (`pnpm lint:layers`). The two rules that
matter when you add things: **components import only `core` and `ports`**, and **a component never imports another
component**. Share code through `packages/components/src/schemas.ts` or `define.ts`, never between component files.

## Words that mean one thing here

| Word | Meaning | Where you see it |
| --- | --- | --- |
| box | one node of a workflow, an instance of a component | `nodes:` in `workflow.yaml` |
| component | the code of a box: contract plus one function | `packages/components/src/<kind folder>/<name>.ts` |
| exit | a named way out of a box (`yes`, `no`, `approved`); one arrow per exit | `exits` of a route, decision or review; in code and the database it is still called `port` |
| port (hexagonal) | an interface the core depends on (`Database`, `Http`, `Model`) | `packages/ports/src/index.ts` |
| adapter | a real implementation of a port | `packages/adapters/src` |
| service | logic over the database that is not a box (prompts, memory, deployments) | `packages/services/src` |
| tool | a function a box may call through `ctx.tools.call`; recorded and replayed | `packages/components/src/tools/` |
| connection | a named outside system (an ERP database or API) with a kind, settings and a secret name | Connections screen, `ctx.connections` |
| bundle | one workflow version plus frozen tuning; labels (`draft`, `staging`, `live`, `canary`) point at bundles | `DeploymentService` |

## 1. A new component

A component is one file with a contract (config, input, output) and one function.

1. **Create** `packages/components/src/<folder>/<name>.ts` where `<folder>` is the folder of its kind
   (`triggers`, `agents`, `routes`, `decisions`, `code`, `actions`, `reviews`, `flow`; the table is `KIND_INFO` in
   `packages/core/src/component.ts`). Export `defineComponent({ kind, name: '<folder>/<name>', config, input, output, run })`
   using `defineComponent` from `../define.ts`. The name must start with the folder; a test checks it.
2. **Declare what it uses**: `tools: [...]` (tool names), `connections: [...]` (connection names, or `config.<key>` for a
   name the box's config holds), `prompts: [...]` (prompt keys, for the palette). A box can only use what it declares.
3. **Exits**: for a route, a decision, a review or any other step that leaves in several ways add `ports: ['a', 'b']` (or a function of the config; a client folder's own box
   may only take the list from its config, see "How a client folder's own box is run") and return
   `exit('a', output)` from `run`.
   A setting with a title, `z.string().meta({ title: 'Read it as', description: '...' })`, gets a field of its own in the step's
   settings in the console: texts, numbers, choices, yes or no, lists of texts and lists of small records. Others are JSON there.
4. **Register**: in `packages/components/src/index.ts` add one `import` and add the component to the `library` array.
   A client repo does not edit this file: it passes `createPlatform({ components: [...] })`.
5. **Test**: a component is tested through a workflow: `miniPlatform([...])` and `deploy`/`runOnce` from
   `tests/helpers.ts`, or `createPlatform({ components })`. See `tests/extending.test.ts`.

What you get without writing it: input and output checks, retries with feedback (`tries`), `timeout`, `on_fail`,
recorded model/tool/connection calls, replay, cost per box, per-box rollups, the contract in `GET /v1/components`.
`tries`, `timeout`, `on_fail`, `retry_for` and `retry_every` work on every box; do not declare them unless you want a default.

When a try takes longer than `timeout`, `ctx.signal` fires. Model calls, HTTP connections, MCP tools and the code runner
end what they are doing, everything else on `ctx` refuses from then on, and an answer that still arrives is not recorded
(the call shows in the run as stopped). A query already sent to a database, or an email that is already being sent,
cannot be taken back. A box that waits on something of its own should watch `ctx.signal` too, and a tool gets the same
signal as `deps.signal`.

A for-each takes its items one after another. Its setting `parallel` (1 to 8, default 1) takes that many at once; in the
console it goes into the for-each box's component settings, for example `{ "parallel": 4 }`. Results stay in the order
of the list. It is refused (with the reason) when a box in the loop asks a person, writes to another system (an Action),
has `retry_for` or is part of a cycle. After one item fails no more boxes are started, and the ones already running
finish first. If the worker dies half way, boxes already finished are not run again. Budgets are checked before each
model call, so several calls in flight can go a little over a limit together. A replay takes the items one at a time.
`retry_for: 10m` keeps trying a box that fails its tries (a system that is down for a while) until 10 minutes have
passed since it first started, waiting `retry_every` between rounds (default a tenth of `retry_for`, 5 s to 5 min).
A wait over 10 seconds does not hold a worker: the run is queued again for that time and continues from its checkpoint.

`ctx` (`ComponentContext` in `packages/ports/src/index.ts`): `prompt(key, vars)`, `model.generate`, `tools.call`,
`connections.database/http`, `documents`, `askHuman`, plus `runId`, `tenantId`, `attempt`, `feedback`, `customer`,
`idempotencyKey` and `dryRun`. An Action passes `ctx.idempotencyKey` to the outside system.

### Give an Action what the person approved

A rule with `then: review` lets an Action through only when an approved review of the same item gave out exactly what
the Action gets, as its whole input or as one of its fields. Pass the review's data on as it is:

```yaml
desk:   { use: reviews/person, in: { data: $.nodes.verify } }
create: { use: actions/erp-create-order, in: { order: { first: [$.nodes.desk.data, $.nodes.verify] } } }
```

A box between the two that builds a new object, or an Action that is given `$.nodes.verify` after the person corrected
it, is stopped: "This was changed after it was approved, or it was never approved." Do the changing before the review.

### A review with a deadline, or for two people

```yaml
desk:
  use: reviews/person
  in: { data: $.nodes.verify }
  config: { due_in: 4h, remind: true, escalate_to: the shop manager, need: 2 }
```

- `due_in` gives the box a third exit, `expired`. It has to lead somewhere, or the workflow cannot be deployed.
- `remind` sends the review notice once more when half of the time is over.
- `escalate_to` is a name. When the time is up the question is asked once more, "now also with" that name, and the same
  time starts again. It gives nobody rights, and the people who were asked first can still answer.
- `need: 2` wants a yes from two different signed-in accounts; one no ends it. The data cannot be changed then. The
  machine key and an MCP client cannot vote. A Slack button or an email link counts for the account behind it.

Reminders go to the people under Review notices; without notices nobody is written to, and the review only shows it.
A client's own box has `ctx.askHuman`, without these.

### Do it once

An idempotency key stops one run from writing twice. It does not stop the customer from sending the same order again next
week. `code/claim-once` does: put it after the checks and after the person, right before the Action.

```yaml
nodes:
  seen:   { use: code/claim-once, config: { table: order_claims }, in: { who: $.nodes.check.order.customerId, number: $.nodes.check.order.poNumber, about: $.nodes.check.order } }
  again:  { use: reviews/person, config: { question: Again, or a repeat? }, in: { data: $.nodes.check.order, why: $.nodes.seen.why } }
edges:
  - seen.new -> create
  - seen.same -> again
  - seen.changed -> again
  - again.approved -> create
```

- `about` may be the whole order: only `lines` (`item`, `qty`) and `total` are kept and compared.
- `message`, the id of the email, is optional. With it a draft or a test can play the same email again without being told that it was done before. A live run is always told.
- The table is one of the workspace's [data tables](console.md#data-tables), with the columns `key`, `run_id`, `step` (text), `at`
  (timestamp) and `about` (json), and `key: [key]`.
- Of two runs at the same moment one gets `new`. A box that is tried again after a crash finds its own row and gets `new`.
- A run that claimed and then failed has still claimed. The next one goes to the person, who sees which run it was.

### Waiting for a time

`flow/wait` lets go of the run and goes on later. It has one exit.

```yaml
pause:    { use: flow/wait, config: { for: 2h } }                    # 30s, 10m, 2h, 3d
due_date: { use: flow/wait, in: { until: $.nodes.read.payment_due } } # a date from the data
```

A date without a time is the start of that day in UTC, and a date in the past goes on at once. The longest wait is
366 days. It is refused in a for-each with `parallel`. The kind `wait` is for the platform's own boxes: a client's box
cannot be of it, and its `ctx` has no way to wait.

### Waiting for a reply

Give `flow/wait` the message id of the box that sent an email, and it waits for the answer, for as long as `for` or
`until` says. It then has two exits, and both have to lead somewhere.

```yaml
nodes:
  ask:   { use: actions/send-email, in: { to: $.trigger.from, subject: $.trigger.subject, text: $.nodes.write.text } }
  reply: { use: flow/wait, config: { for: 3d }, in: { sent: $.nodes.ask.messageId } }
edges:
  - ask -> reply
  - reply.message -> read_answer   # messageId, from, fromDomain, to, subject, body, attachments, like an email trigger
  - reply.expired -> tell_the_team
```

The reply comes in through the workspace's mailbox like any email. It belongs to the run when it names the sent message
(`In-Reply-To`, then `References`), or else when it is in the same Gmail conversation. A subject or an order number is
never used to guess. What then happens:

| The email | The run that asked | A new run |
| --- | --- | --- |
| from the address that was asked, in time | goes on at `message` | no |
| from that address, before the run got to the wait | takes it when it gets there | only if the run ends before |
| written by a program (out of office, delivery report) | keeps waiting and shows it | no |
| from another address | keeps waiting and shows it | yes, linked |
| after the time was up or the run ended, or a second reply | shows it | yes, linked |

One mail counts once, however often the mailbox gives it. Only the address counts: a colleague of the customer who
answers starts a run of its own. For a second question send a second email and wait for that one.

The mailbox that receives has to be the one that sends, or get its replies: with Gmail that is one account. This was
built against recorded answers of Gmail and has not yet been tried with a real mailbox.

**Practice.** Where every connection of a workflow is a stand-in (`pglite` or `fake`), the page of a waiting run lets
you answer as the customer or let the time pass. With one real connection both are refused.

### One workflow that leads others

`flow/run-workflow` hands a part of the work to another workflow of the same workspace. That workflow gets a run of its
own, with its own page, cost, reviews and retries, so each specialist can be tried, tested and changed alone.

```yaml
nodes:
  check_credit: { use: flow/run-workflow, config: { workflow: credit-check }, in: { customer: $.trigger.customer } }
  decide:       { use: decisions/rules, in: { limit: $.nodes.check_credit.output.nodes.score.limit } }
  tell_a_person: { use: reviews/person, in: { data: { problem: $.nodes.check_credit.error } } }
edges:
  - check_credit.finished -> decide
  - check_credit.failed -> tell_a_person
```

- `in` is what the trigger of the other workflow takes. Its result is the result of every box, under `output.nodes`.
- It takes the `failed` exit when the other run failed, was cancelled, or has no deployment on the same label.
- With `wait: false` it only starts the other run and goes on at once, by its one exit, with `runId`.
- The other run is on the same label and for the same customer, live or test like the first.
- Cancelling a run cancels the runs it waits for. One that it only started goes on.
- What it waits for counts for its own cost and token limit, and gets no more than what is left of it. Each run shows only
  what it spent itself.
- At most three levels, and never a workflow that is already running further up. The box then fails, and says the path.
- Several of them run one after the other. A replay starts none: it takes the results from the record.

A package made by `ops export-workflow` holds one workflow, so move the others too.

### Parts for any trade

Six library steps that do not know what a workflow is about. They run with a scripted model in `tests/library-parts.test.ts`:
that proves what each step does with an answer, not how well a model reads or judges. Try yours on your own examples.

**`agents/extract-fields`** takes named fields out of a text, each with a type, and names the required ones it did not find.
A field with `list: true` takes several plain values (not records with fields of their own). With `quotes: true` each value
comes with the words it was read from, and code looks for those words in the text: a value without them is asked for again,
then left out and listed in `doubts`. That shows the words are there, not that the value reads them right. The one exception is a date:
a date that is another day than its quoted words give is asked for again too. A date that can be read two ways, such as 03/05/2019, passes in either reading.

**`code/fill-letter`** puts values into a letter a person wrote, with `{{name}}` where a value goes. No model is asked, and a
value that is missing stops the step, so no letter goes out with a gap. It answers the subject in `re`, or takes `subject`.

**`code/gather`** makes one list out of a finished for-each: map its `items` to `results` and name in `from` the step whose
result counts. What left through an exit named in `apart` is kept in a list of its own, turns that gave nothing are
numbered in `empty`, and `missing` names the `expected` ones nobody gave. It can sort, for example the worst rating first.

**`code/compare-answers`** lays the answers of several sources to the same questions side by side and says where they agree,
differ, stand alone or are silent. Each source is an input with its name, or all come as a list in `sources`. It picks no
winner and makes no average. Put a rule on `differCount`, and give `why` to the person. Spaces and capitals do not count as a
difference; any other character does, so "Ltd" and "Limited" differ.

**`agents/judge`** rates a text against a list of yes or no questions in its settings, each asked so that yes is good. The
model answers, with a quote and a reason, and code works out the exit: `fail` when a question that must be met gets a no,
`unsure` when one cannot be told, its quote is not in the text or the votes differ, else `pass`. Send `unsure` to a person, and `why`
back to the step that wrote the text. `votes` asks up to five times; each is a paid call, and one model asked three times
can be wrong three times. A yes counts without a quote, and `warnings` then holds a sentence that says nothing shows it. With
`needsQuote: true` on a question its yes counts only with words of the text: a yes without them, or with words that are not
in the text, is "cannot tell", so a question that must be met sends the text to `unsure`. Use it for what the text has to
hold, not for what it has to be free of, where there is nothing to quote. A judge whose quote was not in the text is asked
again, and on that try its yes to that question needs a quote as well. The same checklist
(`packages/core/src/checklist.ts`) is there for other code.

```yaml
  check: { use: agents/judge, in: { text: $.nodes.write.text, about: $.trigger.body }, config: { model: claude-haiku-5-5, votes: 3, checks: [{ id: q1, question: "Does it answer what was asked?", needsQuote: true }, { id: q2, question: "Is it free of jargon?", must: false }] } }
```

**`code/reconcile`** holds what should be there against what is there, by a key: every record once, the compared fields the
same and the totals equal to the last digit. Exit `balanced`, or `off` with each record that is missing, extra, there
twice or different. Records left out on purpose go into `left_out`. Two empty lists are `off`: nothing was compared.

## 2. A new component kind

Only when a box needs different *treatment*, not just a different job. Most new things are a new component of an existing kind.

1. Add a line to `KIND_INFO` in `packages/core/src/component.ts`: `folder`, default `tries`, and `writes` (true when the
   box changes something outside; policy rules then apply to it and replay gives it stand-in answers). `pauses` says why
   such a box can let go of the run (it is then refused where items run at once), `own` keeps the kind for the library.
2. Create the folder `packages/components/src/<folder>/` (the layer lint picks it up from `KIND_INFO`).
3. If the kind changes how the graph is built (like `trigger` and `for-each`), also change
   `packages/runtime/src/compile.ts` and `graph.ts`; plain kinds need nothing else.
4. The builder (`apps/control-api/src/builder.ts`) and the palette read the table; nothing to edit there.

## 3. A new tool

A tool is a function boxes call as `ctx.tools.call('name', input)`. It is recorded, so replay never runs it again.

1. Create `packages/components/src/tools/<name>.ts` exporting a `Tool` (`name`, `call(input, deps)`). `deps` has
   `documents` (the tenant's own folder), `scope` (tenant, workflow, box, customer) and the services below.
2. Add it to the array in `packages/components/src/tools/index.ts`. A client repo passes `createPlatform({ tools: [...] })`.
3. A component lists it in its `tools: [...]`.

A tool that needs a model uses `deps.model`, the model of the box that calls it: the call is in the run's record, under its limits
and in its cost. It is optional, because a tool can also be called outside a run.

The built-in `table-insert`, `table-find`, `table-update` and `table-claim` tools are the only way a box reaches a client's [data tables](console.md#data-tables).

The built-in `list-knowledge` tool lists the collections of documents the run may read (its scope decides, never its input); `agents/assistant` calls it to find the collections of the customer of a conversation.

**A tool that needs a new service** (reading memory was the first): add the interface to `ToolServices` in
`packages/ports/src/index.ts`, implement it in `packages/services/src`, and add one line to `toolServices` in
`apps/control-api/src/platform.ts`. Nothing in the harness changes, and the tool is replay-exact.

## 4. A new adapter

An adapter implements a port in `packages/ports/src/index.ts`.

| Port | Example | Files |
| --- | --- | --- |
| `Database` | MySQL for a client's ERP | `packages/adapters/src/<x>/<name>.ts`; export it from `packages/adapters/src/index.ts`; plug it in as a connection kind (section 5) |
| `Http` | a client's API with its own auth | same |
| `ModelProvider` | another model host | implement `supports(model)` and `generate`; pass `createPlatform({ extraProviders: [...] })`; add its models with `PUT /v1/models/:name` |
| `Documents` | S3 or R2 | implement `put/get/exists/list/delete`; pass it where `createPlatform` builds `documents` (`documentsDir` today; add an option next to it) |
| `Queue` | pg-boss | implement `enqueue/claim/complete/fail/touch`; one place in `platform.ts` |
| `Vault` | a cloud secret manager | implement `get(ref)`; `createPlatform({ vault })` |

Adapters import only `core` and `ports`. Tests use the fakes (`FakeProvider`, `FakeHttp`, `MemoryDocuments`); nothing in the suite calls out.

## 5. A new connection kind

A connection kind is how a named connection (a row on the Connections screen) turns into an adapter.

1. Write the adapter (section 4), a function `(ctx: { settings, secret }) => Promise<Database | Http>`.
2. Plug it in: `createPlatform({ drivers: { database: { 'my-kind': factory } } })` (or `http`). The built-in kinds
   (`postgres`, `pglite`, `fetch`, `fake`) are in `platform.ts`.
3. A tenant gets one with `PUT /v1/connections/:name` `{ kind: 'my-kind', settings, readOnly, secretRef }`. The factory
   adds read-only enforcement, rate limits and staging dry-run on top; the harness adds recording and replay.

## 6. A new trigger

A trigger has two halves: the **component** that shapes the payload, and the **ingress** that receives it.

1. Component `packages/components/src/triggers/<name>.ts` (kind `trigger`): its `input` is the payload the ingress sends,
   its `output` is what later boxes read as `$.trigger`. Register it (section 1).
2. Ingress: call `ingress.accept({ tenantId, workflow, kind: '<your kind>', payload, dedupeKey })`
   (`packages/services/src/ingress.ts`). The **dedupe key is the important part**: use whatever the source guarantees
   to be unique per event (an email's Message-ID, a queue message id), so a repeated delivery starts no second run. For a
   source that polls or listens, add a method next to `webhook`, `pollMailbox` and `consume`; large payloads go to the
   tenant's storage first and the payload holds a reference. The kind is a free string; no type changes.
3. A tenant adds a source with `PUT /v1/sources/:name` `{ kind, workflow, settings }`.

`triggers/chat` is the trigger of a conversation with an [assistant](assistants.md): it has no source of its own, the assistant service starts one run for each message.

`agents/assistant` is the box that answers such a message from the collections, tables and tools its settings allow; put it after `triggers/chat` in a workflow of your own when a turn needs more steps than the standard one.

## 7. A new workflow

A workflow is a file: boxes, arrows, and where each box's input comes from.

1. Create `workflows/<name>/workflow.yaml`. Format (parsed by `packages/core/src/ir.ts`):
   `workflow` (name), `nodes` (id to `{ use, label?, config?, in?, over?, max_visits? }`), `edges` (`a -> b` or
   `a.exit -> b`). Exactly one trigger. `in` maps each input field to a path (`$.trigger.x`, `$.nodes.<box>.x`,
   `$.item`, `$.index`, `$.run.id`), to `{ first: [path, path] }` (first one that exists), or to a literal. A literal may
   not contain paths. Box ids may not be `request`, `trigger`, `run`, `nodes`, `ports`, `visits`, `each`, `item`, `index`.
2. Check it: `POST /v1/workflows/validate` (or `analyzeWorkflow` from `@ap/runtime`) reports every type error, missing
   component, unknown setting and unreachable box at once.
3. Deploy it: `platform.deployWorkflow(tenantId, yaml)` or `POST /v1/workflows/:name/bundles` then `/labels`.
   A draft may have boxes whose component does not exist yet ("needs code"); staging and live may not.
4. Tell it what to run on: prompts (`prompts.addVersion`), models (`PUT /v1/models/:name`), connections, a source.
   `apps/control-api/src/demo.ts` shows one tenant set up for order intake; copy that, not the workflow.
5. Test it with `createPlatform()` plus `deployWorkflow` and `ingress.api` or `runOnce`, as in `tests/extending.test.ts`.

## How a client folder's own box is run

A box in a client folder (`clients/<workspace>/<name>/components/<folder>/<box>/component.ts`) is code that a model or a person wrote for one client. It runs in a process of its own, one per try. The library and the blueprints' boxes ship with the product and run in the server.

`AP_BOX_ISOLATION` is `on` or `off`. Left unset, it is on: for `pnpm start`, `pnpm console` and the desktop app. Off means the box runs inside the server, with its secrets and files, and the log and the account menu of the console say so. A box that cannot be run apart is not run in the server instead: it does not load, and the log says why. A deployment carries the code of its boxes, and that code is what runs, in the same way, on the console and on a server. A server loads the client folders only for deployments made before that: see [client boxes](deploy.md#client-boxes).

What the box gets is `ctx` (the same members as above, checked by the same allow lists and recorded the same way) and the network. What it cannot do:

- read the server's environment variables, or read or write any file;
- start a program, a thread or a native addon, or read the server's memory;
- take the server down with an endless loop or by using up memory;
- keep anything in a module variable for the next run;
- import a file outside its own client folder, or a package other than `zod`, the platform's own and Node's. A box of a deployment may not import Node's either (`node:crypto` and the like): its code is what was stored and the platform, nothing else. All of it together, with the files the boxes import, may be 10 MB; keep data in a data table or a document.

So a box written by hand that used `process.env`, files, `child_process` or a cache in a variable has to get what it needs through `ctx` instead.

Differences from a box in the server: `ports` must be a fixed list or a list taken from the box's config (`ports: (c) => c.classes`), and any other function of the config, which a library box may use, keeps a client box from loading; a refinement in its contract, and a setting it converts first (`z.coerce`, `z.preprocess`), is checked when the box runs, not when the workflow is compiled; `db.transaction` is not available. Running the box inside the server again (`AP_BOX_ISOLATION=off`, not on a server stack) lifts these.

A client box may not have the name of a box of the library. One that does, or that cannot be loaded for any other reason, is not replaced by the library box of that name: a workflow that names it does not compile, and says why.

| Limit | Setting | Default |
| --- | --- | --- |
| Time for one try | the box's `timeout` | then the process is killed |
| JavaScript memory of one box, MB | `AP_BOX_MEMORY_MB` | 256; the whole process may hold 256 MB more |
| Boxes running at once | `AP_BOX_PROCESSES` | 8 |

**What this is not.** A box can reach the network: the internet, services on the same machine and on the server's own network, and it can send out any data it was given. Node's permission model, which this uses, is not a defence against hostile code. So the rule stays: read the diff before Accept, and do not run a box from someone you do not trust.

## The proof

The `claim-check` workflow was built by following sections 1, 3 and 7 literally: a new decision `decisions/fact-check`,
a new tool `search-memory` that reads approved memories, and `workflows/claim-check/workflow.yaml`.

Files touched, with the tool reading memory for the first time: `decisions/fact-check.ts` (new),
`tools/search-memory.ts` (new), `tools/index.ts` (1 line), `components/src/index.ts` (2 lines), `ports/src/index.ts`
(the `MemoryReader` interface), `services/src/memory.ts` (the search), `platform.ts` (1 line), `workflow.yaml` (new),
the test. For the next component that only uses an existing tool the list is: its file, 2 lines in `index.ts`, its test.

What the first attempt needed that the first draft of this guide did not say, and what was changed so that it does:

| Found | Why it was a smell | Change |
| --- | --- | --- |
| A tool could only reach `documents`; reading memory meant editing the harness, the engine deps, the ports and the platform | five places for one capability | `ToolServices` and `toolServices`: one interface, one implementation, one line |
| A tool got no idea who was asking | memory of one customer would leak into another customer's check | tools receive `scope` (tenant, workflow, box, customer); the memory search honours it |
| The kinds of box were listed in four places (core, builder, lint, harness `=== 'action'`) | a new kind meant four edits | one table, `KIND_INFO` |
| `tools/` was both a folder of boxes in the design and a flat file of tools in the code | which one is a `tools/fact-check`? | `tools/` holds callable tools only; a box lives in the folder of its kind (`decisions/fact-check`) |
| Putting a workflow in place meant copying 12 lines out of `seedOrderIntake` | every new workflow repeated them | `platform.deployWorkflow` |
| A client repo could not add a component, tool or connection kind without editing `platform.ts` | the framework is meant to be reused | `createPlatform({ components, tools, drivers })` |
| `IngressKind` was a closed list that included a `schedule` that does not exist | a new trigger meant a type edit; the list lied | an open string; `schedule` removed from the list |
| `tries`, `timeout` and `on_fail` had to be re-declared by every component, and a typo in any setting was dropped silently | surprising, and silent | harness settings work on every box; unknown settings are compile errors |
