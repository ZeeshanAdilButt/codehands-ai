# Control API
Code Hands AI control API (Hono, JSON over HTTP). Code: `apps/control-api/src/app.ts`. A test
(`tests/api-docs.test.ts`) fails when a route exists that is not listed here, so this page cannot drift.

## Conventions

| Thing | Rule |
| --- | --- |
| Tenant | `x-tenant-id` on every `/v1` call. Letters, digits, `-`, `_`, up to 63 characters, and the tenant must exist (404 otherwise). |
| Role | Sign in with a session (cookie or `Authorization: Bearer jfs_...`), see "Accounts, workspaces and the client view". A machine using the shared key sends `x-role`: `agency-owner`, `agency-builder`, `client-admin`, `client-staff` (`owner` is accepted as `agency-owner`). **No `x-role` means `client-staff`.** A person's role comes from their seat in the workspace. |
| Actor | `x-actor` (a name) is written to the audit log and to prompt, memory and label changes. |
| Key | A machine sends `authorization: Bearer <AP_API_KEY>`. The server only listens on 127.0.0.1 unless `AP_API_KEY` is set. |
| Errors | `{ "error": "text" }` and, when there are several problems, `"errors": ["..."]`. 400 bad input or a workflow that does not pass its checks, 401 key, 403 role, 404 not found, 409 the state does not allow it (score gate, nothing to roll back, wrong workflow), 413 a body over 1 MB (sign-in and Slack routes) or 25 MB (the rest), 500 a bug. |
| Lists | `?limit=` is 1 to 500 (default 50). Anything that is not a number is a 400. |
| Live | `GET /v1/runs/:id/stream` is server-sent events; each event has the event type as its name and the event row as data. |

Who may write: in the tables below `owner` means the agency (`agency-owner`; most calls also `agency-builder`; going live is `agency-owner` only). `client-admin` = prompts (when the workspace allows them), memories, replay, scoring. `client-staff` = start runs, answer reviews, mark a run correct, cancel, propose a memory. The exact role list for every route is in "Who may call what" below; the guard in `auth.ts` enforces it before any handler runs.
- Every answer has `X-Request-Id`. A call that changes something, is refused, fails or takes over 2 seconds is logged with that id, and a run it starts is logged with the run id, so one call can be followed to the job (docs/runbook.md). A 500 body is `{ error, requestId }`. An `X-Request-Id` you send is not this id: on a webhook it is the key that stops a retry becoming a second run.

## Screens and their endpoints

### Flows (list) and the flow editor

| Call | Role | What it gives the screen |
| --- | --- | --- |
| `GET /healthz` | none | liveness |
| `GET /v1/workflows` | any | one row per workflow: labels, bundle count, run summary |
| `GET /v1/workflows/:name?label=` | any | the workflow as stored (`ir`), its tuning, labels, and diagnostics (errors, warnings, boxes that need code) |
| `GET /v1/workflows/:name/graph?bundle=&label=` | any | the canvas picture of one deployment (`graph`, `ir`, `check.errors`) and per box the order of the fields it takes and gives, as its contract lists them (`fields`, for showing recorded data); by bundle id, else by label (live when not said) |
| `POST /v1/workflows/validate` | any | `{ yaml }` or `{ ir }`: check a draft without saving; every mapping error, missing box and build job |
| `POST /v1/workflows/:name/bundles` | owner | `{ yaml, codeRef? }` saves new wiring as a draft, with the custom code of the draft (or else live) version it follows; `{ baseBundleId, prompts?, nodeConfig? }` saves a prompt or setting change as a new bundle. A draft may have boxes with no component; per-box settings are checked |
| `GET /v1/workflows/:name/needs-code?label=` | any | boxes whose component does not exist, each with the contract worked out from the wiring (the Builder) |

### Blueprints (the Ask AI interview and the library)

| Call | Role | What it gives the screen |
| --- | --- | --- |
| `GET /v1/blueprints?q=&businessType=&uses=` | owner, builder | the ready-made workflows, ranked against free text, a business type or components used; each card has `score` and `why` |
| `GET /v1/blueprints/:name` | owner, builder | one blueprint with its workflow file, prompts and interview questions |

### Connectors

| Call | Role | What it gives the screen |
| --- | --- | --- |
| `GET /v1/connector-library` | owner, builder | every connection kind in plain words (Gmail, SMTP for sending, REST, SQL, HubSpot, Odoo, Business Central) with its settings and what the secret holds, and the document types a workflow can take in |
| `POST /v1/connections/:name/test` | owner, builder | `{ env? }`: opens the connection and makes one harmless call (`select 1`, or one read-only request). Answers `{ ok, detail, ms }`. It talks to the real system |

### Box drawer (Config, Prompt, Tests, Runs, Code)

