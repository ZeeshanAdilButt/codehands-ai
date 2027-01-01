# The Operate screens

The screens where a business owner watches and steers the running system: Runs, Review queue, Tests, Deployments, Schedules, Alerts, Cost, Judges, Prompt proposals, Models, Memory and Blueprints. Each answers one question first, uses plain words, and handles loading (placeholder lines), nothing to show (an empty state that says what the place is and what to do), failure (the reason and Try again), long values, a phone width (rows become stacked cards, or a table says it scrolls sideways) and the keyboard. State is never only a colour: statuses carry an icon and a word.

Code: `apps/console/web/src/screens/*.tsx` (one file per screen; `Ops.tsx` and `Admin.tsx` only re-export names the app imports), shared pieces in `operate-ui.tsx` (money, durations, status, filters in the address, confirmations, charts, field-by-field comparisons) and styles in `operate.css` (tokens only). They sit on the shared design system (`ui.tsx`: Dialog, DataTable, Chip, SegmentedControl, EmptyState, InlineError, Tabs).

## Runs

Question: what happened, and what needs me? `GET /v1/run-list` returns one page plus counts per status, the choices each filter offers, the total cost of the match and failures grouped by cause.

- Status tabs with counts (All, Needs you, Failed, Running, Finished, Cancelled); filters for workflow, what started it, customer, date range (or between two dates), search (run id, customer, workflow, error text) and order (newest, oldest, most expensive, slowest). Replays and reruns are hidden unless asked for.
- Saved views: four built in (needs attention, failed in the last day, most expensive this week, slowest) and your own (kept in this browser). Every filter lives in the address, so a view or a search can be linked.
- Columns: status, run, workflow, customer, started by, started, duration, cost, and where it stopped (the box, and the reason for a failure or "waiting for a person for 6 h"). A waiting run shows the time its boxes ran, not the time it waited.
- "Why runs failed": failures grouped by cause with ids and numbers ignored ("order 12 not found" and "order 98 not found" are one cause), the box, share, last seen and example runs.
- Live: refreshes every 5 seconds while the page is open (switch it off with Live: on), new rows are marked.

### Run detail

Two questions, one view: a shop owner asks what came in, what came out and why it stopped; an engineer asks where the time and the money went and what exactly was sent to the model.

- **Top:** the subject of the email or the name of the file, status, cancel, save as a test case, and one main action: Test a change, or Answer when the run waits for a person. One quiet line: workflow, customer, what started it and when, time worked, time waited (apart from the work), cost. The ids of the run and its version are under Details. A failed run says at which step, after how many tries and why.
- **The pipeline, always in view:** the steps that ran, where the run stands and why ("Waiting for a person"), and what comes next with the answer that leads there. The rule is `runPath` in `run-path.ts`, the drawing `PipelineStrip.tsx`, the same as in Review. A step inside a for-each stands once with its count ("1 of 4 failed"). A click opens the step below; a second click, or "The whole run", goes back. The steps that did not run and do not come next are a number that opens.
- **Steps:** what is open, over the full width. A failed run opens at the step that failed, any other at the whole run. The address keeps it: `?box=read&visit=2&tab=model`, or `?span=` for any other row (with `&step=` when it was opened from a step inside a for-each), and `?view=time` or `?view=flow` for the other tabs.
  - The whole run: an open question first, then the email as an email (`Original.tsx`, shared with Review) beside the result. The result is what a model read or wrote and what the last step gave (`gaveOf`), not every step. Below: who decided what, the comparison with the original when it is a replay, and "Was this run good?" (`RunMark.tsx`): Good, Bad or Cannot tell, saved with the first press, then a reason and a note. A finished step of a model asks the same about that step. What others said shows after your own mark.
  - A box: Data (input and output), Changes, Model, Calls and Log (everything written down about it). Input and output stand side by side, and under each other when one of them holds a table or a long text. The reason of a failure is said once: tries that failed in the same way are counted ("3 tries, same error"), others are listed.
  - An item that failed in a run that finished says why the run went on: the box is set to be skipped when it fails (`on_fail: skip`), and the steps after it got no result for this item.
  - Model reads as a conversation: system, prompt, customer text, memories, answer. Data inside a prompt is shown as fields or a table; Exact text shows every character that was sent. The customer text is the one this run used, also after it was changed. Its version is named.
  - A person's answer: who, when, after how long, the comment and each correction as was and is. Only here is a removed text red. Changes is neutral: an input that a box did not pass on is not an error.
