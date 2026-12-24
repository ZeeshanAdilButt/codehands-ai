# Quality over time, schedules and cost

Status: built on branch `feat/quality`, in `packages/quality` (`@ap/quality`). Routes are in `apps/control-api/src/quality-routes.ts` and listed in [api.md](api.md). Nothing here calls a paid model or an outside system in tests: models are the fake provider, Slack is a fake HTTP client, mail is an in-memory outbox.

The ideas come from [open-source.md](open-source.md) ("Judge calibration", "Prompt optimiser", "Failure clustering", "Budgets") and [reading.md](reading.md) section 4 (evals). The rule behind all of it: a model may suggest, score and warn, but a person approves anything that changes what the system does.

Where things live: the services are `p.quality.judges`, `.proposals`, `.clusters`, `.alerts`, `.schedules`, `.costs` on the platform object. Tables are created by `migrateQuality(root)` (its own migration list, run right after the core one, with the same row-level security by tenant). The core `migrate` is untouched.

## 1. AI judges checked against people

A judge is a model-graded check on one box of one workflow ("did `read` get the quantity right?").

- Each judge has its own versioned prompt. A changed prompt is a new version; verdicts are stored per judge, version and run, so an old verdict is never mixed up with a newer prompt. The prompt must contain `{{output}}` (and usually `{{input}}`), which are filled from the box's recorded input and output.
- The model answers `{"verdict": "pass" | "fail", "reason": "..."}` through the model gateway (temperature 0).
- **People's labels** come from two places: a hand label on a run (`PUT /v1/runs/:id/human-label`, for the whole run or one box), or a review answer. A review answer counts as a pass when the decision is an approval and nothing was changed; a rejection or any change is a fail. A hand label beats a review answer, and a box-specific hand label beats a run-wide one.
- **Calibration** grades every labelled live run of the workflow (newest 200 by default) with the chosen judge version and stores: the sample count, the **agreement rate**, Cohen's kappa, a **confusion table** (rows what the person said, columns what the judge said) and the list of runs where they disagree, with the judge's reason.
- **Warning**: each judge has `minAgreement` (default 0.8) and `minSamples` (default 5). When a calibration has at least `minSamples` runs and agreement below `minAgreement`, it is stored with `warning: true` and the judge shows up in `GET /v1/judges/warnings`. With too few samples there is no warning, only the numbers. Run calibration again after every judge edit; nothing calls it by itself yet.

## 2. Prompt improvement proposals

`POST /v1/workflows/:name/prompt-proposals {key, model}` does this:

1. Takes the prompt version the live bundle uses (or the `live` label).
2. Replays every test case that has a recorded run (not the ones written by hand or imported) on the live bundle with the current prompt, scored with the workflow's [scoring rules](api.md) (judge rules included). Cases that do not score 1 become the evidence, together with recent failed runs.
3. Asks the model (gateway) for a better full prompt. The proposal is refused when the model returns the same text or drops a `{{placeholder}}` the box fills in.
4. Replays every test case again with the new text (replay changes only that prompt; outside calls are answered from the recording, nothing is written).
5. Stores the proposal with both mean scores, the **score difference** and a per-case table.

A person then approves or rejects it. **Approval creates a new prompt version under the label `proposed`.** It never moves `draft`, `staging` or `live`, and it does not create a bundle. Going live stays the normal path: move a label, create a bundle, score it, promote. A proposal can only be decided once.

## 3. Failure clustering

`GET /v1/workflows/:name/failure-clusters?days=14` takes failed live runs and corrected live runs (a review that rejected or changed something) in the window and groups them by cause:

- failed runs: the error type (the failure code when it is specific, otherwise the error text with ids, numbers and quoted values replaced, so "order 4411 not found" and "order 9 not found" are one cause) plus the box that failed;
- corrected runs: the review change type (`edited quantity, sku` or `decision rejected`) plus the review box.

Each cluster has its count, its share of all finished and failed runs in the window, first and last seen, the most common input features (customer, trigger, input size, attachments) and up to three example run ids. Clusters are sorted largest first. Replays are never counted.

## 4. Alerts

Rules are per workflow (or `*`), with a type, numbers, channels and a cool-down. `POST /v1/alerts/evaluate` checks every enabled rule; the console, `pnpm api` and `ops api` call it for every tenant once a minute.

| Type | Fires when | Numbers (defaults) |
| --- | --- | --- |
| `success_drop` | success rate of the live bundle is lower than the previous live bundle by at least `dropPoints`, with at least `minRuns` runs on both | `dropPoints` 5, `minRuns` 5 |
| `time_doubling` | a box's average time on the live bundle is at least `factor` times its time on the previous bundle (from the hourly rollups) | `factor` 2, `minRuns` 5 |
| `review_waiting` | a review has waited more than `hours` | `hours` 24 |
| `connection_failures` | one connection failed `count` times within `windowMinutes` (`call.http` and `call.connection` events with an error) | `count` 3, `windowMinutes` 60 |
| `budget` | a cost budget (section 6) is at its warning percent or over | none |

Channels: `console` (the stored alert list, `GET /v1/alerts`), `email` (a list of addresses, through a `Mailer`), `slack` (an https incoming webhook, called with the HTTP port; without a `url` it is the webhook saved for review notices, see [deploy.md](deploy.md)). Webhook URLs are secrets: the API never returns the whole URL. A failed delivery is recorded on the alert and does not lose it. The same cause does not fire again inside the rule's cool-down (default 60 minutes).