| Call | Role | What it gives the screen |
| --- | --- | --- |
| `GET /v1/components` | any | the palette: every component with kind, exits, prompts, tools, connections and the JSON schemas of config, input and output (draw the form from these) |
| `GET /v1/components/:folder/:name/usage` | any | every workflow label that uses this component, with box ids ("before saving a shared component") |
| `GET /v1/prompts`, `GET /v1/prompts/:key` | any | prompt keys with the live, draft and newest version and how many customers have their own text; versions with labels; customer texts (`layers`) |
| `POST /v1/prompts/:key/versions` | client-admin | a new version (becomes `draft`, or `live` for the first) |
| `PUT /v1/prompts/:key/labels/:label` | client-admin | `{ version }` moves a label (going live is this) |
| `GET /v1/prompt-use` | agency | per prompt key: the workflows and boxes that use it, per label, with the version that deployment froze; a box also has its place in the workflow and the models it asks |
| `GET /v1/prompts/:key/customers`, `GET /v1/customer-texts?customer=` | any | the text customers have of their own, for one prompt or of one customer: `{ key, customer, name, live, draft, versions }`; a version has `version`, `text`, `mode`, `note`, who and when |
| `POST /v1/prompts/:key/customers/:customer/versions` | client-admin | `{ text, mode?, note?, live? }`: a new version of that text. It is a draft until it is made live. `mode` is `add` (after the prompt, the default) or `replace` (instead of it) |
| `PUT /v1/prompts/:key/customers/:customer/labels/:label` | client-admin | `{ version }` points `live` or `draft` at a version, an earlier one too; `null` takes it away. A run keeps the version it started with; the next run gets the new one, without a deployment |
| `PUT /v1/prompts/:key/layers/:customer` | client-admin | `{ text }`: saves a new version (`add`) and makes it live in one step |
| `POST /v1/prompts/:key/preview` | any | what the model would be sent: `{ customer?, version?, text?, customerVersion?, customerText?, workflow?, nodeId? }` gives `parts` (`prompt`, `customer`, `memory`, each in pieces that say where they come from) and `missing` (customer values that are not there and have no default). Nothing is saved and no model is called |
| `GET /v1/prompts/:key/customer-metrics?workflow=` | any | the figures below per customer and per version of the customer's text |
| `GET /v1/prompts/:key/metrics?workflow=` | any | per version of one prompt, newest first: live runs of the last 90 days that used it, pass rate (the box finished, did not hand off to a person, and no review changed a field it produced), retries per run, review-correction rate, handed off, failed, average tokens and cost per run, and the test score of each deployment that pins it (`testScore` is the first such deployment's) |
| `GET /v1/prompt-metrics?workflow=` | any | the same for every prompt key |
| `GET /v1/workflows/:name/tests` | any | the test cases of the workflow with the last score |
| `GET /v1/workflows/:name/boxes/:nodeId/runs` | any | recent visits of one box: status, exit, ms, cost, model, error |
| Code tab | | **not built**: reading a component's source at the live commit needs the git integration (phase 2) |

### Knowledge

Documents that workflows answer from. What the settings mean: [knowledge.md](knowledge.md).

| Call | Role | What it does |
| --- | --- | --- |
| `GET /v1/knowledge`, `GET /v1/knowledge/:base` | agency | the knowledge bases; one with its settings, documents, the steps that search it (`usedBy`) and which embedding providers are ready. `withoutContext`, `contextTokens` and `contextUsd` are about the lines of context, `contextWork` estimates writing all of them |
| `POST /v1/knowledge` | agency | `{ title, name? }`. The `name` is what a step gives as `base` |
| `PATCH /v1/knowledge/:base`, `DELETE ...` | agency | `{ title?, settings?: { chunk?, search?, embedding?, context? } }`. `search.rerank` names the model that sorts again, `context` the one that writes the lines of context; `null` is off. Another `chunk` cuts every document again. Deleting takes the documents and files with it |
| `POST /v1/knowledge/:base/documents` | agency | `{ id?, title?, tags?, filename?, contentType?, data, encoding?: 'base64' }`. The same `id` replaces the document |
| `GET /v1/knowledge/:base/documents/:id`, `PATCH`, `DELETE` | agency | the text and its passages (`context` in a passage is the line a model wrote, not the document); `{ title?, tags?, enabled? }`; remove it |
| `POST /v1/knowledge/:base/documents/:id/preview` | agency | `{ by, size, overlap }`: the passages another way of cutting would give. Nothing is changed |
| `POST /v1/knowledge/:base/vectors` | agency | makes vectors for up to 64 passages with the chosen model: `{ done, left, tokens }`. Call again while `left` is above 0. This can cost money |
| `POST /v1/knowledge/:base/context` | agency | has the chosen model write a line of context for up to 12 passages: `{ done, empty, left, tokens, costUsd }`. Call again while `left` is above 0, and make vectors afterwards. This can cost money |
| `POST /v1/knowledge/:base/search` | agency | `{ question, tags?, settings? }`: what a step would get, `{ found, passages, searched, warnings, sorted? }`. With `rerank` set it asks that model, which can cost money; `settings: { rerank: null }` does without |
| `GET /v1/knowledge/:base/questions`, `POST`, `DELETE /v1/knowledge/:base/questions/:id` | agency | `{ question, documents, quotes?: [{ document, text, grade? }] }`: questions with the documents that answer them, and the sentences if you like (grade 2 answers, 1 helps); an empty list means that none does |
| `POST /v1/knowledge/:base/compare` | agency | `{ rerank? }`: how each way of cutting and searching does on those questions: `recall`, `ndcg` and `mrr` over the `answerable` ones, `silent` over the `unanswerable` ones, `reach` among the first 30. Only with `rerank` a model is asked, once for each question, and `asked` says what it took |

### Customers

The customers of a client: the businesses or people who write to that client. (A workspace is a client.)

| Call | Role | What it gives the screen |
| --- | --- | --- |
| `GET /v1/customers` | agency | `{ days, customers, unlisted }`: every customer with live runs, success, cost and last run over 30 days. `unlisted` are names that runs or prompt texts use without a customer behind them |
| `POST /v1/customers` | agency | `{ name, id?, match?, values?, workflows?, note? }`. The `id` is made from the name; give one to take over a name from `unlisted`. 409 when a rule already belongs to another customer |
| `GET /v1/customers/:id`, `PATCH /v1/customers/:id` | agency | one customer; the same fields to change |
| `POST /v1/customers/:id/archive`, `.../restore` | agency | an archived customer is not recognised and has no workflow of their own; texts, values and runs stay |
| `POST /v1/customers/:id/match-test` | agency | `{ sample }`: an email with its `From:` line, one address, or JSON (`{ headers, body }` or only the body). Says whose it is and by which rule. Nothing of it is kept |

**Whose message it is.** A customer named by the caller (`x-customer`, or `customer` in the API) wins and is kept as it is
written. Otherwise the rules (`match`) are looked at, the more exact kind first: `{ kind: 'address', value }`,
`{ kind: 'domain', value }` (exactly this domain, not one below it), `{ kind: 'header', name, value }` (webhooks),
`{ kind: 'field', path: '$.order.account', values }`. No rule fits, or two customers fit equally well: the run has no
customer. The address is the `from` of the message, which a sender can forge, so a customer's text and values must hold
nothing another customer may not read.

**Values.** `values` fill `{{customer.tone}}` in a prompt or in a customer's text; `{{customer.name}}` is the name, and
`{{customer.tone|friendly}}` says what to use without one. A value that is missing and has no default stops the box in a
run with a clear error, in a live run too. Only a text saved before live runs did so (`needsValues: false` in the lists of
versions) goes on as it was: a live run sends the place as it is written. A value given to the customer afterwards is used
in a replay; the same delivery sent again still gives the run that stopped.

**Own workflow.** `workflows` is `{ asked: other }`: a live run asked for on the first goes to the second, if that one is
live. Tests and drafts run what was asked for. A message delivered twice gives one run, whatever changed in between.

### Runs

| Call | Role | What it gives the screen |
| --- | --- | --- |
| `GET /v1/runs?workflow=&status=&mode=&limit=` | any | the list; the filter choices it offers (workflows, triggers, customers) are those of the last 90 days |
| `GET /v1/run-list?status=&workflow=&trigger=&customer=&mode=&from=&to=&q=&sort=&limit=&offset=` | agency | the Runs screen: `{ items, total, totalCostUsd, counts, workflows, triggers, customers, causes }`. `status` and `mode` (`live`, `test`, `replay`) may list several (`failed,waiting`); `sort` is `newest`, `oldest`, `cost` or `duration`; `items` carry duration, box count, the box a run stopped at and, for a waiting run, `waitingFor` (`{ kind, until }`, kind `person`, `time`, `message` or `child`); `about` is the summary of the result or the subject of the message, when the run has one; `causes` group failed runs by reason, each with an `example` in the words of the newest run |
| `GET /v1/runs/:id?view=` | agency | the run (`answeredBy`: the models that answered it), a row per box visit (input, output, exit, cost, tokens, model, prompt versions), its reviews, its other waits (`waits`), what it is paused at now (`waitingFor`: `{ id, nodeId, kind, since, until, who }` or null; `who` was asked by email), its emails when a box waits for a reply (`messages`: `{ id, nodeId, direction, outcome, about, from, to, subject, body, at, startedRunId }`, outcome `sent`, `woke`, `automatic`, `early`, `late` or `other sender`), the run whose email its own one answers (`replyToRunId`), the run whose box started it (`caller`: `{ id, workflow, status }` or null), the runs its own boxes started (`called`: `{ id, workflow, status, costUsd, nodeId, visit, waits, createdAt }`), whether `practice` is possible and its newest 2,000 events, in order, with `eventsTotal` (all of them through `/events`), and the texts the boxes ran with: `prompts` (by version), `customerTexts` (`{ id, key, customer, version, text }`; with `customerName` and `mode`) and `memories`. `view=summary` leaves the boxes, events and texts out, for a page that asks again and again |
| `GET /v1/runs/:id/trace?limit=` | agency | where the time and the money went, as a tree: `{ root, totals, shown, now, callsLeftOut, purged }`. A span has `id`, `kind` (`run`, `box`, `loop`, `item`, `try`, `model`, `tool`, `database`, `http`, `person`, `pause`, `queue`), `name`, `start`, `end` (null while it goes on), `ms`, `waitMs` (waiting for a person, the next try or a worker), `workMs`, `state` (`ok`, `failed`, `running`, `waiting`, `cancelled`), cost, tokens, model and `children`. A `pause` with `waitFor` (`{ kind, until, expired }`) is a box that waits for a time, a message or another run; without it, the wait for the next try. No prompt, input or output is in it. At most `limit` spans (1,500; 5,000 at most): what failed, what is open and the slowest path stay, and a span says how many of its children are left out (`hidden`). `totals` always count the whole run. Of a run with more than 20,000 calls the newest 20,000 are read |
| `GET /v1/runs/:id/trace?span=&offset=&limit=` | agency | what is inside one span, a page at a time (200, at most 500): `{ span, offset, total, children }`; 404 when the run has no such span |
| `GET /v1/runs/:id/steps/:node?visit=&after=` | agency | one visit of a box (the first when `visit` is left out): `{ box, events, eventsTotal, reviews, approvals, prompts, customerTexts, memories, typedPrompt }`. `approvals` (`{ reviewId, by, at }`) say whose yes let an Action through a rule that needs one. `events` are the first 100 of that visit with their calls in full; `after` (a sequence number) gives the next ones. Hidden values are markers. 404 when the box did not run |
| `GET /v1/runs/:id/document?ref=` | agency | the original of a document this run was given, by the `ref` its data names. It is the file itself, with the values the run page hides, so each opening is written to the audit log (`document.opened`). PDF, pictures and plain text are shown, anything else is a download. 404 for a `ref` that is not this run's |
| `GET /v1/runs/:id/data` | agency | the tables each step read and wrote, in order: `[{ step, visit, system, table, op, rows, id, outcome, practice }]`. `op` is `read` or `write`, `system` is the connection (`null` for the own tables of the workspace), `outcome` is `done`, `failed`, `recorded` (a replay answered from the record) or `not_sent` (a try-out held the write back) |
| `GET /v1/data` | agency | `{ systems: [{ name, kind, practice, readOnly, steps, tables: [{ name, columns, uses }] }], calls, limit }`: the connected systems, the tables known of each, and the steps that used them in the latest `limit` calls |
| `GET /v1/data/rows?system=&table=` | agency | at most 100 rows: `{ from, columns, rows, more }`. `from` is `own`, `practice` (read from the table) or `runs` (what runs wrote, with `run`, `workflow` and `at`). Without `system` it is an own table. A real system is not asked |
| `GET /v1/runs/:id/events?after=` | any | new events after a sequence number (polling) |
| `GET /v1/runs/:id/stream?after=` | any | the same as server-sent events, until the run finishes, fails, waits or is cancelled |
| `POST /v1/workflows/:name/runs` | any | `{ input, requestId?, customer?, label? }`. Same `requestId` returns the same run. A `label` other than `live` needs `build.write` (403 otherwise). 404 when the workflow has no deployment on that label. A run on `draft` or `staging`, like a test run from the console, has `mode: test`: it runs for real but is left out of client views, costs, success rates and alerts |
| `POST /v1/runs/:id/replay` | client-admin | `{ promptTexts?, bundleId?, useBundlePrompts? }` replays with outside calls answered from the record. A non-empty `promptTexts` also needs `prompts.write` (403 for a client admin whose workspace does not allow prompts). "Rerun with another model" is: save a bundle with new `nodeConfig`, then replay with its `bundleId` |
| `POST /v1/runs/:id/practice` | agency | for a waiting run whose connections are all stand-ins (409 otherwise): `{ do: "reply", body, subject?, from?, automatic?, attachments? }` answers its last email as the customer, by the same way as a real one, and `{ do: "time" }` lets the time it waits for pass. Returns `{ runId }`: this run, or the one a late reply started |
| `POST /v1/runs/:id/cancel` | any | `{ cancelled: boolean }`; a queued, running or waiting run, and the runs it waits for; a working box gets the stop signal and nothing it returns afterwards is recorded; closes its reviews |
| `POST /v1/runs/:id/mark-correct` | any | `{ name, expected?, tags? }` makes a finished live or test run a test case; a replay is refused with 409 |
| `POST /v1/ingress/:source` | any | a webhook into a configured source. The body is JSON or empty, anything else is 400; 403 while the workspace is suspended |

### Review queue

| Call | Role | What it gives the screen |
| --- | --- | --- |
| `GET /v1/reviews` | any | open reviews with their data, options, the run's own input (`source`), who it is for, how many corrections the box had before, and its terms: `dueAt`, `alsoWith` (who is named since the time was up once), `need` and `votes` (`{ by, decision, at }`). Client roles see only the reviews of live runs |
| `GET /v1/reviews/history?limit=&offset=&workflow=&show=` | any | answered reviews: decision, changes, comment, how long it waited, and whether the correction was reused (`reuse`). `show=corrected` or `rejected` filters on the server. Client roles see only live runs |
| `GET /v1/reviews/:id` | any | one review with its run status, answer and who answered. For client people a review of a test or draft run is 404, here and when answering |
| `POST /v1/reviews/:id/answer` | any | `{ decision, changes?, comment? }`; `decision` must be one of the options; the first answer wins; repeating the same decision is harmless; another decision, or different changes, after it gets `409` with who answered; resumes the run. `409` as well when the time to answer is over. Where two people have to approve, this is one signed-in person's vote: `left` in the answer says how many more have to say yes, the machine key gets `400`, and so do `changes` |
| `GET /v1/feedback?limit=&offset=` | any | what people changed in reviews (for memory proposals), newest first |

The answer that counts is written to the audit log as `review.answered` with the decision, where it came from (`console`, `email-link`, `slack` or `mcp`), the run and the names of corrected fields. No values and no comment text.

### Tests

| Call | Role | What it gives the screen |
| --- | --- | --- |
| `GET /v1/workflows/:name/tests` | any | cases and last scores |
| `GET /v1/workflows/:name/test-matrix?bundles=` | any | cases (input, expected output), the newest bundles with labels and score, and the newest result of every case on every bundle |
| `GET /v1/workflows/:name/test-compare?bundles=` | any | per-box model usage, latency, cost, and score comparison across scored bundles |
| `POST /v1/workflows/:name/tests` | client-admin | `{ name, input, expected, tags? }` adds a case by hand (no recorded run). `expected` is a run result: `{"nodes": {"<box>": {...}}}`. 400 with `errors` listing each problem, 404 when the workflow has no deployment |
| `PATCH /v1/tests/:id` | client-admin | `{ name?, expected?, tags? }` (the input cannot change). A new `expected` removes that case's results and clears the score of every bundle that was scored with it |
| `DELETE /v1/tests/:id` | client-admin | removes the case and its results; a bundle's score becomes the mean of the cases that are left |
| `POST /v1/workflows/:name/tests/import` | client-admin | `{ format: "json" \| "csv", text }` adds up to 10,000 cases (10,000,000 characters; the whole request may be 25 MB), or none: 400 with `errors`, one line per bad row. JSON is a list of `{ name, input, expected, tags? }`. CSV has the columns `name,input,expected,tags`, with JSON in `input` and `expected` and tags separated by `;` |
| `GET /v1/workflows/:name/tests/export?format=json\|csv` | client-admin | every case as a file that import reads back. In CSV a name or tag that a spreadsheet would run as a formula is written with a leading `'`, which import removes |
| `GET /v1/workflows/:name/test-rules` | client-admin | `{ rules }`: how this workflow's test cases are compared, field by field. See "Scoring rules" below |
| `PUT /v1/workflows/:name/test-rules` | client-admin | `{ rules }` replaces them and returns `{ rules, changed }`. A change removes the workflow's results and clears the score of its bundles. 400 with `errors`, 404 when the workflow has no deployment |
| `POST /v1/workflows/:name/bundles/:bundleId/score` | client-admin | replays every case on a bundle; stores and returns the scores. A case whose run was removed by retention has status `purged` and is left out of the score (`score` is `null` when no case can be checked). See "Cases with no recording" below |
| `GET /v1/bundles/:id/test-results` | any | results per case for one bundle |

**Scoring rules.** With no rules every expected field must be exactly equal. A rule is `{ path, type }` for one field of `expected`, such as `nodes.read.total`; `[*]` means that field in every item of a list (`nodes.read.lines[*].sku`).

| `type` | The field passes when |
| --- | --- |
| `ignore` | it is not looked at, whatever is under it. A case whose every field is ignored does not pass |
| `number` | with `tolerance` (0 or more): the output is a number no further than that from the expected one |
| `text` | the text is the same ignoring case and all spaces |
| `contains` | the output text contains the expected text, ignoring case and with runs of spaces counted as one. An empty expected text only matches an empty one |
| `unordered` | the list holds the same items in any order; rules on the items still apply |
| `judge` | with `judgeId`: the text is exactly the same, or the workflow's judge passes the replay. The judge reads the input and the whole output of its box (it does not see the expected text), so the field must be under `nodes.<box>.` and not inside a list. A judge that fails to answer does not pass the field, and neither does one that is not sure: such a field is also listed in `needsPerson` of the result. Each such field whose text differs costs a model call |

A rule whose type does not fit the expected value (a tolerance on a text) is compared exactly. When there are rules, each result also has `reasons`, one sentence per missed field. Prompt proposals score with the same rules. A new version of a judge does not remove earlier results; score again to apply it.

**Cases with no recording.** A case written by hand or imported has no run to replay. It is run on its input with an empty record: models are called (for real, on every box, unless the model is a stand-in) and a write by an Action box gets a stand-in answer. When the run needs any other outside answer (a database, an HTTP read, a tool) or a person, the case scores 0 with status `needs_recording` and says which box, even if the box caught the error and finished. Its results carry `recorded: false`. To cover such a path, mark a finished run correct. Prompt proposals and cost estimates use only cases that have a recorded run.

### Deployments

| Call | Role | What it gives the screen |
| --- | --- | --- |
| `GET /v1/workflows/:name/deployments` | any | labels, bundles (with prompt versions and score) and the label history |
| `GET /v1/workflows/:name/deployments/:id/files` | any | what one bundle runs with, as files: `workflow.yaml` with the tuned settings, the pinned prompt texts and the stored custom code, each with a line on what it is for and the steps that use it |
| `GET /v1/workflows/:name/compare?from=&to=` | any | boxes added, removed or changed, arrows, per-box settings, prompt texts and custom code files between two bundles; `runWith` (`from`, `to`) when they differ in who answers for stand-in models |
| `POST /v1/workflows/:name/labels` | builder | `{ label, bundleId, minScore?, splitPercent? }`. `live` and `canary` need the owner, because both take live runs. A canary needs `splitPercent`. Staging, live and canary must compile with no missing component |
| `POST /v1/workflows/:name/rollback` | owner | `{ label? }` goes one step back; 409 when there is nothing earlier |

### Memory

| Call | Role | What it gives the screen |
| --- | --- | --- |
| `GET /v1/memories?status=&scope=&q=` | any | memories with scope, use count, who proposed and approved them, the run they came from, what they were learned from (`evidence`) and their dates |
| `GET /v1/memory-suggestions` | any | `{ boxes, unplaced }`: review corrections and runs marked wrong that no memory was made from yet, per box. No model is called. See [quality.md](quality.md) |
| `POST /v1/memory-suggestions` | client-admin | `{ workflow, nodeId, model }`: the model writes one rule from that box's evidence, stored as a `proposed` memory of the box. `201 { id, text, corrections, fails }`; 400 when there is nothing to learn or the model cannot be used; 409 when it repeats a rule or one is already being written |
| `POST /v1/memories` | any | propose (`global`, `workflow`, `node`, `customer`) |
| `POST /v1/memories/:id/approve`, `POST /v1/memories/:id/reject`, `POST /v1/memories/:id/retire` | client-admin | change status. Approve and reject apply only to a `proposed` memory, retire only to an `approved` one; anything else is a 409 that says how it stands |
| `POST /v1/memories/:id/widen` | client-admin | `{ to }` is `workflow` or `global`: shares a box or workflow memory wider. An approved memory goes back to `proposed` and needs approval again. 400 when that move is not possible |

### Connections, Models, Sources

| Call | Role | What it gives the screen |
| --- | --- | --- |
| `GET /v1/connections`, `PUT /v1/connections/:name` | any / owner | names, kinds and settings, whether a secret is set; never the secret. `secretRef` may only be the secret typed for that connection (`ws/<workspace>/<name>/<env>`) or an environment name that starts with `AP_CONNECTION_`; anything else answers 400 (see [deploy.md](deploy.md#secrets-of-connections)) |
| `POST /v1/workflows/:name/bundles` with `promptTexts` | owner, builder | takes in a workflow downloaded from another computer: `{ yaml, promptTexts, models?, replacePrompts? }` adds the prompts and a new bundle labelled draft. 409 names boxes this server lacks, or `promptConflicts` for texts changed here (send `replacePrompts: true` to take the file's). Model entries that are missing are added by an owner; for others they are listed in `modelsMissing` |
| `PUT /v1/connections/:name/setup`, `PUT` and `DELETE /v1/connections/:name/secret` | owner, builder | the Connections form: `{ env, kind, values, secret, readOnly, envRef }` saves a connection with its typed secret; `/secret` takes `{ env, secret }`, and `DELETE ?env=` removes a stored secret. No answer holds a secret. A server needs `JIFFY_VAULT_KEY` to store one ([deploy.md](deploy.md#secrets-typed-on-screen)), else 400 |
| `GET /v1/vault`, `GET /v1/features` | owner, builder | whether secrets can be stored (`writable`, `ok`, `error`, how many this workspace has); what this installation can do (`storeSecrets`, `gmail` and `slackEvents` with `available` and the `reason` when not; `builder`, false on a server, where the console's own `/api` routes are not there) |
| `GET /api/ai/run-with`, `PUT /api/ai/run-with` | owner, builder; changing it is for the owner | the console only: who answers the steps that name no real model ([console.md](console.md#the-consoles-own-routes), [what it changes](builder.md#workflows-that-run-on-your-own-plan)) |
| `DELETE /v1/connections/:name?env=` | owner, builder | removes a connection and the secret typed for it. 409 with the workflow's name while a live or canary workflow uses the live one. Recorded in the audit log |
| `GET /v1/mcp-sources`, `PUT /v1/mcp-sources/:name`, `DELETE /v1/mcp-sources/:name` | any / client-admin | per-tenant HTTP MCP servers (`transportType: "http"` only via API), allow-lists, and server-scoped Vault tokens (`mcp:<tenantId>:<name>`). A changed `url` needs the `token` again: a saved token is not sent to another address |
| `GET /v1/models`, `PUT /v1/models/:name` | any / owner | price list, switched-off models, fallback, `contextWindow` (largest input in tokens; absent means the published figure) |
| `GET /v1/sources`, `PUT /v1/sources/:name` | any / owner | what starts runs: email boxes, webhooks, Slack (message queues are not available: kind `rabbitmq` or `queue` answers 400; `PUT` also accepts optional `signingSecret` stored in Vault as `slack-signing:<tenantId>:<name>`) |
| `DELETE /v1/sources/:name` | owner, builder | removes a trigger with its token and signing secret. With the last email trigger the stored Gmail sign-in goes too, unless a live workflow uses its `mcp.email` tools. 409 while it is on and starts a live workflow: pause it first. Recorded in the audit log |
| `PATCH /v1/sources/:name` | owner, builder | `{ enabled }`: pause or resume a trigger. Paused, it starts nothing: webhook calls and Slack events are refused and its mailbox is not polled (mail that arrived meanwhile is read after resume). Saving the trigger again does not switch it on. Runs already going carry on. Recorded in the audit log. 404 for an unknown name |

**A token for a webhook sender.** Do not give an outside system `AP_API_KEY`: whoever holds it can act in any role. `POST /v1/sources/:name/token` answers `201 { token }` (`jfw_...`, shown once; only its hash is stored). The sender calls `POST /v1/ingress/:name` with `authorization: Bearer jfw_...` and `x-tenant-id`. The token starts that source and opens nothing else; `x-role` is ignored. A new token replaces the earlier one, `DELETE /v1/sources/:name/token` removes it.

### Model calls

What the model gateway and the two adapters (Anthropic, and OpenAI-compatible for OpenAI, DeepSeek and others) do with each call:

- **Request options.** `modelFacts` (`packages/core/src/model-facts.ts`) says whether a model takes `temperature` and a forced tool choice. Newer Claude models and OpenAI reasoning models are asked without them. When a provider still refuses an option as unsupported, the call is made again without it, and, if that works, later calls leave it out (a refused response format is only left out of that one call).
- **Input size.** The gateway estimates the input (four characters to a token, on purpose low) and compares it with the model's `contextWindow`, or the published figure. A model that cannot take it is skipped: its `fallback` or the next model of the box's policy is tried, and with none the box fails before any call, naming the size and the limit. It is not retried, and `on_fail` applies. A provider's own "too long" answer is reported the same way. A model with neither figure is not checked.
- **Prompt caching.** For Claude, the system text and the part of a stored prompt before its first `{{placeholder}}` are marked for the cache; a part under the model's minimum (512 to 4,096 tokens) is not cached and costs nothing extra. Above it, writing the cache costs 25% more than plain input on that call and pays back only when the same opening is used again within five minutes, so a workflow that runs rarely pays slightly more. OpenAI and DeepSeek cache by themselves. `tokensIn` counts cached input too, and each box records how much was read from and written to the cache. Cost prices those parts by `modelFacts`, unless the provider reports a cost itself. Higher price tiers for very long prompts are not modelled.

Request shapes and figures come from these public pages, read in December 2026: platform.claude.com/docs (`build-with-claude/prompt-caching`, `build-with-claude/context-windows`, `about-claude/models/overview`, `api/versioning`, the Sonnet 5.6 and Haiku 5.5 migration guides), developers.openai.com/api/docs (`guides/prompt-caching`, `guides/reasoning`, `pricing`, the model pages) and api-docs.deepseek.com (`guides/kv_cache`, `guides/thinking_mode`, `quick_start/pricing`). Check them again when adding a model.

### Monitoring, budgets, audit

| Call | Role | What it gives the screen |
| --- | --- | --- |
| `GET /v1/monitoring/:workflow?bucket=&bundleId=` | any | summary and a per-box rollup by hour or day |
| `GET /v1/monitoring/:workflow/compare?bundles=a,b&since=` | any | live runs of bundles side by side (default: the live and canary bundles, runs since the canary was set): runs, finished, waiting, failed, share that needed a person, review corrections, box retries per run, cost and time per run; also the labels with the canary split |
| `GET /v1/monitoring/alerts` | any | alerts computed now |
| `GET /v1/budgets`, `PUT /v1/budgets/:scope` | any / owner | limits and today's usage (`run`, `tenant-day`) |
| `GET /v1/retention` | owner | `{ enabled, fullDays, keptDays, updatedBy, updatedAt, lastRunAt, purges }`: how long this workspace keeps run data and the latest removals |
| `PUT /v1/retention` | owner | `{ enabled, fullDays, keptDays }`: days from 1 to 3650, `keptDays` (reviewed runs and test cases) not under `fullDays`. While enabled, the server removes what is past its age every 10 minutes |
| `POST /v1/retention/purge` | owner | removes payloads, run state and stored files past their age now; `{ fullDays?, keptDays? }`, else the saved days, else 30 and 90 |
| `GET /v1/audit?limit=&offset=` | any | who changed what, newest first. 100 rows unless said, at most 500 |
| `GET /v1/queue` | any | queue counts by status |


## Accounts, workspaces and the client view

Sign-in problems also carry a `code`. This part covers accounts, workspaces and the client view, and lists who may call every route.

### Calling it

Four ways in:

| Who | How | Workspace |
| --- | --- | --- |
| A person in a browser | the `jiffy_session` cookie set by sign-in (HttpOnly, SameSite=Lax) | from their seat; agency people send `x-tenant-id` |
| A person in a script, or the console as an app | `Authorization: Bearer jfs_...` (the `token` from sign-in) | same |
| A machine | `Authorization: Bearer <AP_API_KEY>`, `x-tenant-id`, optional `x-role` (`client-staff` when absent; `owner` is accepted as `agency-owner`), optional `x-actor` for the audit log | `x-tenant-id` always |
| Another product's server | `Authorization: Bearer chk_...`, a key made under "API keys" below. It opens the routes under `/v1/x` and no other route, and those routes take nothing but such a key | the one in the key; `x-tenant-id`, `x-role` and `x-actor` are ignored |

The workspace is the tenant. A client user has one seat in one workspace (or a few); the header is optional for them and must match a seat if sent, else `403`. An agency person must send `x-tenant-id`; an unknown workspace is `404`. Cross-workspace routes (workspaces, members, invitations, users) need no header.

A cookie used on a write from a foreign `Origin` is refused. Set `AP_CORS_ORIGINS` for a console on another origin in development (`fetch(..., { credentials: "include" })`).

Every route is refused with `503` if it has no entry in `apps/control-api/src/permissions.ts`. A test fails when a route is added without one.

### Sign in

| Call | Body | Answer |
| --- | --- | --- |
| `GET /v1/auth/status` | | `{ needsSetup, setupTokenRequired, oauth: ["github","google"], mailConfigured, signedIn, guest }`. `guest` says whether the page may offer a guest visit. The login page reads this to decide what to show |
| `POST /v1/auth/setup` | `{ email, name?, password, setupToken? }` | `201` session. Works once, when there are no users. The first person becomes agency owner. `403` without the right `setupToken` when `AP_SETUP_TOKEN` is set |
| `POST /v1/auth/login` | `{ email, password }` | `{ token, expiresAt, user, memberships }` and the cookie. `401 bad_credentials` for a wrong password or unknown email (same answer), `429 throttled` after 8 failures per email, or 64 per address, in 15 minutes (the same for an unknown email) |
| `POST /v1/auth/logout` | | `{ ok }`; ends this session, clears the cookie |
| `GET /v1/auth/me` | | `{ user: { id, email, name }, memberships: [{ id, role, tenantId, workspace? }] }`. With the machine key: `{ service: true, role }` |
| `POST /v1/auth/password` | `{ current, next }` | `{ ok }`; ends every other session and cancels an unused reset link |
| `GET /v1/auth/sessions` | | `[{ id, createdAt, lastUsedAt, expiresAt, ip, userAgent, current }]` |
| `DELETE /v1/auth/sessions/:id` | | `{ ok }` |
| `POST /v1/auth/sessions/end-others` | | `{ ok, ended }`; signs you out everywhere but here |

A membership is a seat: `role` is `agency-owner`, `agency-builder`, `client-admin` or `client-staff`; `tenantId` is null for agency seats; `workspace` is `{ id, name, status, allowPrompts }` for client seats. The console decides what to show from the seats (client seats: the client view only).

**Two-step sign-in.** When the person has it on, or the installation requires it, `setup`, `login` and accepting an invitation answer `{ twoFactor: { challenge, mode: "verify" | "setup", expiresAt } }` with the same status, no session, and the cookie `jiffy_2fa`. A GitHub or Google sign-in sets the cookie and goes to `{AP_CONSOLE_URL}/#/two-step`. The challenge lasts 10 minutes and takes 5 tries. The routes below read it from the body, else from the cookie. A `code` is six digits from the authenticator app, or a recovery code; each works once. After 10 wrong codes in an hour the account answers `429 throttled`.

| Call | Body | Answer |
| --- | --- | --- |
| `POST /v1/auth/guest` | | a session of 2 hours for someone without an account, with `guest: true`: the sample workspace, for reading only. `403 guest_off` unless `AP_GUEST_LOGIN=1` and an owner exists, `429 throttled` after 30 an hour per address ([accounts.md](accounts.md#guests)) |
| `GET /v1/auth/two-factor/challenge` | | `{ mode }`, or `401 challenge_expired` |
| `POST /v1/auth/two-factor/verify` | `{ challenge?, code }` | the session as for `login`, plus `redirect` |
| `POST /v1/auth/two-factor/enroll/start` | `{ challenge? }` | `{ secret, otpauthUri }`; only for mode `setup` |
| `POST /v1/auth/two-factor/enroll/confirm` | `{ challenge?, code }` | the session, `redirect` and `recoveryCodes` |
| `GET /v1/auth/two-factor` | | `{ available, enabled, required, recoveryLeft }` |
| `POST /v1/auth/two-factor/start` | `{ password? }` | `{ secret, otpauthUri }`; the password is needed when the account has one |
| `POST /v1/auth/two-factor/confirm` | `{ code }` | `{ recoveryCodes }`; ends the other sessions |
| `POST /v1/auth/two-factor/disable` | `{ code }` | `{ ok }`; `409 two_factor_required` when the installation requires it of this person |
| `POST /v1/auth/two-factor/recovery-codes` | `{ code }` | `{ recoveryCodes }`; the old ones stop working |

Error codes: `bad_code` 401, `challenge_expired` 401, `throttled` 429, `two_factor_unavailable` 409 (no `AP_ACCOUNT_KEY`), `secret_unreadable` 409 (a different key from the one that sealed it), `already_enabled` 409, `not_enabled` 409, `two_factor_required` 409. The signed-in routes answer `400` to the machine key.

A session ends after 7 days without use and 30 days after sign-in at the latest.

#### Password reset

| Call | Body | Answer |
| --- | --- | --- |
| `POST /v1/auth/password-reset/request` | `{ email }` | always `202`, whether or not the email is known. With SMTP the link is emailed. Without it the link is held: the agency owner reads it at `GET /v1/outbox` or with `pnpm ops outbox` |
| `POST /v1/auth/password-reset/confirm` | `{ token, password }` | `{ ok }`. The link works once and for one hour; all sessions of that person end |

The emailed link is `{AP_CONSOLE_URL}/reset-password?token=...`. The console needs a page there that posts the token to `confirm`.

#### Invitations (the person invited)

| Call | Body | Answer |
| --- | --- | --- |
| `GET /v1/auth/invitations/:token` | | `{ id, email, role, tenantId, workspaceName, hasAccount }`, or `404` when it is unknown, used, revoked or expired |
| `POST /v1/auth/invitations/:token/accept` | `{ name?, password }` | `201` session. A new email gets an account with that password. An email that already has an account must give that account's password |

The invitation link is `{AP_CONSOLE_URL}/accept-invite?token=...`. For OAuth, send the token to the start route as `invitation`.

#### GitHub and Google

`GET /v1/auth/oauth/:provider/start?redirect=/path&invitation=TOKEN` answers `302` to the provider (authorization code flow with PKCE S256 and a single-use state). The provider sends the browser to `GET /v1/auth/oauth/:provider/callback`, which sets the cookie and answers `302` to `{AP_CONSOLE_URL}{redirect}`. On failure the redirect is `{AP_CONSOLE_URL}/login?oauth_error=<message>`. Register `{AP_PUBLIC_URL}/v1/auth/oauth/github/callback` (and `.../google/callback`) with the provider. A provider never creates an account by itself: the verified email must already have an account, or come with an invitation sent to it.

For connecting a workspace's Gmail account to its `email` MCP source, `GET /v1/oauth/google/email/start?format=json&redirect=/%23/connections` (`connections.write`, answers `{ url }` to send the browser to; a screen asks this way so that its `x-tenant-id` goes along) starts a Google OAuth flow with `https://www.googleapis.com/auth/gmail.readonly` and `access_type=offline`, and `GET /v1/oauth/google/email/callback` stores the tokens in Vault under `mcp:<tenantId>:email` and enables the workspace's `email` MCP source. It ends on the `redirect` path, or on `/?oauth_error=...#/connections`; in the desktop app it answers a small page instead, because Google returns in the person's own browser. Note: Gmail message subjects and body text returned by `mcp.email.*` are recorded in run events (`call.tool`), like all call outputs.

### Workspaces, members, invitations (people who run a workspace)

| Call | Body | Answer |
| --- | --- | --- |
| `GET /v1/workspaces` | | agency: all; client: their own. `[{ id, name, status, contactEmail, allowPrompts, createdAt }]` |
| `POST /v1/workspaces` | `{ id, name, contactEmail? }` | `201`. `id`: 2 to 39 characters, lowercase letters, digits, dashes |
| `PATCH /v1/workspaces/:id` | `{ name?, status?, contactEmail?, allowPrompts? }` | the workspace. `status` is `active` or `suspended`; a suspended workspace shuts its client users out. `allowPrompts` lets client admins see and edit prompts |
| `GET /v1/members?workspace=` | | owner: every seat, including agency seats. Client admin: seats of their workspace. `[{ membershipId, userId, email, name, status, role, tenantId, workspaceName, lastLoginAt }]` |
| `PUT /v1/members/:membershipId` | `{ role }` | `{ ok }`. Not your own seat. Not across agency and client. Never leaves the agency without an owner (`409`) |
| `DELETE /v1/members/:membershipId` | | `{ ok }`, same rules |
| `GET /v1/invitations` | | pending invitations in scope |
| `POST /v1/invitations` | `{ email, role, workspace? }` | `201 { id, link, emailed, expiresAt }`. Owner: any role, any workspace (agency roles need none). Client admin: `client-admin` or `client-staff` in their own workspace. The `link` is returned so it can be shared by hand when `emailed` is false |
| `DELETE /v1/invitations/:id` | | `{ ok }` |

### Agency owner only

| Call | Answer |
| --- | --- |
| `GET /v1/users` | every user: `{ id, email, name, status, createdAt, lastLoginAt, twoFactor }` |
| `POST /v1/users/:id/two-factor/reset` | `{ ok }`: forgets their authenticator and recovery codes and ends their sessions. A signed-in owner only (`400` for the machine key), not yourself |
| `POST /v1/users/:id/disable`, `.../enable` | `{ ok }`. Disabling ends their sessions. Not yourself, not the last owner |
| `POST /v1/users/:id/reset-link` | `{ link, expiresAt }`: a reset link made by hand, for when there is no mail |
| `GET /v1/outbox` | messages that were not emailed, with their links |
| `GET /v1/security/two-factor` | `{ required: "off" \| "agency" \| "everyone", available }`: who must use two-step sign-in, and whether this server has a key for it |
| `PUT /v1/security/two-factor` | `{ required }` to `{ required, available, sessionsEnded }`. A signed-in owner only (`400` for the machine key). Requiring it needs your own two-step sign-in (`409 enrol_first`) and a key (`409 two_factor_unavailable`) |
| `GET /v1/account-events?limit=` | sign-ins (and failures), sign-outs, ended sessions, password changes, invitations, role changes. `limit` is 1 to 500, 100 by default |

### The client view

For `client-admin` and `client-staff` (and the agency, to see what the client sees). Nothing here can carry code, prompts, model names, recorded calls, raw errors or wiring. Only live runs: the costs of draft, staging, test and replay runs are not shown here, though their model spend still counts against the daily limit.

States are `working`, `needs-you`, `done`, `problem`, `stopped`.

| Call | Answer |
| --- | --- |
| `GET /v1/client/overview` | `{ workflows: [{ name, live, last7Days: { runs, done, problems, waitingForYou, working, successRate, costUsd, lastRunAt }, openReviews }], openReviews }` |
| `GET /v1/client/runs?workflow=&state=&limit=&offset=` | `[{ id, workflow, state, customer, costUsd, startedAt, finishedAt }]` |
| `GET /v1/client/runs/:id` | `{ id, workflow, state, customer, costUsd, startedAt, finishedAt, note, steps: [{ name, state, startedAt, finishedAt }], result, reviews: [{ id, step, state, question, data, answer, answeredBy, askedAt, answeredAt }] }`. Step names are the box labels from the workflow. Review `state` is `open` or `answered`. The `data` of an open review carries the real values, as `GET /v1/reviews` does; an answered one and `result` show markers for hidden values. `result` only for a finished run |
| `GET /v1/client/costs?days=30` | `{ days, today: { costUsd, runs, dailyLimitUsd }, daily: [{ day, costUsd, runs }], byWorkflow: [{ workflow, runs, costUsd }], totalUsd }` |
| `GET /v1/reviews` | the open review queue (all roles) |
| `POST /v1/reviews/:id/answer` | `{ decision, changes?, comment? }` (all roles). The answer is recorded under the signed-in person's email |
| `POST /v1/workflows/:name/runs` | start a run (all roles) |

### Health

`GET /healthz` is liveness: the process answers. `GET /readyz` is readiness: `200 { ok, database: "up", migrations }` when the database answers and every migration is applied, else `503 { ok: false, ... }`. Neither needs sign-in. The worker serves the same two paths on `HEALTH_PORT` (8788); its `/readyz` also gives `currentJobSeconds`, how long the job in hand has been going (`null` between jobs). A long job does not make the worker unready and nothing stops it, so watch that number if a hung job would matter to you.

`GET /metrics` gives numbers for monitoring in the Prometheus text format (queue, workers, timers, runs, boxes, model calls, cost, pool, disk). It needs `authorization: Bearer <AP_METRICS_TOKEN>`; without that variable it answers 404 (docs/deploy.md).

### Who may call what

Roles: owner is `agency-owner`, builder is `agency-builder`. A route needs a permission; the roles holding it are listed. The table comes from `apps/control-api/src/permissions.ts` and `packages/services/src/accounts/roles.ts`; the tests check every route against every role.

Three rules sit on top: only an owner may put a bundle on the `live` or `canary` label (builders may use `draft` and `staging`), a replay with its own prompt text needs `prompts.write`, and a client admin holds the prompt permissions only while the workspace allows prompts.

| Route | Permission | Roles |
| --- | --- | --- |
| `GET /v1/auth/status` | none | anyone |
| `POST /v1/auth/setup` | none | anyone |
| `POST /v1/auth/login` | none | anyone |
| `POST /v1/auth/guest` | none | anyone, when the installation lets guests in |
| `POST /v1/auth/password-reset/request` | none | anyone |
| `POST /v1/auth/password-reset/confirm` | none | anyone |
| `GET /v1/auth/invitations/:token` | none | anyone |
| `POST /v1/auth/invitations/:token/accept` | none | anyone |
| `GET /v1/auth/oauth/:provider/start` | none | anyone |
| `GET /v1/auth/oauth/:provider/callback` | none | anyone |
| `GET /v1/oauth/google/email/start` | `connections.write` | owner, builder, client admin |
| `GET /v1/oauth/google/email/callback` | none | anyone (PKCE single-use state) |
| `GET /v1/auth/two-factor/challenge` | none | anyone (needs the challenge) |
| `POST /v1/auth/two-factor/verify` | none | anyone (needs the challenge and a code) |
| `POST /v1/auth/two-factor/enroll/start` | none | anyone (needs a set-up challenge) |
| `POST /v1/auth/two-factor/enroll/confirm` | none | anyone (needs a set-up challenge and a code) |
| `GET /v1/auth/two-factor` | signed in | any signed-in person |
| `POST /v1/auth/two-factor/start` | signed in | any signed-in person |
| `POST /v1/auth/two-factor/confirm` | signed in | any signed-in person |
| `POST /v1/auth/two-factor/disable` | signed in | any signed-in person |
| `POST /v1/auth/two-factor/recovery-codes` | signed in | any signed-in person |
| `POST /v1/auth/logout` | signed in | any signed-in person |
| `GET /v1/auth/me` | signed in | any signed-in person |
| `POST /v1/auth/password` | signed in | any signed-in person |
| `GET /v1/auth/sessions` | signed in | any signed-in person |
| `DELETE /v1/auth/sessions/:id` | signed in | any signed-in person |
| `POST /v1/auth/sessions/end-others` | signed in | any signed-in person |
| `GET /v1/workspaces` | `workspace.read` | owner, builder, client admin, client staff |
| `POST /v1/workspaces` | `workspace.admin` | owner |
| `PATCH /v1/workspaces/:id` | `workspace.admin` | owner |
| `GET /v1/members` | `members.manage` | owner, client admin |
| `PUT /v1/members/:id` | `members.manage` | owner, client admin |
| `DELETE /v1/members/:id` | `members.manage` | owner, client admin |
| `GET /v1/invitations` | `members.manage` | owner, client admin |
| `POST /v1/invitations` | `members.manage` | owner, client admin |
| `DELETE /v1/invitations/:id` | `members.manage` | owner, client admin |
| `GET /v1/users` | `users.admin` | owner |
| `POST /v1/users/:id/disable` | `users.admin` | owner |
| `POST /v1/users/:id/enable` | `users.admin` | owner |
| `POST /v1/users/:id/reset-link` | `users.admin` | owner |
| `POST /v1/users/:id/two-factor/reset` | `users.admin` | owner |
| `GET /v1/outbox` | `users.admin` | owner |
| `GET /v1/account-events` | `users.admin` | owner |
| `GET /v1/security/two-factor` | `users.admin` | owner |
| `PUT /v1/security/two-factor` | `users.admin` | owner |
| `GET /v1/client/overview` | `status.read` | owner, builder, client admin, client staff |
| `GET /v1/client/runs` | `status.read` | owner, builder, client admin, client staff |
| `GET /v1/client/runs/:id` | `status.read` | owner, builder, client admin, client staff |
| `GET /v1/client/costs` | `status.read` | owner, builder, client admin, client staff |
| `GET /v1/reviews` | `review.read` | owner, builder, client admin, client staff |
| `GET /v1/reviews/history` | `review.read` | owner, builder, client admin, client staff |
| `POST /v1/reviews/:id/answer` | `review.answer` | owner, builder, client admin, client staff |
| `POST /v1/workflows/:name/runs` | `run.start` | owner, builder, client admin, client staff |
| `POST /v1/memories` | `memory.propose` | owner, builder, client admin, client staff |
| `POST /v1/runs/:id/cancel` | `run.cancel` | owner, builder, client admin |
| `POST /v1/runs/:id/replay` | `run.replay` | owner, builder, client admin |
| `GET /v1/workflows/:name/tests` | `tests.read` | owner, builder, client admin |
| `GET /v1/workflows/:name/test-matrix` | `tests.read` | owner, builder, client admin |
| `GET /v1/workflows/:name/test-compare` | `tests.read` | owner, builder, client admin |
| `GET /v1/bundles/:id/test-results` | `tests.read` | owner, builder, client admin |
| `POST /v1/runs/:id/mark-correct` | `tests.mark` | owner, builder, client admin |
| `POST /v1/workflows/:name/tests` | `tests.mark` | owner, builder, client admin |
| `POST /v1/workflows/:name/tests/import` | `tests.mark` | owner, builder, client admin |
| `GET /v1/workflows/:name/tests/export` | `tests.read` | owner, builder, client admin |
| `PATCH /v1/tests/:id` | `tests.mark` | owner, builder, client admin |
| `DELETE /v1/tests/:id` | `tests.mark` | owner, builder, client admin |
| `GET /v1/workflows/:name/test-rules` | `tests.read` | owner, builder, client admin |
| `PUT /v1/workflows/:name/test-rules` | `tests.mark` | owner, builder, client admin |
| `POST /v1/workflows/:name/bundles/:bundleId/score` | `tests.score` | owner, builder, client admin |
| `GET /v1/memories` | `memory.read` | owner, builder, client admin |
| `POST /v1/memories/:id/approve` | `memory.decide` | owner, builder, client admin |
| `POST /v1/memories/:id/reject` | `memory.decide` | owner, builder, client admin |
| `POST /v1/memories/:id/retire` | `memory.decide` | owner, builder, client admin |
| `POST /v1/memories/:id/widen` | `memory.decide` | owner, builder, client admin |
| `GET /v1/memory-suggestions` | `memory.read` | owner, builder, client admin |
| `POST /v1/memory-suggestions` | `memory.decide` | owner, builder, client admin |
| `GET /v1/audit` | `audit.read` | owner, builder, client admin |
| `GET /v1/prompts` | `prompts.read` | owner, builder, client admin (client admin only if the workspace allows prompts) |
| `GET /v1/prompts/:key` | `prompts.read` | owner, builder, client admin (client admin only if the workspace allows prompts) |
| `GET /v1/prompts/:key/metrics`, `GET /v1/prompt-metrics` | `prompts.read` | owner, builder, client admin (client admin only if the workspace allows prompts) |
| `POST /v1/prompts/:key/versions` | `prompts.write` | owner, builder, client admin (client admin only if the workspace allows prompts) |
| `PUT /v1/prompts/:key/labels/:label` | `prompts.write` | owner, builder, client admin (client admin only if the workspace allows prompts) |
| `PUT /v1/prompts/:key/layers/:customer` | `prompts.write` | owner, builder, client admin (client admin only if the workspace allows prompts) |
| `GET /v1/customer-texts` | `prompts.read` | owner, builder, client admin (client admin only if the workspace allows prompts) |
| `GET /v1/prompts/:key/customers` | `prompts.read` | owner, builder, client admin (client admin only if the workspace allows prompts) |
| `GET /v1/prompts/:key/customer-metrics` | `prompts.read` | owner, builder, client admin (client admin only if the workspace allows prompts) |
| `POST /v1/prompts/:key/preview` | `prompts.read` | owner, builder, client admin (client admin only if the workspace allows prompts) |
| `POST /v1/prompts/:key/customers/:customer/versions` | `prompts.write` | owner, builder, client admin (client admin only if the workspace allows prompts) |
| `PUT /v1/prompts/:key/customers/:customer/labels/:label` | `prompts.write` | owner, builder, client admin (client admin only if the workspace allows prompts) |
| `GET /v1/prompt-use` | `platform.read` | owner, builder |
| `GET /v1/customers` | `platform.read` | owner, builder |
| `GET /v1/customers/:id` | `platform.read` | owner, builder |
| `POST /v1/customers/:id/match-test` | `platform.read` | owner, builder |
| `POST /v1/customers` | `build.write` | owner, builder |
| `PATCH /v1/customers/:id` | `build.write` | owner, builder |
| `POST /v1/customers/:id/archive` | `build.write` | owner, builder |
| `POST /v1/customers/:id/restore` | `build.write` | owner, builder |
| `GET /v1/components` | `platform.read` | owner, builder |
| `GET /v1/workflows` | `platform.read` | owner, builder |
| `GET /v1/workflows/:name` | `platform.read` | owner, builder |
| `GET /v1/workflows/:name/needs-code` | `platform.read` | owner, builder |
| `GET /v1/workflows/:name/boxes/:nodeId/runs` | `platform.read` | owner, builder |
| `GET /v1/workflows/:name/compare` | `platform.read` | owner, builder |
| `GET /v1/workflows/:name/deployments/:id/files` | `platform.read` | owner, builder |
| `GET /v1/components/:folder/:name/usage` | `platform.read` | owner, builder |
| `GET /v1/sources` | `platform.read` | owner, builder |
| `GET /v1/blueprints`, `GET /v1/blueprints/:name` | `platform.read` | owner, builder |
| `GET /v1/connector-library` | `platform.read` | owner, builder |
| `POST /v1/connections/:name/test` | `connections.write` | owner, builder |
| `PUT /v1/sources/:name` | `connections.write` | owner, builder |
| `PATCH /v1/sources/:name` | `connections.write` | owner, builder |
| `POST /v1/sources/:name/token` | `connections.write` | owner, builder |
| `DELETE /v1/sources/:name/token` | `connections.write` | owner, builder |
| `GET /v1/reviews/:id` | `review.read` | owner, builder, client admin, client staff |
| `GET /v1/feedback` | `memory.read` | owner, builder, client admin |
| `GET /v1/workflows/:name/deployments` | `platform.read` | owner, builder |
| `GET /v1/runs` | `platform.read` | owner, builder |
| `GET /v1/run-list` | `platform.read` | owner, builder |
| `GET /v1/runs/:id` | `platform.read` | owner, builder |
| `GET /v1/runs/:id/events` | `platform.read` | owner, builder |
| `GET /v1/runs/:id/stream` | `platform.read` | owner, builder |
| `GET /v1/runs/:id/trace` | `platform.read` | owner, builder |
| `GET /v1/runs/:id/steps/:node` | `platform.read` | owner, builder |
| `GET /v1/runs/:id/document` | `platform.read` | owner, builder |
| `GET /v1/runs/:id/data` | `platform.read` | owner, builder |
| `GET /v1/data` | `platform.read` | owner, builder |
| `GET /v1/data/rows` | `platform.read` | owner, builder |
| `GET /v1/connections` | `platform.read` | owner, builder |
| `GET /v1/mcp-sources` | `platform.read` | owner, builder |
| `PUT /v1/mcp-sources/:name` | `connections.write` | owner, builder |
| `DELETE /v1/mcp-sources/:name` | `connections.write` | owner, builder |
| `GET /v1/models` | `platform.read` | owner, builder |
| `GET /v1/monitoring/alerts` | `platform.read` | owner, builder |
| `GET /v1/monitoring/:workflow` | `platform.read` | owner, builder |
| `GET /v1/monitoring/:workflow/compare` | `platform.read` | owner, builder |
| `GET /v1/budgets` | `platform.read` | owner, builder |
| `GET /v1/queue` | `platform.read` | owner, builder |
| `POST /v1/runs/:id/practice` | `build.write` | owner, builder |
| `POST /v1/workflows/validate` | `build.write` | owner, builder |
| `POST /v1/workflows/:name/bundles` | `build.write` | owner, builder |
| `POST /v1/workflows/:name/labels` | `build.write` | owner, builder |
| `PUT /v1/connections/:name` | `connections.write` | owner, builder |
| `PUT /v1/connections/:name/setup` | `connections.write` | owner, builder |
| `PUT /v1/connections/:name/secret` | `connections.write` | owner, builder |
| `DELETE /v1/connections/:name/secret` | `connections.write` | owner, builder |
| `DELETE /v1/connections/:name` | `connections.write` | owner, builder |
| `DELETE /v1/sources/:name` | `connections.write` | owner, builder |
| `GET /v1/vault` | `connections.write` | owner, builder |
| `GET /v1/features` | `platform.read` | owner, builder |
| `POST /v1/ingress/:source` | `ingress.webhook` | owner, builder |
| `POST /v1/ingress/poll` | `connections.write` | owner, builder |
| `POST /v1/ingress/slack/:tenantId/:source` | none (Slack HMAC signature) | Slack Events API |
| `POST /v1/workflows/:name/rollback` | `live.promote` | owner |
| `PUT /v1/models/:name` | `models.write` | owner |
| `PUT /v1/budgets/:scope` | `budgets.write` | owner |
| `GET /v1/retention`, `PUT /v1/retention`, `POST /v1/retention/purge` | `retention.purge` | owner |
| `GET /v1/recording-policy`, `PUT /v1/recording-policy` | `recording.write` | owner |
| `GET /v1/judges`, `GET /v1/judges/warnings`, `GET /v1/judges/:id`, `GET /v1/judges/:id/calibrations`, `GET /v1/judges/:id/verdicts`, `GET /v1/judges/:id/people` | `quality.read` | owner, builder, client admin |
| `POST /v1/judges`, `POST /v1/judges/:id/versions`, `POST /v1/judges/:id/versions/:version/use`, `POST /v1/judges/:id/grade`, `POST /v1/judges/:id/calibrate`, `POST /v1/judges/:id/compare-versions`, `POST /v1/judges/:id/compare-runs` | `quality.write` | owner, builder, client admin |
| `PUT /v1/runs/:id/human-label` | `review.answer` | all roles |
| `GET /v1/runs/:id/human-label` | `review.read` | owner, builder, client admin, client staff |
| `POST /v1/workflows/:name/prompt-proposals`, `POST /v1/prompt-proposals/:id/approve`, `POST /v1/prompt-proposals/:id/reject` | `prompts.write` | owner, builder, client admin (when the workspace allows prompts) |
| `GET /v1/prompt-proposals`, `GET /v1/prompt-proposals/:id` | `prompts.read` | owner, builder, client admin (when the workspace allows prompts) |
| `GET /v1/workflows/:name/failure-clusters` | `quality.read` | owner, builder, client admin |
| `GET /v1/alert-rules`, `GET /v1/alerts` | `quality.read` | owner, builder, client admin |
| `POST /v1/alert-rules`, `PUT /v1/alert-rules/:id`, `DELETE /v1/alert-rules/:id` | `alerts.write` | owner |
| `POST /v1/alerts/evaluate`, `POST /v1/alerts/:id/ack` | `quality.write` | owner, builder, client admin |
| `GET /v1/review-notices`, `PUT /v1/review-notices`, `POST /v1/review-notices/test` | `alerts.write` | owner |
| `GET /v1/schedules`, `POST /v1/schedules/preview`, `GET /v1/schedules/:id` | `quality.read` | owner, builder, client admin |
| `POST /v1/schedules`, `PATCH /v1/schedules/:id`, `POST /v1/schedules/:id/pause`, `POST /v1/schedules/:id/resume`, `DELETE /v1/schedules/:id` | `quality.write` | owner, builder, client admin |
| `POST /v1/schedules/tick` | `schedules.tick` | owner |
| `GET /v1/cost/dashboard`, `GET /v1/cost/budgets`, `POST /v1/workflows/:name/cost-estimate` | `quality.read` | owner, builder, client admin |
| `PUT /v1/cost/budgets`, `DELETE /v1/cost/budgets/:id` | `budgets.write` | owner |
| `GET /v1/knowledge/:base/documents/:id/versions`, `GET /v1/knowledge/:base/documents/:id/versions/:n`, `GET /v1/knowledge/:base/bench` | `platform.read` | owner, builder |
| `POST /v1/knowledge/:base/documents/:id/versions/:n/restore`, `POST /v1/knowledge/:base/reindex`, `POST /v1/knowledge/:base/bench` | `build.write` | owner, builder |
| `GET /v1/assistants`, `GET /v1/assistants/tools`, `GET /v1/assistants/:name`, `GET /v1/assistants/:name/conversations`, `GET /v1/conversations/:id` | `platform.read` | owner, builder |
| `POST /v1/assistants`, `PATCH /v1/assistants/:name`, `DELETE /v1/assistants/:name`, `POST /v1/assistants/:name/ask` | `build.write` | owner, builder |
| `GET /v1/api-keys`, `DELETE /v1/api-keys/:id` | `members.manage` | owner, client admin |
| `POST /v1/api-keys` | `members.manage`, and for each scope of the new key what the console asks for the same thing (`platform.read` to read, `build.write` to change or to chat) | owner |

The routes for other products are not for a role. Each takes a key of the workspace that has the scope named here, and no
session and no `AP_API_KEY` opens them (`401`). What a key reaches beyond its scope is in "Routes for other products" below.

| Route | Scope of the key | Who |
| --- | --- | --- |
| `GET /v1/x/collections`, `GET /v1/x/collections/:name/documents`, `GET /v1/x/collections/:name/documents/:id`, `POST /v1/x/collections/:name/search` | `documents.read` | a key |
| `POST /v1/x/collections/:name/documents`, `PUT /v1/x/collections/:name/documents/:id`, `DELETE /v1/x/collections/:name/documents/:id`, `POST /v1/x/collections/:name/reindex` | `documents.write` | a key |
| `GET /v1/x/collections/:name` | `settings.read` | a key |
| `POST /v1/x/collections`, `PATCH /v1/x/collections/:name` | `settings.write` | a key |
| `PATCH /v1/x/assistants/:name` | `settings.write` | a key with the `admin` view that speaks for no one customer |
| `GET /v1/x/assistants`, `GET /v1/x/assistants/:name`, `POST /v1/x/assistants/:name/ask`, `GET /v1/x/conversations/:id`, `GET /v1/x/conversations/:id/turns/:turn` | `chat` | a key |

## Quality, schedules and cost

What these routes do is explained in [quality.md](quality.md). Who may call them is in "Who may call what" above.

### AI judges

| Route | Role | Body or query | Result |
| --- | --- | --- | --- |
| `GET /v1/judges?workflow=` | any | | judges with their latest calibration |
| `GET /v1/judges/warnings` | any | | judges whose latest calibration is below their minimum agreement |
| `POST /v1/judges` | admin | `workflow, nodeId, name, model, minAgreement?, minSamples?` and a version, see below | `201 {id}`; the first version is in use at once |
| `GET /v1/judges/:id` | any | | judge, all versions, latest calibration of the version in use (`olderCriteria: true` when there is only one of an earlier version) |
| `POST /v1/judges/:id/versions` | admin | a version, `model?`, `draft?` | `201 {version, draft}`. A draft changes nothing until it is used. Only a new `prompt` for a judge that is only a prompt is in use at once |
| `POST /v1/judges/:id/versions/:version/use` | admin | `reason?` | `{version, previous, warnings[]}`; 409 unless a `reason` is given: with the run ids when a marked bad run is left with no question of a person that caught it, and when such a question goes that no version was tried with on a marked bad run |
| `POST /v1/judges/:id/grade` | admin | `runId, version?, force?` | `{verdict, reason, cached, version, confidence, votes[], decidedBy[], warnings[], answers[]}`. `verdict` is `pass`, `fail` or `unsure`; `confidence` is the share of the votes, `null` with one vote; `answers` is `null` for a plain judge. Costs the version's votes in model calls. 409 for a run that the version shows as an example; for a replay of one, or a run with the same text, the example is left out and `warnings` says so |
| `POST /v1/judges/:id/calibrate` | admin | `version?, limit?` | `{samples, agreement, kappa, confusion, warning, disagreements, unsure, coverage, unread, details}`. `samples` and the agreement are the decided runs. `kappa` is `null` when every mark and every verdict is of one kind. `details`: `unsureRuns, unreadRuns, examplesLeftOut, askWhy, questions, people, trust` |
| `POST /v1/judges/:id/compare-versions` | admin | `a?, b?, limit?` (the version in use and the newest) | `{runs, examplesLeftOut, a, b, flips[], unreadRuns[]}` on the same marked runs; only verdicts that are missing cost a call |
| `POST /v1/judges/:id/compare-runs` | admin | `runA, runB, version?` | `{result: "a", "b" or "tie", answers, lengthA, lengthB, warnings[], cached}`; two model calls; needs a version with `checks`, and runs that answer the same thing: 400 when what the two texts are about differs. With `about: null` nothing says what a text is about, so it only warns when the two runs did not get the same input |
| `GET /v1/judges/:id/verdicts?runId=&version=&limit=` | any | | stored verdicts with their answers, newest first; no model call |
| `GET /v1/judges/:id/people` | any | | `{alpha, people, sharedRuns, sameMark, cannotTell, note}`: how far people agree with each other |
| `GET /v1/judges/:id/calibrations` | any | | history, newest first |
| `PUT /v1/runs/:id/human-label` | any | `label: pass, fail or cannot tell, nodeId?, note?, reasons?` (`wrong fact, missing point, tone, unsafe, only my taste`) | `{ok}`; one mark for each person, and more than half decides |
| `GET /v1/runs/:id/human-label?nodeId=` | any | | `{label, note, savedAt, mine, people, others}`; the first three are `null` when nobody has rated the run; `others` is `null` until you have a mark; 404 for an unknown run |

A **version** has exactly one of these, and the settings that go with it:

| Given | The judge | Settings |
| --- | --- | --- |
| `prompt` | answers pass or fail; the prompt must contain `{{output}}` | `votes?, otherModels?, minConfidence?, examples?` |
| `checks: [{id, question, must?, needsQuote?, origin?}]` | answers each question; code works out the result. With `needsQuote: true` a yes to that question counts only with words of the text | the same, and `text?` (default `output`), `about?` (default `input`, `null` for none), `as?` (whose eyes) |
| `passages` | checks each claim of `text` against the passages at that place | `text?` |

A place is `input`, `output` or `nodes.<step>`, with a path: `output.body`. `text` is in `output`. `votes` is 1 to 5, `examples` an even number up to 10, `minConfidence` a share of the votes.

A person is told apart by who is signed in. With an API key, send `x-actor`; without it all callers of one role are one person.

### Prompt proposals

| Route | Role | Body or query | Result |
| --- | --- | --- | --- |
| `POST /v1/workflows/:name/prompt-proposals` | admin | `key, model, bundleId?, maxFailures?, pick?` | `201` the proposal: `candidateText, baselineScore, candidateScore, scoreDiff, details[], comparison[]` (replays the test set twice). `comparison` has wins, ties, losses, the change in length and `orderDecided` for each field scored by a judge with `checks`, at two more calls per case. `orderDecided` counts the ties in which the judge chose the same place both times, and `warnings` says so |
| `GET /v1/prompt-proposals?workflow=&status=` | any | | list |
| `GET /v1/prompt-proposals/:id` | any | | one proposal |
| `POST /v1/prompt-proposals/:id/approve` | admin | `note?` | `{version, versionId, label: "proposed"}`; no label other than `proposed` moves; 409 if already decided |
| `POST /v1/prompt-proposals/:id/reject` | admin | | `{ok}`; 409 if already decided |

### Failure clusters

`GET /v1/workflows/:name/failure-clusters?days=14&examples=3&limit=50` (any) returns `{window, runs, problemRuns, clusters[]}`. A cluster has `kind` (`failed` or `corrected`), `cause`, `nodeId`, `count`, `share`, `firstSeen`, `lastSeen`, `features`, `exampleRuns`. `days` is taken between 1 and 90, and the newest 2,000 failed runs and the newest 2,000 answered reviews are looked at.

### Alerts

| Route | Role | Body or query | Result |
| --- | --- | --- | --- |
| `GET /v1/alert-rules` | any | | rules (Slack URLs masked) |
| `POST /v1/alert-rules` | owner | `type, workflow?, params?, channels?, autoRollback?, cooldownMinutes?, enabled?` | `201 {id}`. Types: `success_drop, time_doubling, review_waiting, connection_failures, budget`. Channels: `{kind:"console"}`, `{kind:"email", to:[...]}`, `{kind:"slack", url?:"https://..."}` (without `url` it posts to the webhook saved for review notices; a `url` is kept in the vault and only its host is ever shown again, and a server that cannot store secrets refuses it). `autoRollback` (default false) needs a named workflow and a `success_drop` or `time_doubling` rule |
| `PUT /v1/alert-rules/:id` | owner | any of `workflow, params, channels, autoRollback, cooldownMinutes, enabled` | `{ok}` |
| `DELETE /v1/alert-rules/:id` | owner | | `{ok}` |
| `POST /v1/alerts/evaluate` | admin | | the alerts fired by this call, with delivery results and `rolledBackTo` |
| `GET /v1/alerts?open=true&limit=` | any | | fired alerts, newest first |
| `POST /v1/alerts/:id/ack` | any | | `{ok}` |

`GET /v1/monitoring/alerts` (older, computed on request, nothing stored) still exists.

### Review notices

Who is told, per workspace, when a run waits for a person. Test runs are not announced: a run on the draft, or one started with Run a test in the console. Setting it up is described in [deploy.md](deploy.md).

| Route | Role | Body | Result |
| --- | --- | --- | --- |
| `GET /v1/review-notices` | owner | | `{enabled, emails, slack: {configured, from, envName?}, canStoreSecret, mailConfigured, linkBase, linkLocalOnly, failures, people}`. The webhook address is never returned |
| `PUT /v1/review-notices` | owner | `enabled?, emails?, webhookUrl?, webhookEnv?` | the same view. `webhookUrl` (a `https://hooks.slack.com/` address) is stored as a secret; where the secret store is read only, give `webhookEnv`, the name of an `AP_NOTIFY_...` environment variable that holds it. `null` removes the webhook |
| `POST /v1/review-notices/test` | owner | | `{results: [{channel, to, ok, error?}]}`, a test message to everyone listed |

`PUT` also takes `answerLinks?` and `linkHours?` (1 to 168); the view has both and, where links cannot work, `answerLinksUnavailable` with the reason.

`PUT` also takes `slackButtons` (`{botEnv, signingEnv, channel, users: [{id, email}]}`, or `null` to turn them off); the two names are `AP_NOTIFY_...` variables on the server.

`POST /hooks/slack/:tenantId` is Slack's interactivity address for one workspace: 401 without a valid signature of that workspace's signing secret or while the buttons are off; only listed, active members can answer, once.

`GET /hr/:token` and `POST /hr/:token` are the public pages behind the link in a reviewer's email: the signature, expiry, workspace, switch, address list and membership are checked each time; `GET` changes nothing; `POST` (form fields `decision` = `approve`, `change` or `reject`, `comment`, `changes`) answers the review once. Pressing Enter in a field sends nothing. A form that cannot be taken (corrections typed with `approve`, or none with `change`) answers 400 with the page again and what was typed; with `reject` the typed corrections are kept in the comment. A correction has to name a field of the data, by its name or the label shown; yes and no are read as true and false for a field that is one of them. For client people a link never opens a review of a test or draft run.

### Schedules

| Route | Role | Body or query | Result |
| --- | --- | --- | --- |
| `GET /v1/schedules?workflow=` | any | | schedules |
| `POST /v1/schedules` | admin | `workflow, name, cron or intervalSeconds, timezone?, input?, customer?, missedPolicy?: skip, run_one or catch_up, maxCatchUp?` | `201 {id, nextRunAt}` |
| `GET /v1/schedules/:id` | any | | schedule and its last 50 fires (`fired`, `skipped`, with run id or note) |
| `PATCH /v1/schedules/:id` | admin | any create field except `workflow` | `{ok}`; changing timing recomputes the next time |
| `POST /v1/schedules/:id/pause` | admin | | `{nextRunAt}` |
| `POST /v1/schedules/:id/resume` | admin | | `{nextRunAt}` from now, no backlog |
| `DELETE /v1/schedules/:id` | admin | | `{ok}` |
| `POST /v1/schedules/preview` | any | `cron or intervalSeconds, timezone?, count?` | `{next: [iso times]}` |
| `POST /v1/schedules/tick` | owner | | `{fired, skipped, deduped}` for this tenant (the server also ticks by itself) |

### Cost

| Route | Role | Body or query | Result |
| --- | --- | --- | --- |
| `GET /v1/cost/dashboard?from=&to=&workflow=&customer=&replays=true` | any | | `{total, perDay, perBox, perModel, perClient, perWorkflow, topRuns}` |
| `GET /v1/cost/budgets` | any | | budgets with `spentUsd, usedPercent, state` (`ok`, `warning`, `exceeded`) |
| `PUT /v1/cost/budgets` | owner | `scope: tenant, workflow or client; scopeRef?; period: day or month; maxCostUsd; warnPercent?` | `{id}`; the same scope and period is updated, not duplicated |
| `DELETE /v1/cost/budgets/:id` | owner | | `{ok}` |
| `POST /v1/workflows/:name/cost-estimate` | any | `runsPerDay?, model?, prices?, caseIds?` | `{perRunUsd, p90PerRunUsd, perBox, perDayUsd, perMonthUsd, note}`; 400 when there are no test cases |

## Knowledge: versions, access, bench

These add to the calls under [Knowledge](#knowledge) above. What the parts mean: [knowledge.md](knowledge.md). For people a knowledge base is "a collection of documents".

| Call | Role | What it does |
| --- | --- | --- |
| `GET /v1/knowledge/:base/documents/:id/versions` | agency | the contents this document has had, the newest first: `[{ version, current, title, filename, characters, sha256, addedBy, addedAt }]`. The one in use has `current: true`. The last 20 earlier ones are kept |
| `GET /v1/knowledge/:base/documents/:id/versions/:n` | agency | one of them with its `text`. 404 when that version is not kept |
| `POST /v1/knowledge/:base/documents/:id/versions/:n/restore` | agency | makes version `n` the content that is searched again. It becomes a new version, and the content it takes the place of is kept. Gives the document. 400 when `n` is the one in use |
| `POST /v1/knowledge/:base/reindex` | agency | `{ document? }`: cuts one document, or every document, again and makes the lines of context and the vectors that are missing. Gives `{ documents, passages, changed, context, vectors, warnings }`; `context` and `vectors` are `null` when the collection has no model for them, else they say what was `done`, what is `left` and the `tokens`. A passage that did not change keeps its line and its vector. This can cost money. Call again while a `left` is above 0 |
| `POST /v1/knowledge/:base/bench` | agency | `{ a, b, save? }`: asks the saved questions under two settings. A side is `{ chunk?, search? }`, and what it does not set is as the collection has it. Gives `{ id, at, by, a, b, questions, better }`. For each side: the complete `chunk` and `search` it ran with, `passages`, `recall`, `mrr`, `ndcg`, `nothing` (the share of questions that got no passage), `silent`, `ms: { average, slowest }` as measured, `modelCalls`, `modelFailed`, `modelTokens`, `costUsd`, `embeddedTokens`, `warnings`. For each question: `a.rank` and `b.rank` (the place of the first right passage among the ones handed over, 0 when none was, `null` when no document answers it) and `better` (`a`, `b` or `same`). Nothing of the collection is changed. A side with `search.rerank` asks that model once for each question, and a side that searches by meaning asks the embedding model; both can cost money. 400 when a side asks for meaning and the collection has no embedding model, and when there are no questions. With `save: true` the run is kept and has an `id`; the last 50 are kept |
| `GET /v1/knowledge/:base/bench` | agency | the runs that were kept, the newest first |

New fields on the calls above:

- `POST /v1/knowledge` and `PATCH /v1/knowledge/:base` also take `customer` (the key of one customer of the client, or `null` for the client itself), `access: { workflows?, readers? }`, `details` (up to 30 short facts, each a name and a text) and `api` (whether other products may read it through the routes for other products). Each can be sent alone. `GET /v1/knowledge` and `GET /v1/knowledge/:base` give them back.
- `access.workflows` is `null` for every workflow, or the list of workflows whose runs may search the collection. A collection with a `customer` is searched only by runs for that customer. A run that may not search it fails with a message that says why, and gets no content. This is checked where a run reads, not in these routes.
- `access.readers` is `everyone` or `builders`. With `builders`, the calls that read the collection (`GET /v1/knowledge/:base`, a document, a preview, the questions, the versions, the kept bench runs) answer 403 to a role that may not build. With the roles of today every role that may read these routes may also build, so this refuses nobody yet.
- `settings.search` also takes `least` (a number from 0 to 1: the lowest match that still counts; `null` takes it away and `strictness` decides again), `rerankMode` (`sort`, or `pick` to keep only the passages the model names), and the methods `exact` and `terms` beside `keyword`, `fuzzy` and `meaning`. The same goes for `settings` in `POST /v1/knowledge/:base/search`.
- `POST /v1/knowledge/:base/documents` and `PATCH /v1/knowledge/:base/documents/:id` also take `details`. A document comes back with `version`, `details`, `sha256` (of its text as read) and `status`: `ready`, `off`, `empty`, `needs-context` or `needs-vectors`. Sending the same `id` with other content makes a new version; with the same content it makes none.

## Assistants

Chat assistants and their conversations, for the console. What an assistant is, its settings and how a turn
becomes a run: [assistants.md](assistants.md). Reading needs `platform.read`, everything else `build.write`
(the agency owner and the agency builder hold both). These routes take a session or `AP_API_KEY`; the routes
another product calls with a key of its own are under `/v1/x`.

A turn is never sent as it is stored. `admin` below is the turn as the client's own people see it, `customer`
is the same turn as a customer would see it; both are built on the server from a list of allowed fields, and
what is in them follows the `show` settings of the assistant as they are now.

| Endpoint | Role | Body | Returns |
|---|---|---|---|
| `GET /v1/assistants` | agency | | `{ assistants }`: each `{ name, title, settings, workflow, revision, createdAt, updatedAt }` |
| `POST /v1/assistants` | agency | `{ title, name?, settings?, workflow? }`. `name` is made from the title when left out: lowercase letters, digits and dashes, at most 40. `settings` may name only what differs from the defaults. `workflow` names another live workflow that starts with `triggers/chat`; left out, the assistant gets its own, `assistant-<name>`, deployed as live | 201 with the assistant; 409 when the name is taken; 400 when a setting is wrong or the named workflow is not live or does not start with the chat trigger |
| `GET /v1/assistants/tools` | agency | | `{ tools, unlisted }`: the names `settings.tools` can hold, each `{ name, description, reads }`. `reads` is true when the tool itself says that it only reads (of the platform's tools on this list, `search-memory`); false says nothing either way, and it is false for every tool of a connection. The tools of the platform are listed, and those a connection of the workspace names in its list, as `mcp.<connection>.<tool>`. A connection with no list is named in `unlisted`, because its tools are not looked up here. `search-knowledge`, `list-knowledge` and `table-find` are left out: `knowledge` and `tables` are settings of their own. No assistant can be called `tools` |
| `GET /v1/assistants/:name` | agency | | the assistant; 404 when there is none |
| `PATCH /v1/assistants/:name` | agency | `{ title?, settings?, workflow? }`. Settings are laid over the saved ones, so a change names only what it changes (`show` and `handover` field by field). `workflow: null` goes back to the assistant's own | the assistant, with `revision` one higher. Another `handover.to` deploys the assistant's own workflow again |
| `DELETE /v1/assistants/:name` | agency | | `{ conversations }`: how many conversations went with it. Their runs stay in the run record, and the workflow stays deployed |
| `POST /v1/assistants/:name/ask` | agency | `{ message, conversation?, customer? }`. Without `conversation` a new one starts. `customer` is a customer key; on a conversation that exists it has to be the key the conversation started with | `{ conversation, admin, customer }`: the conversation (`{ id, assistant, customer?, status, turns, startedBy, createdAt, updatedAt }`, `status` is `open`, `waiting-person` or `closed`) and the two views of the assistant's turn. 200 when the turn is `done` or `failed`. 202 when the run took longer than a call waits: the turn is `pending`, and reading the conversation later finishes it. 409 while the turn before is still `pending`. 404 for a conversation of another assistant or another customer |
| `GET /v1/assistants/:name/conversations` | agency | query `limit` (1 to 200, default 50), `offset`, `customer` | `{ conversations }`, the newest first. `status` is as it was last written: reading one conversation brings it up to date |
| `GET /v1/conversations/:id` | agency | query `as=customer` for the customer view | `{ conversation, turns }`. It first writes down what has happened since: a run that has ended, a person who has answered. With `as=customer` the turns are customer views and the conversation is `{ id, assistant, status, turns, updatedAt }` |

The customer view of a turn: `{ id, n, role, text, at, status, handedOver, sources? }`. `role` is `customer`,
`assistant` or `person`, `status` is `pending`, `done` or `failed`. `sources` is there on a finished turn of the
assistant when `show.customer` is `titles` (`{ n, title, link? }`) or `quotes` (adds `heading?`, `page`,
`quote`), and holds only the sources the answer cites. With `none` the marks such as `[1]` are taken out of
`text`.

The admin view adds `runId`, `found`, `question`, `steps`, `cost` (`{ usd, tokensIn, tokensOut }`), `handover`
(`{ rule, reason }` or null), `handoverState` (`open` or `closed`), `cites`, `by`, `error` and, when
`show.admin` is `full`, `sources` with the passages, their scores and which search found them. Its `text` is
the stored text, with the marks. With `show.admin` `none` the steps come as `{ kind, name, found? }`, without
their `detail`. The run of a turn is read through the run routes (`GET /v1/runs/:id`), with their permissions.

## API keys

Keys for other products. A key lets another product (a shop, a portal, a help widget's server) call the routes under
`/v1/x` for one workspace. These three routes are for people: they need the permission `members.manage`, which the
agency owner and the client's admin hold (the same one that guards members and invitations), and the workspace comes
from `x-tenant-id` as on every other route. Making a key asks for more: a key hands to another product only what its
maker may do in the console, so each scope of the new key needs the permission the console asks for the same thing
(`platform.read` for `documents.read` and `settings.read`, `build.write` for `documents.write`, `settings.write` and
`chat`). Today that leaves the agency owner: a client's admin lists and revokes the keys of the workspace, and a
`POST` from one is answered `403`. The console has the page "API keys" under Settings, for the agency owner.

| Call | Body | Answer |
| --- | --- | --- |
| `GET /v1/api-keys` | | `{ keys, scopes, views }`. Each key: `{ id, name, start, scopes, customer, view, assistants, bases, turnsPerDay, turnsToday, createdBy, createdAt, lastUsedAt, expiresAt, revokedAt }`, the newest first, revoked ones included. Never the key and never its hash. `scopes` and `views` are the values a key may have |
| `POST /v1/api-keys` | `{ name, scopes, customer?, view?, assistants?, bases?, turnsPerDay?, expiresAt? }` | `201`, the same fields plus `key`: the whole key. This is the only time it is given; it cannot be read again. `400` with a plain message for a missing name, no scope, an unknown scope or a date that has passed |
| `DELETE /v1/api-keys/:id` | | revokes the key and answers it with `revokedAt`. From then on it opens nothing. A second call changes nothing; `404` for a key that is not in this workspace |

**The key.** `chk_<workspace>.<id>.<secret>`. The workspace in the key says which workspace's rows are read. Only a SHA-256
hash of the key is stored, and it is compared in constant time. `start` is the key up to the first four characters of
the secret, so that people can tell their keys apart. A key is a secret of the other product's server: a key that is
safe to put in a browser page is not built.

**What a key may do.**

| Field | Meaning |
| --- | --- |
| `scopes` | one or more of `documents.read`, `documents.write`, `settings.read`, `settings.write`, `chat`. Each route under `/v1/x` names the one it needs |
| `customer` | the id of one customer. The key then sees and changes only what belongs to that customer. Left out: the other product names the customer itself |
| `view` | `customer` (the default) or `admin`: how much of an assistant's reply leaves the server. It is taken from the key, never from the request |
| `assistants`, `bases` | lists of names that narrow the key. Left out: every assistant or collection that is open to other products |
| `turnsPerDay` | chat turns the key may take in one day. The day is the date in UTC. Left out: no limit. `turnsToday` in the list is today's count |
| `expiresAt` | a date and time after which the key stops working. Left out: it works until it is revoked |

**How the guard treats a key.**

- A key is sent as `Authorization: Bearer chk_...`. It is accepted only on routes made for other products (all under
  `/v1/x`). On every other route it is refused with `401`, also when a session cookie comes with it.
- Those routes accept nothing else: no session, no cookie and not `AP_API_KEY`.
- The workspace is the one in the key. An `x-tenant-id` header is ignored, and so are `x-role` and `x-actor`: in the
  audit log the caller is `key:<id>`.
- An unknown, revoked, expired or badly written key gets `401` with one and the same message. The right key without
  the scope of the route gets `403`. The key of a suspended workspace gets `403`.
- `lastUsedAt` is written when a key is accepted, at most once a minute for each key.

Making and revoking a key is written to the audit log (`api_key.created`, `api_key.revoked`) with who did it and what the
key may do, and nothing of the key itself.

Not built: changing a key after it is made (make a new one and revoke the old one), deleting a revoked key from the
list, and limits other than chat turns per day. `POST /v1/x/assistants/:name/ask` takes one turn of the day for each
message it accepts and answers `429` when the key has none left for today. A message that is refused gives its turn
back (see [external-api.md](external-api.md)). No other route counts against the limit.

## Routes for other products

What another product's server calls with a key (`Authorization: Bearer chk_...`, see "API keys" above): the
collections of documents of a workspace and its chat assistants. All are under `/v1/x`. The guide with examples, the
rules in full and what is not built: [external-api.md](external-api.md).

| Call | Scope | Body | Answer |
| --- | --- | --- | --- |
| `GET /v1/x/collections` | `documents.read` | | `{ collections }`: each `{ name, title, customer, documents, passages, updatedAt }` |
| `POST /v1/x/collections` | `settings.write` | `{ title, name?, customer?, details? }` | `201` with the collection. It is open to other products. Made with a key that speaks for one customer, it is that customer's own. `409` when the name is taken |
| `GET /v1/x/collections/:name` | `settings.read` | | the collection with `details`, `settings: { chunk, search }` and `meaning` (whether it has a model for search by meaning). An `admin` key also gets `access`, the models and what they took so far |
| `PATCH /v1/x/collections/:name` | `settings.write` | `{ title?, settings?: { chunk?, search? } }`, as in `PATCH /v1/knowledge/:base`, without `rerank` | the collection. Another way of cutting cuts every document again |
| `GET /v1/x/collections/:name/documents` | `documents.read` | | `{ documents }`: each `{ id, title, filename, tags, enabled, status, version, details, characters, passages, sha256, updatedAt }`; an `admin` key also gets `addedBy` and `warnings` |
| `POST /v1/x/collections/:name/documents` | `documents.write` | `{ id?, title?, tags?, details?, filename?, contentType?, data, encoding?: 'base64' }` | `201` with the document. The same `id` with other content makes a new version |
| `GET /v1/x/collections/:name/documents/:id` | `documents.read` | | the document with its `text` and `passages: [{ n, heading, page, text }]` |
| `PUT /v1/x/collections/:name/documents/:id` | `documents.write` | the same as for a new document, without `id` | the document with `version` one higher. The content it takes the place of is kept. `404` when there is no such document |
| `DELETE /v1/x/collections/:name/documents/:id` | `documents.write` | | `{ ok }` |
| `POST /v1/x/collections/:name/reindex` | `documents.write` | `{ document? }` | as `POST /v1/knowledge/:base/reindex`. Can cost money when the collection has a model for vectors or for lines of context |
| `POST /v1/x/collections/:name/search` | `documents.read` | `{ question, tags?, take? }` | `{ found, passages }`, each passage `{ id, document, title, heading?, page, text, link? }`. An `admin` key also gets `match` and `by` for each passage, `searched`, `warnings` and `sorted` |
| `GET /v1/x/assistants` | `chat` | | `{ assistants }`: each `{ name, title }`; for an `admin` key the whole assistant |
| `GET /v1/x/assistants/:name` | `chat` | | `{ name, title }`; for an `admin` key the whole assistant with its settings |
| `PATCH /v1/x/assistants/:name` | `settings.write`, the `admin` view and no `customer` on the key | `{ title?, settings? }`. Only `instructions`, `nothingFound`, `grounded`, `followUps`, `history`, `maxSteps`, `show` and, of `handover`, `whenAsked`, `afterMisses`, `topics` and `message` | the assistant. `403` for any other setting: what an assistant may read and call, its model, who takes over and the switch `api` are set in the console |
| `POST /v1/x/assistants/:name/ask` | `chat` | `{ message, conversation?, customer? }` | `{ conversation, turn }`, as the view of the key allows; `202` when the turn is still `pending`; `429` when the key has used its turns of the day. With `Accept: text/event-stream` the answer is a stream of events |
| `GET /v1/x/conversations/:id` | `chat` | query `customer` | `{ conversation, turns }` |
| `GET /v1/x/conversations/:id/turns/:turn` | `chat` | query `customer`. `:turn` is the id of a turn or its number | `{ conversation, turn }`. This is how a turn that was `pending` is read when it is done |

A collection or an assistant whose switch `api` is off, one that is not on the key's list, an assistant that is set
to read a collection the key may not reach, and a collection or a conversation of another customer all answer `404`
in the words of something that does not exist. A turn and a
conversation have the two views described under "Assistants" above; which one a key gets is a field of the key.

## Gaps (not built, on purpose)

- SSO with a client's own identity provider.
- The Code tab (component source at a commit) and "save wiring as a commit" (phase 2); the API stores bundles only.
- A memory limit setting (the limit is a constructor option).