- **Time and cost:** the list of all steps with the chosen one beside it. Every step in order under its name, with the id of the box beside it when the name says something else, its time and cost, and a thin line that shows when it ran (`GET /v1/runs/:id/trace`). A box opens into its tries and calls. A for-each is one row that opens into its items ("1 of 4 failed"). The slowest path is the dark line, waiting is striped, and a wait much longer than the work is drawn short (the line of the whole run says how long it was). Show only problems, models or waits; open or fold all; zoom. Arrow keys move, right opens, left folds, Home and End jump. A very long run loads 1,500 steps (everything that failed and the slowest path are among them) and says so; opening a step loads what is inside it, and a row says when a list has more.
- **Test a change** opens the run in the tab Try and change of its workflow, on the step that is open.
- **Made from it** (when there are any) lists the runs made from this one.
- **Flow** is the workflow picture with the status of each box.

Readable values (`Readable.tsx`, the rules in `readable-value.ts`): fields with a label and a value, a table for a list of like things, text with its line breaks, dates, money and links as such, long text folded, a hidden value named ("email address hidden"). JSON and Copy are one click away, and larger data has a search. A date like 01/02/2026 stays as it is written, because it means two different days. The review queue uses the same component. A document opens in place (PDF, pictures, plain text) or is saved. It is the original, with the values the page hides, so each opening is in the audit log.

Order of the fields: the database sorts the keys of a stored value by their length, so the order is taken from the contract of the box (`fields` of `GET /v1/workflows/:name/graph`). A field no contract names is placed by its name: what identifies the thing first (subject, number, from), amounts, dates and yes or no last. Short values come first, then documents, tables, long texts and nested groups. JSON shows the value as it is stored.

### Building on the span tree

Anything that needs the time, cost or shape of a run reads the same tree the run page shows. Do not add up `events` or `node_runs` again.

| Need | Call | Gives |
|---|---|---|
| One run, over HTTP | `GET /v1/runs/:id/trace` | `{ root, totals, shown, now, callsLeftOut, purged }`, at most 1,500 spans |
| One run, on the server | `services.runs.trace(tenant, runId)` | the same |
| Every span of a run, nothing cut (an export) | `const input = await traceInput(db, runId)` (`packages/services/src/run-trace.ts`), then `buildTrace(input)` (`packages/core/src/trace.ts`) | the root `Span`; `traceInput` is undefined for a run of another workspace when `db` is `root.forTenant(tenant)` |
| The numbers of a run | `traceTotals(root)`, on the whole tree and before `cutTrace` | `spans`, `boxes`, `failed`, `retries`, `modelCalls`, `calls`, `waitMs`, `personMs`, `workMs` |

`buildTrace` and `traceTotals` are pure: no database, no clock (`input.now` is the time an open span is measured to).

**A span:** `id` (the same each time the tree is built: `box:read:1`, `item:lines:1:3`, `call:57`; unique in its run only, so an export joins it with the run id), `kind`, `name`, `start`, `end` (null while it goes on), `state` (`ok`, `failed`, `running`, `waiting`, `cancelled`), `error`, `children`. A box also has `node`, `visit`, `attempt` (its tries so far) and `exit`; an item its place `item`, from 0; a for-each `count`; an answer of a person `by`, `decision` and `reviewId`.

**Kinds:** `run` > `box` or `loop` > `item` > `box` > `try` > `model`, `tool`, `database`, `http`. `person`, `pause` (until the next try) and `queue` (no free worker) are waits.