**Automatic rollback is off by default.** A `success_drop` or `time_doubling` rule with `autoRollback: true` and a named workflow moves the `live` label back to the previous bundle when the live bundle is the one that misbehaved. It is written to the audit log with the actor `alert:<rule id>` and noted in the alert text. Creating such a rule needs the owner role.

One alert needs no rule: `mail_intake`. An email that could not be taken in after ten polls is put on the alert list once, with its Message-ID and the reason. Other mail goes on, and the message is tried again at every poll until it gets in or is gone from the mailbox. It goes to the alert list only, not to email or Slack.

Alert email goes through the server's mail relay (`SMTP_URL`); without one the delivery is recorded as failed. Not built: paging services and escalation.

## 5. Schedules

A schedule is a cron expression or an interval, per workflow, with an input, an optional customer, a time zone, a **missed-run policy** and a **pause switch**.

- Cron: five fields, lists, ranges, steps, month and weekday names, evaluated in the schedule's IANA time zone. Daylight saving: a wall-clock time that does not exist is skipped for that day; a repeated hour fires once, at its first occurrence.
- Interval: fires on a fixed grid from the creation time, so a late tick does not shift later runs.
- Firing goes through the same ingress path as the API, so the run is created and put on the run queue with the dedupe key `sched:<schedule id>:<scheduled time>`. Two workers ticking at once, or a repeated tick, produce one run. The schedule moves on with a compare-and-set on its next time.
- Missed runs (the platform was down, or the tick was late by more than two minutes): `skip` runs only a fire that is on time and records the rest as skipped; `run_one` (default) runs once for the whole backlog; `catch_up` runs one per missed fire, newest `maxCatchUp` (default 10).
- Pause: a paused schedule never fires. Resume starts from now, with no backlog.
- Every fire, run or skipped, is recorded and shown on `GET /v1/schedules/:id`.

`pnpm api` runs a schedule loop every 15 seconds. `POST /v1/schedules/preview` shows the next fire times for a form.

## 6. Cost dashboards

`GET /v1/cost/dashboard` gives, for a window (default 30 days) and optional workflow and client: totals, cost per run on average, and cost **per day, per box, per model, per client, per workflow** and the most expensive runs. All parts add up to the same total. Replays are excluded unless asked for. Costs are what the harness recorded; they are zero for the fake model unless the Models table has a price.

**Budgets with warnings** (`PUT /v1/cost/budgets`) watch spend per tenant, workflow or client (the run's customer) per day or month, with a warning percent (default 80). The state is `ok`, `warning` or `exceeded`. They only warn (and feed the `budget` alert rule). The hard limits that stop a run stay in the core budget service (`/v1/budgets`).

**Estimate for a new workflow** (`POST /v1/workflows/:name/cost-estimate`): from the recorded runs behind the workflow's test cases, the cost per run (mean, p90, max), per box, and a projection for `runsPerDay` per day and per month. `model` answers "what if every model box used this model", with prices from the Models table or sent in `prices`.

## 7. Learning from corrections

Corrections made in review and runs marked wrong are the best record of what a box gets wrong. `GET /v1/memory-suggestions` lists what no memory was made from yet, per box; `POST /v1/memory-suggestions {workflow, nodeId, model}` turns one box's evidence into one rule. On screen: Feedback, "Learn from these".

- **Which box.** The box that asked a person is usually a review box with no prompt, so a memory there would never be read. Each corrected field goes to the nearest earlier box of that run that used a prompt and produced a field of that name (the rule prompt metrics use). One correction can therefore count for two boxes. A field that no such box produced is not guessed and is left out; a correction where no field could be placed is counted as `unplaced`.
- **Runs marked wrong** (the hand label `fail`). A mark on one box counts for that box, and beats a mark on the whole run (a box marked `pass` is not offered). A mark on the whole run is offered under every other box of the run that used a prompt, and the person picks; the model is told the mistake may belong to another box and may answer that there is nothing to learn.
- Only live runs count (no replays). Corrections cleared by retention are left out.
- **The request** holds up to 8 of the newest pieces of evidence for the box: its input and output (cut to a few hundred characters), the changed fields before and after, the reviewer's reason or the label's note, and the rules the box already has or a person turned down. The data of those runs goes to the model that was picked.
- **The answer** must be one short rule (400 characters at most, no `{{`, not a repeat). It is stored as a **proposed** memory of the box (`scope: node`) with what it was learned from (`memories.evidence`: ids only). A person approves or rejects it on the Memory screen, the same as any other memory, and no prompt gets it before approval.
- Evidence behind a proposed, approved or retired memory is not offered again for that box. Rejecting a memory gives its evidence back.

Nothing asks the model by itself: a person presses the button.

## Shared files changed

`apps/control-api/src/platform.ts` (migrate, wire services, three options), `apps/control-api/src/app.ts` (mount routes, one error branch), `apps/control-api/package.json`, `apps/cli/src/main.ts` (schedule loop), `tools/check-layers.ts` (the `quality` layer may use core, ports, services), `tsconfig.json`, `vitest.config.ts`, `pnpm-lock.yaml`.

## Limits

- Judges, proposals and clusters compare whole boxes and whole outputs; there is no sampling plan for live traffic yet.
- Judge calibration is started by a person or an outside job; only schedules and alert evaluation have loops in `pnpm api`.
- Cron has no `L`, `W`, `#` or seconds field.
- Cost per client uses `runs.customer`; runs with none are grouped as `(none)`.
