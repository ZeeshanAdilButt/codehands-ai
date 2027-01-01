# Quality over time, schedules and cost

Status: built on branch `feat/quality`, in `packages/quality` (`@ap/quality`). Routes are in `apps/control-api/src/quality-routes.ts` and listed in [api.md](api.md). Nothing here calls a paid model or an outside system in tests: models are the fake provider, Slack is a fake HTTP client, mail is an in-memory outbox.

The ideas come from [open-source.md](open-source.md) ("Judge calibration", "Prompt optimiser", "Failure clustering", "Budgets") and [reading.md](reading.md) section 4 (evals). The rule behind all of it: a model may suggest, score and warn, but a person approves anything that changes what the system does.

Where things live: the services are `p.quality.judges`, `.proposals`, `.clusters`, `.alerts`, `.schedules`, `.costs` on the platform object. Tables are created by `migrateQuality(root)` (its own migration list, run right after the core one, with the same row-level security by tenant). The core `migrate` is untouched.

## 1. AI judges checked against people

A judge is a model-graded check on one box of one workflow ("did `read` get the quantity right?").

The simplest judge is one prompt. For a text with no single right answer, such as a reply, there are [judges for open texts](#judges-for-open-texts) below.

- Each judge has versions. A changed prompt is a new version; verdicts are stored per judge, version and run, so an old verdict is never mixed up with a newer prompt. The prompt must contain `{{output}}` (and usually `{{input}}`), which are filled from the box's recorded input and output.
- The model answers `{"verdict": "pass" | "fail", "reason": "..."}` through the model gateway (temperature 0).
- **People's labels** come from two places: a hand label (see "Marks from people" below) on a run (`PUT /v1/runs/:id/human-label`, for the whole run or one box), or a review answer. A review answer counts as a pass when the decision is an approval and nothing was changed; a rejection or any change is a fail. A hand label beats a review answer, and a box-specific hand label beats a run-wide one.
- **Calibration** grades every labelled live run of the workflow (newest 200 by default) with the chosen judge version and stores: the sample count, the **agreement rate**, Cohen's kappa (`null` when every mark and every verdict is of one kind, because chance alone agrees fully then), a **confusion table** (rows what the person said, columns what the judge said) and the list of runs where they disagree, with the judge's reason.
- **Warning**: each judge has `minAgreement` (default 0.8) and `minSamples` (default 5). When a calibration has at least `minSamples` runs and agreement below `minAgreement`, it is stored with `warning: true` and the judge shows up in `GET /v1/judges/warnings`. With too few samples there is no warning, only the numbers. Run calibration again after every judge edit; nothing calls it by itself yet. A calibration also says what it did not measure: `unsure` (left to a person), `coverage` (the share of the runs it read that it decided) and `unread` (could not be judged, with the reason). When the model does not answer at all the calibration stops with its error and stores nothing; the verdicts so far are kept, so the next one goes on from there. The agreement is over the decided runs only, so read it together with the coverage.
- In the console a judge is made, tried, checked and changed under Quality, see [operate-screens.md](operate-screens.md#judges). The screen stands on its own rule for trust: it says a judge agrees with people only when the number of marks is large enough to show it, whatever `minSamples` says, and only when the judge decided at least half of the marked runs. The runs it was not sure about stand in the same sentence as the agreement, and bad runs it was not sure about are not counted as if nobody had marked a bad run. A judge with `passages` is shown there, but it is made and changed through the API, and so are `minConfidence`, `otherModels`, `minAgreement` and `minSamples`.

### Judges for open texts

The tests of this part use a scripted model. They show that the service does the right thing with an answer. They do not show that a judge has good taste, and no number below was measured with Code Hands. The studies are named because they show that an effect exists; how large it is for your texts only your own marks can say. Marked runs are also not a random sample: people look at some runs more than at others.

**Questions instead of one verdict.** A version has `checks`: small questions where yes is good, each with `must`. The judge answers each one and quotes the text; the result is worked out in code (`packages/core/src/checklist.ts`). A no to a must fails. A no to another question passes with a warning. "Cannot tell", or a quote that is not in the text, is not counted as an answer. A yes counts without a quote, and the screen then says under that answer that nothing shows it. A question with `needsQuote: true` is stricter: its yes counts only with words of the text, and a yes without them is "cannot tell". Use it for a question about something that is in the text, and not for one about something that is missing from it, where there is nothing to quote. The text, what it is about, a passage and an example stand between tags in what the model is asked, and a text cannot end its tag: the `<` of such a tag in the text is shown as `(`. That closes one way to give the judge orders from inside a text. It does not make a judge model deaf to what a text says. A version keeps the questions, the words and the schema the model is asked with, the model and the settings, so an old verdict can always be explained. Yes or no questions made judge models agree more with each other [1] and were a little closer to people than a direct score [2]; more than two grades made a judge worse [3]; and the wording of the questions can matter more than the model [4].

**Not sure.** With `votes` (up to 5) the questions are asked again in another order, and `otherModels` share the votes. No majority is `unsure`, and so is anything below `minConfidence` or an empty text. Unsure is never a pass: a calibration counts it apart, and a field of a test that the judge is unsure about does not pass and is named in `needsPerson`. Each vote is a paid call. Judge calls are outside the daily limit of the workspace: grading, a calibration, comparing versions and comparing two texts are not stopped by it and do not count for the day. What a verdict or a comparison cost is stored with it. A calibration of 200 marked runs with 5 votes is up to 1,000 calls, so look at the size before you start one. With several votes a calibration also gives `trust`: from which share of the votes the decided runs keep to the judge's minimum agreement, with a risk of 10% of saying so wrongly. That takes marks: for 80%, 11 decided runs without a miss or 18 with one; for 90%, 22 or 38. This holds for runs like the marked ones. Letting a judge pass on what it is unsure about raised its accuracy on the rest [3, 5, 6], and several smaller models did better than one large one in one study [7].

**Claims against passages.** With `passages` (a place in the run, such as `input.articles`) the judge first lists the claims of the text, then says for each whether a passage supports it, and quotes that passage. Nothing is searched again: it reads the passages the run kept, a list of `{id, text}`. A claim that the passages do not mention fails the text, and so does one they contradict, when the judge quotes the words that show it. Unsure is: "supported" or "contradicted" with no quote or with a quote that is not in the passage it names, a claim that was left out because the words it is said to come from are not in the text, a sentence with a number that its claim does not repeat, and a text without claims. The number has to stand in the claim itself, because the second step reads the claims and not the text. It checks that the text follows the passages, not that the passages are true. Checking claim by claim came close to people on short biographies [8], and answers with citations often had sentences their sources did not support [9]. The two steps, claims and then support, are those of [8] and [10].

**Two texts side by side.** `compare-runs` asks a judge with questions which of two runs has the better text, twice, with the places changed. A win needs both answers; anything else is a tie. It warns when the judge chose the same place both times, when the better text is also clearly longer (1.2 times) and when the judge's model wrote one of the two. It refuses two texts that are about different things. A judge with `about: null` has no place that says so, and then it warns when the two runs did not get the same input. Better is not good: use the questions for that. Judges often change their mind with the order [11, 12], like long texts [13] and their own [14]. A prompt proposal uses this for each field that such a judge scores, and shows wins, ties, losses and the change in length. It also counts the ties in which the order decided (`orderDecided`) and warns about them, because a judge that always takes the first text would otherwise look like one that finds the texts equal.

**Examples from marks.** With `examples` (an even number up to 10) a version shows the judge runs that people marked, half good and half bad, with their reasons. It refuses when one kind is missing. The choice is kept with the version. A run that is shown is never used to measure that version, and a comparison of two versions leaves out the examples of both. Grading such a run with that version is refused. A replay of it, or another run with the same text, is judged without that example and without as many of the other kind, so the label a person gave is never in front of the judge with the text it belongs to; the verdict says so in `warnings`. Test sets and prompt proposals grade replays, so a test case made from an example run is judged this way. A text that differs from the example by a word is not seen as the same. When the retention policy has cleared such a run the version stops with an error and does not go on without it. The evidence is mixed: examples of mostly one kind push the judge that way [15], and they can make a judge worse than none [16], so compare the version with the one before.

**Marks from people.** Each person has one mark per run or box: `pass`, `fail` or `cannot tell`, with reasons (`wrong fact`, `missing point`, `tone`, `unsafe`, `only my taste`) and a note. More than half decides; when it is split the newest mark stands, and a split run is not used as an example. What the others said is shown, without names, only after a person has marked. The decided label is shown to everybody, so ask people not to look at it first. For an open text, an approval with changes is no fail, because a change of tone is no error: a calibration counts those runs in `askWhy` until somebody marks them. `GET /v1/judges/:id/people` and every calibration give **Krippendorff's alpha** between the people [17]: 1 is perfect agreement, 0 is chance. It is `null` with one person, without shared runs, and when every mark is the same. Read it first: no judge can agree with people who do not agree with each other. One study advises at least three people and 50 to 100 marked runs [18]. The tests check the formula against three worked examples in Krippendorff's paper.

**Changing the questions.** A new version is a draft until a person uses it (`POST /v1/judges/:id/versions/:version/use`, written to the audit log). One exception is as it always was: a new prompt for a judge that is only a prompt is in use at once, unless it is sent with `draft: true`. `compare-versions` runs two versions on the same marked runs and lists the runs whose result changes and who the person agrees with; verdicts that exist are not asked for again. Using a version is refused when it drops, softens or rewords questions of a person and a marked bad run is left with no question that caught it, unless the new version was seen to fail that run, or a reason is given, which is logged. This is worked out for each bad run, so two questions that caught the same run cannot both go. What a question caught is read from the last version that asked it in the same words, so a version that was never tried hides nothing. When such a question goes and no version with it has read a marked bad run, nobody knows what it catches: that is refused too, until the judge is checked against the marks or a reason is given. Questions sent with `origin: "model"` are not protected. People's criteria move while they mark [19]; models that improved their own checklists deleted questions that alone caught a fault [4], and a change that looks fine on one set can do harm on another [20].

Sources: 1 [CheckEval](https://arxiv.org/abs/2403.18771), 2 [TICK](https://arxiv.org/abs/2410.03608), 3 [Rubric-Conditioned LLM Grading](https://arxiv.org/abs/2601.08843), 4 [Rubrics Carry the Standard](https://arxiv.org/abs/2610.24971), 5 [Trust or Escalate](https://arxiv.org/abs/2407.18370), 6 [Selective Classification for Deep Neural Networks](https://arxiv.org/abs/1705.08500), 7 [Replacing Judges with Juries](https://arxiv.org/abs/2404.18796), 8 [FActScore](https://arxiv.org/abs/2305.14251), 9 [Evaluating Verifiability in Generative Search Engines](https://arxiv.org/abs/2304.09848), 10 [Ragas](https://arxiv.org/abs/2309.15217), 11 [Large Language Models are not Fair Evaluators](https://arxiv.org/abs/2305.17926), 12 [Judging LLM-as-a-Judge with MT-Bench](https://arxiv.org/abs/2306.05685) and [Judging the Judges](https://arxiv.org/abs/2406.07791), 13 [Length-Controlled AlpacaEval](https://arxiv.org/abs/2404.04475), 14 [LLM Evaluators Recognize and Favor Their Own Generations](https://arxiv.org/abs/2404.13076), 15 [Your Judge Inherits Your Prompt](https://arxiv.org/abs/2611.26881), 16 [Aligning Annotations with Quantized SLMs](https://arxiv.org/abs/2604.00586); for the other side, [Many-Shot In-Context Learning for Evaluators](https://arxiv.org/abs/2406.11629) and [Calibrating LLM-Based Evaluator](https://arxiv.org/abs/2309.13308), 17 [Computing Krippendorff's Alpha-Reliability](https://www.asc.upenn.edu/sites/default/files/2021-03/Computing%20Krippendorff%27s%20Alpha-Reliability.pdf), 18 [The Alternative Annotator Test](https://arxiv.org/abs/2501.10970), 19 [Who Validates the Validators?](https://arxiv.org/abs/2404.12272), 20 [Rubrics as an Attack Surface](https://arxiv.org/abs/2602.13576).

## 2. Prompt improvement proposals

`POST /v1/workflows/:name/prompt-proposals {key, model}` does this:

1. Takes the prompt version the live bundle uses (or the `live` label).
2. Replays every test case that has a recorded run (not the ones written by hand or imported) on the live bundle with the current prompt, scored with the workflow's [scoring rules](api.md) (judge rules included). Cases that do not score 1 become the evidence, together with recent failed runs.
3. Asks the model (gateway) for a better full prompt. The proposal is refused when the model returns the same text or drops a `{{placeholder}}` the box fills in.
4. Replays every test case again with the new text (replay changes only that prompt; outside calls are answered from the recording, nothing is written).
5. Stores the proposal with both mean scores, the **score difference** and a per-case table. For a field scored by a judge with questions it also compares each old text with the new one (two calls per case).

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