**Numbers on every span:** `ms`, and of that `waitMs` and `workMs`; `costUsd`, `tokensIn`, `tokensOut` and the `model`. A parent's cost already holds that of its children: add up one level, never the whole tree. `slowest` marks the slowest path. `replayed` was answered from the record of another run: it cost nothing now, and `recordedMs` is how long it took then.

**Take care:** the tree has no prompts, inputs or outputs. It does have error texts (hidden values are markers in them) and in `by` who answered a review, so decide about both before anything leaves the server. `traceInput` reads one run with six or seven queries, and of a run with more than 20,000 calls only the newest (`leftOut` says how many are missing). That is right for a run page or an export after a run, and too much for a list of hundreds: a screen over many runs should group `runs` and `node_runs` in SQL (`cost_usd`, `ms`, `status`, `model`) and link each row to its run. `node_runs.ms` of a box that asked a person holds the wait as well; only the tree tells the two apart.

**In the console:** `apps/console/web/src/waterfall.ts` has the types and the plain functions for rows and bars, `screens/RunWaterfall.tsx` draws them, and `Readable` shows any recorded value. Link to a step with `#/runs/<id>?box=read&visit=2&tab=model`, or `?span=<span id>`.

## Review queue

Question: what does a person need to decide? `GET /v1/reviews` carries the question, the data to check, the run's own input (the email or document), who it is for and what started it.

Queue on the left (oldest first or by workflow, overdue marked), each row with the subject or file name and the sender. On the right, from top to bottom:

1. **Where it stands.** The pipeline on one line (`PipelineStrip.tsx`): the steps that ran and which way they went, the step that asks, and what each answer leads to. A step that ran opens what it got and gave. `GET /v1/reviews/:id` gives it as `path`, with names and states only, because the people who answer may not be allowed to open the run. A workflow branches, so there is no "step 4 of 6".
2. **The original**, with every value of the result marked where it is written. Pointing at a field lights up its place and the other way round. The rules are in `review-fields.ts`: words as they are written, numbers however they are written (2210.4 is found in "2,210.40"), and nothing is guessed. A number or code that is nowhere in the original is said to be so; one that a step without a prompt looked up or worked out is called that instead.
3. **The result**, every field open for change, a list of like things as a table. A table with more than four columns gets the whole width, and a row that does not belong can be taken out (Undo brings it back until the answer is sent). Confidence is shown when the step reports it (a `confidence` number for the whole item, or a map per field; a `missing` list marks absent fields). Fields that are the same in the original are folded as passed on. Where more than one person approves, nobody can change the values.

Approve (`A`), first field (`E`), Reject (`R`, a reason is required, quick reasons offered); `J` and `K` move and `Esc` in a field undoes it. **A correction is negative feedback**: the step that gave the value (`madeBy`: a step that only hands on a value from an earlier step is passed over) is named and outlined, and the corrected output is kept in `feedback` as what it should have given. A rejection by itself is not, since a duplicate is read well and still rejected: a tick box says that the reading was wrong, and marks that step of the run as failed (`PUT /v1/runs/:id/human-label`). Both are what "Learn from these" under Quality works with.

The target answer time is the "review waits too long" alert rule (24 hours by default). There is no approve all: each answer is for the item on screen, and a half second pause after an item opens stops a key meant for the last one answering this one.

The Answered tab (`GET /v1/reviews/history`) shows decision, who, how long it waited, the reason, each corrected value beside what the workflow said, and whether the correction was reused. A corrected run opens in the Playground to try a better prompt; a correction can be made a memory, and once that memory is approved its uses are counted.

## Tests

`GET /v1/workflows/:name/test-matrix` returns the cases (input, expected result), the newest deployments with labels and score, and the newest result of each case on each deployment. A case passes when every field it expects is reproduced, or meets the scoring rule set for that field.

Scoring rules (a button above the cases) sets, per field and for the whole workflow: ignore it, a number within a tolerance, the same text ignoring case and spaces, text that contains the expected words, a list in any order, or ask an existing judge about a free-text field. Saving a change removes the earlier results, so the deployments are scored again. Why it failed shows the reason for each missed field. The rules and the routes are described in [api.md](api.md).

