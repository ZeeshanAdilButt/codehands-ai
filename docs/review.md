# Backend review: Code Hands AI

Fresh-eyes review of the `feat/backend` branch. Each finding has a file and line (as of the review start), a
concrete failing scenario, a severity and a status. "Proved" means a test that failed before the fix.
Tests for round 1 live in `tests/review-round1.test.ts`, round 2 in `tests/review-round2.test.ts`.

Severity: **high** = data leak, lost or doubled work, or a promise in architecture.md that is not kept.
**medium** = wrong result in a reachable case, or a rule that only holds by convention. **low** = rough edge.

## Round 1

| ID | Sev | Where | Problem and failing scenario | Status |
| --- | --- | --- | --- | --- |
| R1-01 | high | `adapters/src/storage/local-folder.ts:11`, `services/src/ingress.ts:60`, `runtime/src/harness.ts:266,285` | Object storage is not scoped to a tenant. An email attachment named `../../tenant-b/x.txt` is written to `tenant-b/x.txt` (the key stays inside the storage root, so the traversal check passes). Components and tools receive the raw store, so a run for tenant A can read `tenant-b/...` by key. Breaks "tenant on every file". | fixed, proved |
| R1-02 | high | `services/src/retention.ts:27`, `services/src/ingress.ts:60` | Retention purge leaves the payload behind: `checkpoints` and `checkpoint_writes` hold the whole run state, `feedback.before/after` hold edited data, answered `queue_messages` hold review answers, and stored attachments are never deleted. After "purge" the customer's order is still readable. | fixed, proved |
| R1-03 | high | `services/src/runs.ts:52` | `answerReview` marks the review answered, then enqueues the resume. If the process dies in between, a second call returns early ("safe to call twice") and never enqueues: the run waits forever. Two people answering at once: both pass the `status` check, last write wins in `reviews`, first message wins in the queue, so the row and the resumed run disagree. | fixed, proved |
| R1-04 | high | `adapters/src/queue.ts:25,54` | A worker that is still busy after `staleAfterMs` (5 min) has its message taken by a second worker: one run processed twice at once (long runs and for-each are normal). Also `reclaimStale` ignores `max_attempts`: a message that kills its worker is retried forever. | fixed, proved |
| R1-05 | high | `runtime/src/engine.ts:155,166` | Run cost, tokens and steps are saved only when a pass ends cleanly. A run that fails (budget exceeded, box failed) or crashes shows `cost_usd = 0` in `runs`, and a retried pass restarts the per-run budget from the last saved value. The Runs screen and the budget guard both under-count exactly the expensive runs. | fixed, proved |
| R1-06 | high | `runtime/src/harness.ts:186` | The tokens and cost written to a `node_runs` row sum the call events of the box across all visits. In a for-each with N items, item k shows k times the cost; summing `node_runs.cost_usd` over-counts by about N/2. Call events carry no visit number. | fixed, proved |
| R1-07 | high | `runtime/src/engine.ts:140` | Connection environment is a process-wide setting (`live`), not taken from the run. A run on the `staging` or `draft` label uses the live ERP connection and its Actions really write. architecture.md: staging writes go to the staging target or are dry-run. | fixed, proved |
| R1-08 | high | `apps/control-api/src/app.ts:51` | A missing `x-role` header means `owner`. Forgetting the header gives full control (deployments, connections, budgets, purge). Tenant id is also unchecked: any string, including ones with `/` or `..` that end up in storage keys, and a typo opens a new empty tenant. | fixed, proved |
| R1-09 | high | `runtime/src/harness.ts:200` | Policy path `$.order.total` (the documented `$.` form) is rewritten to the same string and looked up on `{ input }`, so it never matches: the rule silently allows everything. Bare `order.total` works, and the only test uses a bare path. A number that arrives as text (`"500"`) was also ignored. (A rule whose path is missing from a box's input still does not apply to that box; that is deliberate, because a rule for `actions/*` must not block an Action that has no `order`.) | fixed, proved |
| R1-10 | medium | `runtime/src/compile.ts:77`, `harness.ts:84` | Unknown keys in a box's `config` are silently dropped by Zod. `model: x` typed as `modle: x` compiles and runs with the default. The harness settings `tries`, `timeout`, `on_fail` only work when the component re-declares them in its own config; on `routes/classify` a `timeout` in the yaml is ignored without a word. | fixed, proved |
| R1-11 | medium | `apps/control-api/src/app.ts:132`, `services/src/deployments.ts` | Saving a bundle compiles strictly, so a draft with a "needs code" box cannot be saved, which makes `GET /workflows/:name/needs-code` unreachable for stored drafts. The opposite hole: nothing stops `live` pointing at a bundle that does not compile, and `retune` accepts per-box settings that the component would reject (found only when a run starts). | fixed, proved |
| R1-12 | medium | `apps/control-api/src/app.ts:148-149` | A canary with `splitPercent` calls `promote` then `setLabel` again: two history rows, the second with `previous = itself`. `rollback` then "rolls back" to the same bundle. `resolveLabel` also treats a split of 100 as 0 percent (`< 100`). `rollback` twice flips between the good and the bad bundle. | fixed, proved |
| R1-13 | medium | `runtime/src/engine.ts:191` | `replay` and `scoreBundle` accept a `bundleId` of another workflow and run that workflow's graph under this run's name. | fixed, proved |
| R1-14 | medium | `services/src/runs.ts:62` | `cancel` writes a `run.cancelled` event even when nothing was cancelled (finished run), builds `seq` by hand outside the Recorder, and leaves the run's open reviews in the review queue. | fixed, proved |
| R1-15 | medium | `services/src/prompts.ts:106` | A pinned prompt version id that does not exist silently falls back to the `live` label. "Which prompt produced this" then has a wrong answer, and an old bundle changes behaviour when `live` moves. | fixed, proved |
| R1-16 | medium | `tools/check-layers.ts:41` | The architecture rule "a component never imports another component" is not enforced (only package layers are). A component can import `../code/verify-erp.ts`; dynamic `import()` and relative paths into another package are not seen either. | fixed, proved |
| R1-17 | medium | `runtime/src/harness.ts:244` | In replay an Action's HTTP write is a stand-in, but an Action's database write whose input changed throws `ReplayMiss`, so scoring a bundle fails for any Action that writes through a database connection. | fixed, proved |
| R1-18 | medium | `services/src/runs.ts:86`, `adapters/src/queue.ts` | Worker and queue each count attempts. With worker 5 and queue 3 the queue gives up first and the run stays `running` forever. | fixed, proved |
| R1-19 | medium | `apps/control-api/src/app.ts:34-37` | Errors map to 404/409 by matching words in the message. Any message that happens to contain "not found" becomes a 404; new services must remember the wording. | fixed |
| R1-20 | medium | `services/src/ingress.ts:54` | One bad message in `pollMailbox` (storage error) aborts the loop; the mailbox has already marked every fetched message as seen. | fixed, proved |
| R1-21 | low | `apps/control-api/src/app.ts:164,190` | `?limit=abc` and `?after=abc` reach SQL as NaN (500); `/v1/components` throws if a `ports(config)` function cannot handle `{}`. | fixed |
| R1-22 | low | `services/src/monitoring.ts:22` | `runInfo` cache grows by one entry per run forever. | fixed |
| R1-23 | low | `components/src/schemas.ts:14` | `LineItem.qty` accepts zero and negative numbers; a negative line passes "total under 10000" and would create a credit order. | fixed, proved |
| R1-25 | medium | `runtime/src/graph.ts:10`, `compile.ts` | A box whose id equals a run-state channel (`each`, `item`, `run`, `index`, `nodes`...) compiled fine and then failed at graph build with a LangGraph message ("each is already being used as a state attribute"). Found while writing the for-each cost test. | fixed, proved |
| R1-24 | low | `components/src/actions/erp-create-order.ts`, `harness.ts:256` | Connection names are configurable (`config.connection`) but the allow-list is static (`connections: ['erp-api']`), so renaming a connection in the workflow fails with "not allowed". | fixed |

## Round 2

A second pass over the new code and over what round 1 did not reach. Tests in `tests/review-round2.test.ts`.

| ID | Sev | Where | Problem and failing scenario | Status |
| --- | --- | --- | --- | --- |
| R2-01 | medium | `runtime/src/recorder.ts:34` | A listener (monitoring rollups) that throws failed the box that had just succeeded, and the step retry then repeated it (a second model call, a second Action attempt). A view must not fail a run. | fixed, proved |
| R2-02 | medium | `runtime/src/harness.ts` tools | Components declare `tools` but any box could call any tool; connections were scoped, tools were not. | fixed, proved |
| R2-03 | medium | `runtime/src/compile.ts` | `in: { body: { text: $.trigger.body } }` compiled and then passed the string `"$.trigger.body"` to the box: paths inside a literal are never resolved. | fixed, proved |
| R2-04 | low | `app.ts` start run | Starting a run for a workflow with no deployment returned 202 and failed later in the worker. | fixed, proved |
| R2-05 | medium | `apps/cli/src/main.ts` | `pnpm api` listened on every interface while roles come from a header: anyone on the network could send `x-role: owner`. | fixed, proved |
| R2-06 | low | `app.ts` stream | The live stream kept polling the database for up to 3 minutes after the browser left. | fixed (not proved, needs a socket test) |
| R2-07 | high | `adapters/src/queue.ts` | A resume message could be claimed while the start message of the same run was still being processed (review answered in the few milliseconds before the run was marked waiting): two workers on one run, and a run left `waiting` after it finished. Now messages of one run never run at once; the waiting update is also conditional. This replaces N-01. | fixed, proved |

Weak tests found: the RLS test only checks one table (a new table without row-level security would pass);
the policy test uses the one path form that works; the retention test never looks at checkpoints; the queue
test checks stale reclaim only once and not the attempt limit; the layer test checks package layers only.
New tests close each of these.

## Known, not fixed (written down on purpose)

| ID | Sev | Where | Why not fixed now |
| --- | --- | --- | --- |
| N-02 | medium | `recorder.ts:20` | `seq = max + 1` can collide when two writers add events to one run at the same moment on real Postgres. PGlite serializes writers so it cannot be proved here. The unique index turns it into an error, not a silent duplicate. |
| N-03 | low | `harness.ts` `withTimeout` | A timed-out box cannot be cancelled; its promise keeps running and may record calls after `node.failed`. Needs an abort signal in `ctx`, which is a public-surface change for later. |
| N-04 | low | `graph.ts` for-each | Items run one at a time (documented in spikes.md). |
| N-05 | low | `app.ts` | Auth is still roles from headers. Real sign-in is out of scope. |
| N-06 | low | everywhere | An exit of a box is called `port` in code, the database (`node_runs.port`), events and `ComponentDef.ports`, which collides with the hexagonal "ports". Renaming touches a column, event data and the API; it is explained in the glossary of extending.md instead. Worth doing with the Code Hands AI rename at merge time. |
| N-07 | low | `harness.ts` | A paused box counts one step again when it resumes (the box re-enters the harness). |
| N-08 | low | `queue.ts` | The per-tenant active limit is checked in a subquery and can be passed by one when two workers claim at the same moment. |
| N-09 | low | `services/memory.ts` | `uses` is counted for every prompt resolution, including retries and bundle scoring. |

## The two flaky tests

Both tests that failed beside other heavy work are the only two that created an **on-disk** embedded database.

1. **Cleanup failed after the test had passed.** `rmSync` on the data folder threw `EBUSY: resource busy or locked,
   unlink '...\base\1\12612'` while something else (a virus scanner or the indexer) held a freshly written file. Reproduced
   on demand with a small process that opens files under the temp folder (`FileShare.Read`) while the test ran: the old test failed, the
   test body itself was fine. Fix: `tests/tmp.ts` removes a folder with retries and never fails a test on cleanup, and both tests
   close every database they opened in a `finally` block, so a failed assertion cannot leave a handle open.
2. **Time.** An on-disk PGlite is about 1,100 small files. On the shared machine, with other builds running, creating one
   took 60 s and copying one 13 s (the same work in memory takes 2 s), which is over the 60 s test limit. Fix: the restart proof
   (`tests/phase0.test.ts`) now builds its second "process" as a new platform (new engine, caches and checkpointer, nothing
   in memory) on the same database (`createPlatform({ database })`), so it creates one embedded database instead of two and
   touches no data folder. (A first attempt, carrying the database as a gzip snapshot, was still too slow when the machine
   was busy and was dropped.) One test still uses a real data
   folder, because it tests the `dataDir` option itself; it has its own 300 s limit and says why.

3. **Too many workers at once.** Vitest starts one worker per core (20 here), and every test file starts its own embedded
   Postgres, a WebAssembly build. With 14 test files under load one worker died at start-up with a native crash (exit code
   0x80000003) and the run reported a failed file. Fix: `maxWorkers: 6` in `vitest.config.ts`.

Nothing else was shared: every test makes its own temp folder, and no test left a database or a timer open.

## The extension proof

`docs/extending.md` was followed literally to add `decisions/fact-check`, the `search-memory` tool and the `claim-check`
workflow. It took more steps than the first draft of the guide said (a tool could not reach any service, the kinds were listed
in four places, a workflow needed 12 lines copied from the demo seed, a client repo could not add anything without editing the
platform). Each was a design smell and was changed; the table is at the end of extending.md.

## After the merge of the five branches

The review fixes were kept and the branches adapted to them. Where they touched the same code: the shared machine key now defaults to `client-staff` when `x-role` is absent (the clients branch had made it `agency-owner`); the tenant id check (plain characters, the tenant must exist) runs inside the sign-in guard for every caller. Tools get the run scope, so `link-fields` and `convert-to-text` use the tenant of the run and never a tenant named in the input. `memberships` and `invitations` carry a tenant id, so they got row-level security too (migration 101): the review test that every tenant table has it is what found them. The long-run agent keeps its files under the tenant folder, because the scoped file store refuses any other key. Not-found errors in the quality package are typed, so the API answers 404.