The screen is one grid: a row per case, a column per version with its pass rate, live first. A failed cell opens why it failed (the fields that differ, expected against produced) under its row. Run now scores a version (confirmation with an estimate; a real model costs what it costs). Add a case from a real run in one click lists recent finished runs.

Cases can also be written by hand (Add a case), imported from a CSV or JSON file (all rows or none, with the reason for each bad row) and exported. Edit changes the name, the expected output and the tags; Delete asks first. A case with no recorded run is labelled No recording, and shows Cannot be checked when the version needs an outside answer or a person to run it (see api.md).

## Deployments

The labels as a flow: Draft, Staging, Live, and the previous live (the target of Roll back), each with its deployment, age, test cases passing and what to do next. Moving to live checks the score gate (every case must be scored on the deployment, and it must pass at least as large a share of them as the live one): when it is not met, the confirmation says so and needs an explicit tick. Every move and roll back has a confirmation that states the exact effect (new runs follow the label, started runs finish where they started, nothing is deleted). Only the agency owner can put live or roll back. What changed compares two deployments: prompt wording as a line comparison, model and box settings, boxes, arrows and the code reference. All deployments and History (including rollbacks) follow.

## Schedules

Question: what starts on a timer? The head says which one runs next. A table with plain timing ("Every weekday at 08:00") for cron and intervals, next and last run, the rule for times missed while the server was off (run once, skip, catch up) and the customer; Pause, Resume and Remove (behind a confirmation) on each row. "Add a schedule" opens the form: presets (every 15 minutes, hourly, daily, weekdays, a cron line, every N seconds) and a look at the next five runs. Runs a schedule starts have the trigger `schedule`, so Runs can filter them.

## Customers

Who writes to the client. The list shows each customer with how they are recognised, their runs, success and cost of the last 30 days. Names that only runs or prompt texts know are listed below it and can be added as a customer.

One customer: their prompts (which version is live, which is a draft), recent runs, how we recognise them, their values (`{{customer.tone}}` in a prompt) and the workflow they use instead of the normal one. Rules look at the mail address, the mail domain (the exact domain, not the ones below it), a field in the data or a header of a webhook (other ways in have no headers to look at). A rule that another customer already has is refused. When the rules of two customers fit one message, the run has no customer. Try a message takes a pasted email or JSON and says whose it is; nothing is saved. An archived customer is no longer recognised; runs, texts and values stay.

A From address can be forged. Use a rule to choose a tone or a workflow, not to give somebody access.

## Prompts

On the left are the workflows, each with its steps that ask a model, in the order they run. A step shows its model and the version in use. When one prompt serves several steps, the screen names the others that a change reaches. Prompts that no deployed workflow uses are listed last. On the right is the text for everyone or for one customer, beside what the model sees. In that view each part is marked with where it comes from: the prompt, the text for the customer, memory. Values are marked inside the text and a missing one stands out. The screen also names the customers without a value for a name the prompt uses: their live runs stop at the box, unless the prompt says what to use instead, as in `{{customer.tone|friendly}}`. A run that stopped does not go on by itself: give the customer the value and have the message sent again. A rerun shows what would come out, but is a try-out. A text saved before this was so goes on as it did, and the screen says so. Places the box fills in, like `{{subject}}`, stay as they are.

A text for a customer is added to the prompt or used instead of it. Saving makes a draft; a live one is in use from the next run on, without a deploy. A run keeps the version it started with, over a pause and in a replay. A new version of the text for everyone is used once the workflow is deployed again. Versions compares an earlier version with the live one and makes it live again; Numbers shows what each version did in live runs, and the same by customer.

## Data

On the left are the systems the workspace is connected to, each with its tables; on the right the rows of one table, with the steps that write and read it. What the rows are depends on the system, and the screen says which it is:

- **Practice database** (a stand-in inside this app): the table itself, read only.
- **Your own tables** (`tables.yaml`): the table itself, live and staging.
- **Every other system**, a practice web service or a real one: what the runs of this workspace wrote there, from their own record, each row with its run. A real system is never asked, and rows it already had are not shown.

Values the run page hides, such as email addresses, are hidden here too.

Which step used which table is read from the recorded calls of the latest runs: the tables a SQL statement names, or the last part of a web address (`POST /orders` is a write to `orders`). It reads the common forms of SQL; a second table after a comma is left out. The numbers of the practice order system start again at SO-1001 when the app restarts, so an order is known by its number and its run.

## Alerts

Three parts. "What happened": what fired (new or all, mark as seen, links to the runs and versions); a delivery that failed is shown under the alert. "What is being watched": the rules in words, with Change limits, Turn off and remove for the owner. "Add a rule" opens a form with a number field per type, an email, a Slack tick (once a webhook is saved), and for success and time rules an opt in to roll live back.

"When a run waits for a person" says in one line who is told, and opens its form on request (owner only): email addresses and a Slack webhook, a test button with the result per recipient, and the notices that did not arrive. The link in a message (`#/review/<id>?workspace=<id>`) opens that review after sign-in; an answered one says it is not waiting any more.

## Cost

The head says what was spent, for how many runs. Below: spend per day (a text table for screen readers), by workflow and customer, "Limits and budgets", then by step, by model and the runs that cost most. Filters for period, workflow and customer. The daily limit stops runs; a budget only warns. Each shows the amount used against its maximum (within, close, over); the owner sets both, for the workspace, a workflow or a customer, in a dialog.

## Judges

The list has one line per judge: what it reads and whether it can be relied on, in words. "Add a judge" starts from a ready checklist (lesson, customer reply, report, summary), an empty list or one question with your own prompt. The ready lists are in `judge-lists.ts`; they are starting points that nobody has measured.

A judge has a page with four tabs:

- **Questions**: what it asks, which ones must be met and which only warn, and below it the versions. Look at a version, try it, compare it with the one in use on the marked runs, use it, or go back to it. A change is a draft until somebody uses it. When a version drops a question that was the only one to catch a bad run, the screen names the runs and asks for a reason.
- **Try it**: one run, every question with its answer, the reason and the quoted words, which are also marked in the text. Nothing is asked before the button is pressed, and the button says which model.
- **Agreement**: how often the judge and people said the same and on how many runs, good and bad runs apart, how far people agree with each other, and the runs where the judge and people differ. What each question did and the two statistics (kappa, alpha) are under "More about this check".
- **Compare**: two outputs for the same input, read in both orders. Only a win in both counts.

**Mark runs** shows one run after the other with the text beside the question. What the judge and other people said comes after the mark, so that it is not steered by them.

How much a judge can be relied on is worked out in `judge-words.ts`. "Agrees with people" needs enough marked runs that the share it has to reach is unlikely to be luck (a risk of 1 in 10), and at least three bad ones among them. Until then it says "Too few marks" and how many more it takes. It says something about runs like the marked ones, and nothing about others.

## Prompt proposals

Request a proposal (workflow, prompt, model; shows how many test cases will be replayed and warns about a real model), then each proposal shows now against proposed with the score difference and the number of cases, the wording as a line comparison and a case by case table. Approve and reject have confirmations; approval saves a version labelled proposed and never moves a label.

## Models

Model, kind (stand-in or real and billed), prices per million tokens, fallback, last 30 days of use and an on or off switch; add or change a model below.

## Feedback

The Corrections tab of Quality. Question: what can the system learn from what people found? "Learn from these" lists, per step, the review corrections and runs marked wrong that no note was made from yet (`GET /v1/memory-suggestions`), each with a link to its run. "Suggest a note" asks which model writes it, says what it is sent and warns about a real model; the note then waits under Memory for approval. "What people changed" lists every correction and whether it was used later. See [quality.md](quality.md).

## Memory

Notes that go into prompts. The head says how many are in use and how many wait for approval. One line per note: where it applies (everywhere, a workflow, a step, a customer), its source (what it was learned from, a correction on a run, or by hand, and who), who approved it and how often it was used. Status, search, where it applies, and grouping by workflow. Approve, Reject and Forget (the note stays in the audit log) all confirm; the menu of a line uses the note in more places. "Add a note" opens the form. `GET /v1/memories` accepts `status`, `scope` and `q`.

## Playground

The first tab of every workflow, **Try and change** (`#/workflow/<name>?tab=try&run=&step=`). An old `#/playground?workflow=` link opens it too. Runs, a run and a prompt each have a button that leads here.

- **The first draft** is made when a workflow without a version is opened, so its prompts can be read and changed before anything ran.
- **The steps** stand in one line at the top. The ones with a prompt or a model open here; the others only show where they stand. "Add or change steps" opens the picture.
- **Try it with** a sample, an earlier run, or what you type: a workflow without samples shows the fields its trigger takes. Values the run page hides stay hidden here; the server puts the real ones back where they were left alone, and refuses a value that was never kept.
- **Workflow version** is what a run uses. **Prompt version** is which text one step uses in it.
- **Prompt and model:** per step, with the saved versions of the prompt to pick from and the difference with the one in use. A prompt that other workflows use too names them. Changes to several steps go into one run.
- **Run** (Ctrl+Enter) makes a test run on the test systems. The line under the input says who answers and whether it costs anything. A real test system is only called after a yes. A run can also be tried with the outside systems answered from its record; a step that then asks for something new stops there.
- **Result:** every step with its answer, beside the run before it. The steps that gave another answer are open. Earlier tries can be compared, or taken as the next start.
- **Save as a new version** makes a version of each changed prompt and puts a new version of the workflow on draft. **Make live** shows once a try of the saved version did not fail. It is for the owner, says how many test cases pass, and is undone on Deployments.

**Practice answers** also work for a workflow that nobody prepared: a prompt they do not know gets a made-up answer in the shape the step asks for, always the same one.

**Prompts of its own:** when Ask AI writes a new workflow and a prompt it needs is already used by another one, the new workflow gets a copy under its own name (`second-shop.draft-reply.main`), so a change in one does not reach the other. Workflows written before this keep sharing, and the page says which ones do.

**The draft is older than your files.** A run takes the draft, not the files. When the files hold changes the draft does not have, such as after Ask AI wrote the workflow again, Try and change and Run a test name those files and offer Deploy as draft. A prompt or a model that was saved on screen is newer in the draft, so it is not named; a model chosen on screen is mentioned, because deploying from the files takes the model of the files again.

What is tried is kept in the run (`meta.try`), so trying leaves no version behind. A live run never uses it. A model that was saved here is not written into the files of a workflow: the next deploy from the files takes the old one again, and the screen says so.

## Blueprints

Search in plain words, kind of business and system filters, a card per blueprint with the problem it solves, the systems it needs, who it asks and how many sample cases test it, See how it works (boxes, the questions Ask AI will ask, the workflow file) and Start Ask AI from this.

## Server changes behind the screens

`GET /v1/run-list`, `GET /v1/reviews/history`, `GET /v1/workflows/:name/test-matrix`, `POST /api/runs/:id/rerun-box/estimate`; `GET /v1/runs/:id` also returns the prompt texts and the replays; `GET /v1/reviews` carries the run input; memories carry source and approval; deployment history carries the kind of move; runs started by a schedule are recorded with the trigger `schedule` (they were recorded as `api`). Tests: `tests/operate-api.test.ts`, the estimate test in `apps/console/test/workbench.test.ts`.

## Checking them

`pnpm console:walk` opens every screen with `tools/walk-operate.ts` data (about 420 runs over 30 days with failures of several causes, 26 waiting reviews some overdue, answered reviews, cases scored on four deployments, judges, proposals, budgets, schedules, alerts, 40 memories) at 1280 and 375 wide, light and dark, and `tools/console-walk-operate.ts` clicks through filters, tabs, J and K, change and reject, confirmations and what must close with Esc. It fails on a console error, a failed request, sideways scrolling, a control with no name or a spinner that never stops.
