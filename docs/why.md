# Why every part of an agentic AI system exists

This guide explains the techniques inside Code Hands AI in plain words, and why each one matters. It does not assume you know AI. For every technique it answers four questions:

1. What goes wrong without it?
2. What is the idea?
3. How does Code Hands AI do it, and where can you see it?
4. What are its limits?

If you want the full map of the code, read [architecture.md](../architecture.md) after this. If you only want to run something, start with the [README](../README.md).

## Contents

- [The story we keep using](#the-story-we-keep-using)
- [The ideas on one page](#the-ideas-on-one-page)
- [1. Fix the path, let the model work inside the boxes](#1-fix-the-path-let-the-model-work-inside-the-boxes)
- [2. Contracts: say exactly what goes in and what comes out](#2-contracts-say-exactly-what-goes-in-and-what-comes-out)
- [3. The harness: one safe wrapper around every box](#3-the-harness-one-safe-wrapper-around-every-box)
- [4. People at the risky points](#4-people-at-the-risky-points)
- [5. Record everything](#5-record-everything)
- [6. Replay: change one thing without touching the real world](#6-replay-change-one-thing-without-touching-the-real-world)
- [7. Tests and judges: know if a change made things better](#7-tests-and-judges-know-if-a-change-made-things-better)
- [8. Prompts are data with versions](#8-prompts-are-data-with-versions)
- [9. Bundles and labels: ship, and undo](#9-bundles-and-labels-ship-and-undo)
- [10. Many models, one gateway, a budget](#10-many-models-one-gateway-a-budget)
- [11. Memory that a person approves](#11-memory-that-a-person-approves)
- [12. Tools, connections and secrets: least power](#12-tools-connections-and-secrets-least-power)
- [13. Monitoring that tells you before the client does](#13-monitoring-that-tells-you-before-the-client-does)
- [14. AI that builds is not AI that runs](#14-ai-that-builds-is-not-ai-that-runs)
- [15. Long tasks: save your place](#15-long-tasks-save-your-place)
- [How the ideas fit together](#how-the-ideas-fit-together)
- [If you remove one idea](#if-you-remove-one-idea)
- [What is not built yet](#what-is-not-built-yet)

## The story we keep using

A supplier emails a purchase order as a PDF. A company wants software to read it, find the products and the customer in its ERP (the system that holds orders and stock), and create the order. This is the first workflow Code Hands AI ships (`blueprints/order-intake`).

Getting a model to read one PDF is a ten-minute demo. Running this for a real company, every day, is a different job. Here is what goes wrong in real life:

| Day | What happens | The question you must be able to answer |
| --- | --- | --- |
| Monday | The model reads "12 boxes" as `12` in one email and `"twelve"` in the next. The ERP call crashes | How do we make the model's answer fit what the next step needs? |
| Tuesday | A PDF is a scan of a handwritten note. The model invents a product code that looks real | Who looks at the risky ones before an order is created? |
| Wednesday | The server restarts halfway through an order. On restart, it creates the order twice | Can a step be repeated safely? |
| Thursday | Someone improves the prompt. Orders from one big customer get worse. Nobody notices for a week | How do we know a change helped, before it reaches customers? |
| Friday | The client asks: "Why did it reject my order from last Tuesday, and what did that cost?" | Can we show exactly what happened, and the cost? |
| Next month | A cheaper model is released. Is it good enough? | Can we try it on real past orders without touching the real world? |

Every technique below exists to answer one of these questions. None of them is clever for its own sake. They are what you end up building anyway after the first bad week, so Code Hands AI builds them once, in one place, for every client.

## The ideas on one page

| # | Idea | Plain meaning | The Monday to Friday problem it solves | Where in Code Hands AI |
| --- | --- | --- | --- | --- |
| 1 | Fixed path | The steps and arrows are a file. The model works inside a step, it does not choose the steps | "The AI did something we did not expect" | `workflow.yaml`, `packages/core/src/ir.ts` |
| 2 | Contracts | Every step says exactly what it takes in and gives out | Monday: wrong shapes | `packages/core/src/component.ts` |
| 3 | Harness | One wrapper checks, times, retries and records every step | Monday, Wednesday | `packages/runtime/src/harness.ts` |
| 4 | Humans in the loop | The run pauses and asks a person at risky points | Tuesday | review boxes, `policy.ts` |
| 5 | Record everything | An append-only log of every step and every outside call | Friday | the `events` table |
| 6 | Replay | Run the past again with one change, outside calls answered from the record | Next month | `RunEngine.replay` |
| 7 | Tests and judges | Mark good runs as test cases, score every change | Thursday | `packages/quality` |
| 8 | Prompts as data | Every edit is a new version, a label says which is live | Thursday | `prompts` tables |
| 9 | Bundles and labels | A deployment is frozen. Going live is moving a label. Undo is moving it back | Thursday | `bundles`, `labels` |
| 10 | Model gateway and budgets | Many models behind one door, with prices and limits | Friday, next month | `ModelGateway`, `budgets.ts` |
| 11 | Approved memory | The system learns, but only what a person approves | Thursday | `memories` table |
| 12 | Least power | A step can only touch the tools and connections it declares | Tuesday | `ctx.connections`, the vault |
| 13 | Monitoring | Rollups, alerts and failure clusters | Thursday, Friday | `packages/quality/src/alerts.ts` |
| 14 | Build is not run | The AI that writes code is separate from the AI inside a run | all days | `packages/builder`, `packages/ai-providers` |
| 15 | Save your place | Long tasks checkpoint after every step | restarts | `agents/long-run` |

---

## 1. Fix the path, let the model work inside the boxes

**The problem.** The popular picture of an "AI agent" is a model in a loop: it looks at the goal, picks a tool, looks at the result, picks another tool, until it decides it is done. That is exciting in a demo and hard to run a business on. Each run takes a different path. You cannot tell the client in advance what it will do. When it goes wrong you cannot say where. A model that is right 95 percent of the time at each of ten decisions is right only about 60 percent of the time overall (0.95 to the power of 10).

**The idea.** Split the work into two kinds:

- *Things that are the same every time* (read the email, check the total, create the order) are a fixed path.
- *Things that need judgement* (what kind of email is this, what does this messy PDF say) are done by a model, inside one step, with a narrow job.

So the path is data you can read, draw and test, and the model is a worker inside a step. Think of a factory line: the line is fixed, the workers at each station are skilled.

**In Code Hands AI.** The path is `workflow.yaml`: boxes, arrows, and where each box gets its input. The same file is drawn on the canvas, checked by the compiler and turned into a LangGraph graph. The model can never edit it while a run is happening. Arrows can branch (`safe.yes -> create`, `safe.no -> desk`), loop back, or repeat for each attachment (`flow/for-each`).

There are ten kinds of box: `trigger`, `agent`, `long-agent`, `route`, `decision`, `for-each`, `wait`, `code`, `review` and `action`. An `agent` box calls a model once, for one job. Only the `long-agent` kind plans and chooses its own steps (see [15](#15-long-tasks-save-your-place)).

A useful way to think about it is a dial:

| Dial position | Who chooses the next step | When to use it |
| --- | --- | --- |
| Fixed path | The file | Most business work. This is the default |
| Route or decision box | A model or a rule picks one of a few named exits you wrote | The path branches, but the options are known |
| Long-running agent | The agent plans and chooses, with a budget | The work really is open-ended |

**See it.** Open the Workflows screen, pick a workflow, and look at the canvas. Or read `blueprints/order-intake/workflow.yaml`: about forty lines tell the whole story.

**Limits.** Fixed paths are less flexible. If your problem has no stable path, this is the wrong tool for that part. Parallel fan-out was proven in a spike but is not used: a for-each runs one item at a time.

---

## 2. Contracts: say exactly what goes in and what comes out

**The problem.** Models answer in text. Software needs a shape: a number, a list, a field that is either `"order"` or `"inquiry"`. Without a check, a wrong shape travels quietly down the line until something far away breaks, and by then you cannot tell which step caused it. This is Monday.

**The idea.** Every step has a *contract*: a description of the input it accepts, the output it returns, and the settings it takes. Check the contract at the door of every step. A bad answer is caught at the step that produced it, with a clear complaint, not three steps later.

An everyday comparison is a form with required fields. A form that says "date of birth, day/month/year, numbers only" gets cleaner data than a blank page.

**In Code Hands AI.** A component (`defineComponent`, `packages/core/src/component.ts`) has a Zod schema for `config`, `input` and `output`, plus named exits (`ports`). The compiler also type-checks the arrows: the `in:` mapping of every box is checked against the contract of the box it feeds, before anything runs. The compiler reports every problem at once, for example an unknown box, an arrow to a box that does not exist, or a number wired into a text field.

Contracts also let different people work on different boxes. A new box is "done" when it fits its contract and passes its cases.

**See it.** Edit a mapping in `workflow.yaml` so a text field feeds a number, then run `pnpm test` or press Check in the console. You get a message that names the box.

**Limits.** A contract checks shape, not truth. `{ "product": "X-100" }` passes even if X-100 does not exist. Truth checks are separate boxes (for example `code/verify-erp`) and decisions (`decisions/checks`).

---

## 3. The harness: one safe wrapper around every box

**The problem.** Every box needs the same boring safety: check the input, time out if it hangs, try again when the model gives a bad answer, record what happened, count the cost. If each author writes that by hand, some will forget, and the forgotten ones fail at 3 a.m.

**The idea.** Write the safety once, and put every box inside it. The author of a box writes only the useful part.

**In Code Hands AI.** `Harness.runBox` (`packages/runtime/src/harness.ts`) wraps every call in nine steps: resolve the box and its settings, announce it started, check the input contract, check policy, build the box's context (`ctx`), run it with a timeout, check the output contract, retry with feedback, record the result.

Two details are worth understanding.

**Retry with feedback.** When a box fails the output check, the harness runs it again and passes in the exact complaint (`ctx.feedback`). The component adds it to the prompt: "your last answer was missing the field `quantity`". This is much better than a blind retry, because the model now knows what to fix. Defaults: agents get 2 tries, other boxes 1, each box can change `tries`, `timeout` (120 seconds) and `on_fail` (`stop` or `skip`).

**Two kinds of retry, which must not be confused.**

| | Box retry | Step retry |
| --- | --- | --- |
| Who | The harness, inside one step | The queue and worker, around the whole step |
| For | A wrong shape, or the box threw an error | The process crashed, the database hiccuped |
| Passes feedback | Yes | No |

Step retries are only safe because of **idempotency**: doing the same thing twice has the same effect as doing it once. Every box gets a key made from the run, the box and the visit (`ctx.idempotencyKey`). An action that creates an order passes that key to the ERP, so a repeat after a crash finds the order already made. This fixes Wednesday. Events and review rows carry keys too, so a repeated write is stored once.

**See it.** In a run, open a box and look at "attempts". Retries show up as `node.retried` events.

**Limits.** The key is a convention that actions must follow. The blueprints follow it, code does not force it. A box that times out is not actually cancelled: its work keeps going in the background and can still record calls (known issue N-03 in [review.md](review.md)).

---

## 4. People at the risky points

**The problem.** Models are confident when they are wrong. For low-risk steps that is fine. For "create an order worth 40,000" it is not, and an auditor will ask who approved it. This is Tuesday.

**The idea.** Put a person in the path at the risky points, and make the pause cheap. A review step stops the run and asks a person, who may take days. While it waits, nothing holds memory or a connection. The person can approve, reject, or fix the data and approve.

Add rules that are not up to the model at all. For example: "an order over 10,000 always needs a person".

**In Code Hands AI.** A `reviews/person` box calls `ctx.askHuman`. The engine saves a checkpoint, marks the run `waiting`, and lets the worker go. When someone answers (in the console, or, where the owner allowed it, from a signed email link or a Slack button), a `resume` job continues the run exactly where it stopped. If two people answer at once, one wins. A review can have a deadline: a reminder at half of the time, once more with somebody else named, and then its own way on for "nobody answered". It can also ask for two different people. If the person corrects the data, the correction is stored as feedback, which later feeds the quality loop ([7](#7-tests-and-judges-know-if-a-change-made-things-better)).

Policy rules (`packages/services/src/policy.ts`) are simple on purpose: compare a number in an action's input (`gt`, `lt`, `equals`), then `block` the action or require review. The demo has one rule: orders over 10,000 need a person. An approval belongs to one thing: the Action has to get exactly the data the person approved, corrections included, for the same item of a for-each. A yes for the first order does not let the second one through, and neither does a yes for data that a later box changed.

There is no auto-approve anywhere. A review can be answered only by a person with a seat, a signed link, or an authenticated MCP client.

**See it.** Run `pnpm demo`: two orders pause for a person (an unknown product, and a total above the limit) and finish after the order desk answers. In the console, open Review, answer, and watch the run resume.

**Limits.** Answering outside the console is off until the owner turns it on. An email link lets whoever holds it answer as that person, without a password or second step, until it expires. WhatsApp is not available. Both channels were only tested against stand-ins.

---

## 5. Record everything

**The problem.** Friday: the client asks why an order was rejected last Tuesday, and what it cost. If all you have is the final result, you can only guess. Debugging an AI system by guessing is how teams lose weeks.

**The idea.** Write down every step and every outside call as it happens, in an append-only log: you only ever add lines, never edit them. Everything else (lists, dashboards, cost, alerts, replay) is built from that log. If the log is complete, any question about the past has an answer.

Think of a black box recorder on an aircraft, or the history in a bank account.

**In Code Hands AI.** The `events` table, written by `Recorder`, with 24 event types such as `run.started`, `node.finished`, `call.model`, `call.http`, `review.asked`, `budget.exceeded`. Every call to a model, tool, database or web API goes through the **call broker** (`packages/runtime/src/calls.ts`), which stores its name, input, output, time, tokens and cost. The prompt text and version used by each box are stored too, so "which prompt produced this?" always has an exact answer.

On top of the log: a live stream of a run (server-sent events), a run page with a timeline, per box input, output, prompt and calls, and a Cost screen.

**See it.** Runs > open a run > open a box > Input, Output, Prompt, Calls.

**Limits.** The log holds full inputs and outputs, which can contain customer data. Redaction per client is not built. An owner sets per workspace how long run data is kept (Data retention in the console); nothing is removed until they turn it on. There is no OpenTelemetry or external tracing; the run id is the correlation id inside Code Hands AI, and the server log lines carry it.

---

## 6. Replay: change one thing without touching the real world

**The problem.** Next month a cheaper model appears. Or you rewrite a prompt. You want to know what happens to the orders you already handled. Running them live again would email customers and create duplicate orders. Running them in a test environment needs a fake ERP, fake mail, and a lot of setup.

**The idea.** You already recorded every outside call. So to replay a run, run the same workflow on the same input, but answer outside calls from the recording instead of making them. Change one thing (a prompt, a model) and only the parts that depend on it really run. Nothing outside is touched.

It is like re-watching a recorded football match and asking "what if the referee had made a different call here?", without playing the match again.

**In Code Hands AI.** `RunEngine.replay` creates a new run in `replay` mode, linked to the original (`parent_run_id`). Boxes before the change answer from the record. A box whose prompt or model changed calls its model for real, and later boxes whose input changed do too. Actions never write outside in replay. Replay needs only the old run's events, so it works after old checkpoints are pruned. Replays are excluded from monitoring rollups so they never distort success rates.

In the console it is **Test a change** on a run. The tab Try and change shows the two results side by side, says who answers and whether it costs anything, and saves what is better as a version.

**See it.** `pnpm demo` has a replay step: one prompt changed, exactly one model call was made (the `read` box, about 0.0012 USD with the stand-in price list), and the route, tool and ERP calls were answered from the record at zero.

**Limits.** A replay shows what *would have happened with the same outside answers*. If your change would make the system ask the outside world a different question, that call is not in the recording and the run fails safely with a replay miss.

---

## 7. Tests and judges: know if a change made things better

**The problem.** Thursday. Prompt tuning feels like progress, and it often is not. A prompt that fixes today's failing example may break ten others. Teams that tune by feel go in circles.

**The idea.** Collect real examples where the answer is known to be right. After every change, score the system on all of them. This is a test set, and for AI systems it matters more than for ordinary software, because the same input can produce different outputs.

Some answers cannot be compared word for word ("write a polite reply"). For those, a second model can grade the first one, as a *judge*. But a judge is itself a model that can be wrong, so you check it against people's marks (calibration) before you trust it.

**In Code Hands AI** (`packages/quality`, `packages/services/src/testsets.ts`):

- **Test sets.** On a finished run that is not a replay, **Save as a test case** records its input, the recording and the expected output. A bundle is scored by replaying every case on it and comparing the output. A case passes at score 1, the bundle's score is the mean (`bundles.test_score`). The Tests screen shows pass rate per deployment and what each change fixed or broke.
- **Judges.** A judge is a model-graded pass or fail on one box, with its own versioned prompt. Calibration compares it to people's labels (from review answers and hand marks) and reports agreement, Cohen's kappa and a confusion table. Under 0.8 agreement it warns you.
- **Prompt proposals.** A model suggests a better prompt, replay scores the old and new prompt on every case, and a person approves or rejects. Approval only saves a version labelled `proposed`. It never goes live by itself.
- **Failure clusters.** Failed runs grouped by cause, with ids and numbers removed, so "order 4411 not found" and "order 9 not found" count as one problem.

The rule behind all of it: *a model may suggest, score and warn, but a person approves anything that changes what the system does.*

**See it.** `pnpm blueprints run` runs the test set of each of the five blueprints with stand-ins.

**Limits.** Scoring a changed model really calls that model, so it costs money. "Hardness" (how often a case fails across versions) is not built. The score gate before going live is advice in the console; the server enforces a minimum only if the caller sends `minScore`.

---

## 8. Prompts are data with versions

**The problem.** A prompt is the most important line of code in the system, and it is often the least controlled: a string inside a source file, edited in a hurry, changed in production, with no history. When quality drops you cannot tell which edit did it.

**The idea.** Treat a prompt like a document with a history: every edit is a new, immutable version; a *label* (`draft`, `staging`, `live`) says which version each stage uses; moving a label is a recorded action; every run records exactly which version it used.

**In Code Hands AI.** Tables `prompts`, `prompt_versions` and `prompt_labels` (`packages/services/src/prompts.ts`). When a box asks for a prompt, the text is built in a fixed order:

1. The base version. A bundle pins exact version ids, so a running deployment never changes under you. If a pinned version has gone missing the run fails, it never quietly uses another one.
2. The customer's own text, if this run is for a customer who has one: added after the prompt, or used instead of it.
3. Approved memories that apply ([11](#11-memory-that-a-person-approves)).
4. Placeholders filled in: the customer's values (`{{customer.tone}}`) in steps 1 and 2, then the box's own (`{{name}}`).

A customer's text has versions too, with one draft and one live. A run holds the versions and the values it started with until it ends, also while it waits for a person, and a replay uses the same ones.

Every `node.finished` event stores the final text, the template and every version id that went in. In the console, edit a prompt on the Workflows > box > Prompt tab, or on Prompts. Saving makes a new draft version, and Deploy as draft on the client folder puts it in a bundle. The same place shows the version history, compares any version with the draft, goes back to an older text (saved again as the newest version), holds the text per customer and shows what the model will see for one.

**See it.** Runs > a run > a box > Model shows what was sent, and Exact text every character of it. Deployments > What changed shows a line diff of prompts between two deployments.

**Files and screen.** Deploy as draft also reads `prompts/*.md` from the client folder. A file that did not change since it was last taken never replaces a screen edit. If both changed, the console shows the two texts and asks which to deploy.

**Limits.** A screen edit is not written back into the file. A customer's text is not part of a deployment: making it live reaches the next run at once. A customer is recognised by the caller's word or by a rule ([api.md](api.md#customers)); a From address can be forged, so a text must hold no secret of the customer.

---

## 9. Bundles and labels: ship, and undo

**The problem.** "Deploy" often means "overwrite what is running". Then a mistake is live for everyone, and undoing it means remembering what the old version was. Worse, a run that started before the change may finish half on the old prompt and half on the new.

**The idea.** A deployment is an immutable package, a *bundle*: the compiled workflow plus the exact prompt versions and per-box settings, frozen at that moment. Names like `draft`, `staging`, `live` and `canary` are *labels* that point at a bundle. Going live is moving a label. Rolling back is moving it back. A run stays on the bundle it started on.

Think of a train timetable: each timetable is printed and numbered; "this week's timetable" is just a pointer.

**In Code Hands AI.** `bundles` and labels (`POST /v1/workflows/:name/labels`). Only an agency owner can set `live`. A `canary` label can carry a share of live runs (`splitPercent`) so a new model sees 10 percent of traffic first, and monitoring compares bundles side by side. Alert rules can move `live` back on their own, but only if an owner switched that on for a named workflow. It is off by default.

**See it.** Deployments screen: bundles, labels, **What changed** between two bundles.

**Limits.** A bundle freezes the base prompt versions and settings. Customer layers and approved memories are read at run time, which is why they are recorded in each run. Fetch, pull, branches and pull requests from the console are not built.

---

## 10. Many models, one gateway, a budget

**The problem.** Three facts about models: they differ a lot in price (often 10 to 50 times), the best one changes every few months, and any provider can be slow or down. If model calls are scattered through the code, you cannot swap a model, you cannot see the bill, and one outage stops everything. A loop with a bug can also spend real money overnight.

**The idea.** One door for all model calls (a *gateway*). Behind it: a catalog of models with prices, per-box model choice, fallbacks, and limits.

Use the right model for each job. A cheap, fast model can sort emails into three kinds. Pay for a stronger one only where reading is hard.

**In Code Hands AI.**

- A box sets `config.model`. A bundle can override it per box. The gateway picks the provider from the model name (`fake...`, `claude...`, `gpt...`, `o1...`), and more providers can be added in code.
- The Models screen holds each model's price per million tokens, an enabled switch and a `fallback`. If a model is off, errors or times out, the next in the chain is tried.
- The gateway turns tokens into dollars with that price list and writes it on each `call.model` event, so cost is known per call, per box, per run, per customer and per day. Set the prices before you trust a dollar figure: a model with no price costs 0.
- Budgets: per run (cost, tokens, steps, seconds) and per workspace per day. The run budget is checked after every call, the daily budget before every model call. A breach fails the run with `budget.exceeded`. Cost budgets with warnings feed an alert.
- Compare models safely: try a run in the Playground with another model, score bundles that differ by model on your test set, or send a share of live traffic to a canary.

A worked example from `pnpm demo`: one clean order cost 0.00114 USD with the stand-in model and prices, and the one box that retried cost about twice the others. The point is not the dollar figure, it is that you can see which box costs what and what a retry costs. The scaling example in [architecture.md](../architecture.md#11-cost-analysis) shows how to turn it into a daily figure.

**See it.** The Cost screen, and Models.

**Limits.** Prompt caching for Claude calls only. No streaming or native tool-calling loop. No chunking of long inputs: a too-long input becomes a failed box. A new workspace has no budgets until the owner sets them. A run that uses your Claude Code or Codex plan counts toward the limit of that plan and shows $0 on your plan.

---

## 11. Memory that a person approves

**The problem.** Systems should get better with use: "this customer always writes the date as day/month". But a system that writes its own lessons into its own instructions will, sooner or later, learn something wrong, and then quietly repeat it forever.

**The idea.** Let the system *propose* what to remember, but use only what a person has approved, and show where each memory was used.

**In Code Hands AI.** The `memories` table has a scope (`global`, `workflow`, `node` or `customer`) and a status (`proposed`, `approved`, `rejected`, `retired`). Only approved memories enter a prompt, at most five per prompt, under the heading "Things to remember (approved by a person)". Each use writes a `memory.used` event, and the Memory screen shows how often each one was used.

A proposal can be written by hand, or suggested by a model from what people corrected in reviews and marked wrong (Feedback screen, [quality.md](quality.md) section 7).

**See it.** The Feedback and Memory screens, and `memory.used` in a run's events.

**Limits.** Nothing writes `memory.proposed` events yet (a proposal made from corrections is written to the audit log instead). The five-memory limit is a constructor option, not a setting.

---

## 12. Tools, connections and secrets: least power

**The problem.** An AI system touches real things: a customer database, the ERP, email. Two ways this goes wrong: a mistake or a trick (a "prompt injection" hidden in an email) makes a step do something it should never do, and a secret ends up in a log. This is also Tuesday.

**The idea.** Give every step the least power it needs, and keep secrets where steps cannot read them.

- A step lists the tools, connections and prompts it may use. Anything else is refused.
- A step never holds a secret. It asks for a *named connection* and the platform makes the call, and records it.
- Data for each client lives in its own walled area that the database itself enforces.

**In Code Hands AI.**

- A component declares `tools`, `connections` and `prompts` allow-lists. `ctx.tools.call` and `ctx.connections.*` refuse everything else.
- Connection rows hold only the name a secret is stored under, never the secret. Secrets go to an encrypted vault file (AES-256-GCM), and environment variables win over the vault. No API answer carries a secret, only whether it is set.
- SQL connections are read-only unless the row says otherwise, enforced by a text check plus a read-only transaction (not on SQL Server, see the limits below).
- Every tenant table has a `tenant_id` and a Postgres row-level security policy. The service's database handle switches to a restricted role for each request, so even a buggy query cannot read another client's rows.
- Every API route has an entry in the permission table; a route with no entry is refused, so a forgotten route is never open. Roles: agency owner, agency builder, client admin, client staff.
- Import rules (`pnpm lint:layers`) keep a component's source from importing another component, so boxes stay separate pieces with their own contracts.

**See it.** Connectors screen, and `tests/rls.test.ts` (checks every tenant table), `tests/auth-api.test.ts` (every route against every role).

**Limits, and they matter.** A client's own component code, which a model may have written, runs in a process of its own: under `pnpm start`, in the desktop app and on a server ([extending.md](extending.md)). That is also so for the code a deployment carries, and for a workflow imported from a file. That keeps it from the server's secrets and files, not from the network, so read the diff before you Accept. Recorded runs hide what they recognise, such as emails and keys, but patterns miss things, so treat the database as sensitive ([recording-privacy.md](recording-privacy.md)). SQL Server has no read-only transaction. Nobody has done an independent security review or penetration test. The full honest list is in [architecture.md](../architecture.md#honest-list-of-security-gaps-and-what-was-never-tested).

---

## 13. Monitoring that tells you before the client does

**The problem.** AI systems rarely crash. They quietly get worse: a provider changes a model, an input format drifts, a connection starts failing one time in five. If you find out from the client, you have already lost trust.

**The idea.** Measure the things that predict trouble, compare them to the previous version, and raise an alert early. Group failures by cause so you fix causes, not single runs.

**In Code Hands AI.**

- Hourly rollups per workflow, bundle and box: runs, ok, failed, retries, time, cost (live runs only).
- Alert rules, evaluated every 60 seconds in the local app: `success_drop` against the previous live bundle, `time_doubling`, `review_waiting` (a person has not answered for a day), `connection_failures`, and `budget`. Channels: the console, email, Slack. The same cause does not fire again for an hour.
- Optional automatic rollback, off by default.
- Failure clusters (see [7](#7-tests-and-judges-know-if-a-change-made-things-better)), and a client view that shows each client its own status, questions and costs, with no code or prompts.
- Health endpoints `/healthz` and `/readyz` for deployments.

**See it.** Alerts, Quality, and the Runs screen "Why runs failed".

**Limits.** The Docker stack does not run the schedules loop or the alert check by itself (the `api` and `worker` commands do not include them). There is no paging service.

---

## 14. AI that builds is not AI that runs

**The problem.** Code Hands AI uses AI in two completely different ways, and mixing them is dangerous. An AI that *writes code* needs to read and write files. An AI *inside a running workflow* must do one narrow job and nothing else. Different powers, different keys, different bills, different failure modes.

**The idea.** Keep them apart, and put people at the borders.

| | AI that builds | AI that runs |
| --- | --- | --- |
| Examples | Ask AI interview, Build it | Inside a box: read the order, classify the email |
| Which tools | Anthropic API key, Claude Code CLI or Codex CLI, picked each time under **Ask with** | The model gateway (Anthropic, OpenAI-compatible, or the built-in fake) |
| What it can touch | Files in a working copy | Nothing but its declared connections |
| Whose bill | The login you picked | The workflow's provider key |
| Recorded by Code Hands AI | Time only, not cost | Every call, with cost |

**In Code Hands AI.** The builder is built around "AI proposes, code and people decide":

1. **Ask AI** interviews you. The model returns one JSON object per turn (what it says, a patch to the spec, the checklist, questions). Code validates the patch and removes repeated questions.
2. **Write the workflow** is *not* AI. Fixed generators turn the saved spec into `workflow.yaml`, schemas, contracts, prompts, test cases and a README. Same spec, same files (golden-file tests).
3. **Build it** is the only step where an AI writes code, and only for boxes no library component covers. It works in a copy of the folder, with file tools only (no shell).
4. Checks run: changed files are listed, anything outside the requested box is flagged and refused, the type check runs, the new component's cases run.
5. You read the diff and press **Accept** or **Reject**. Nothing is committed, pushed or made live by itself.

Starting from a blueprint matters too: the closest of five ready-made workflows becomes the starting spec by plain text ranking, with no AI, so the canvas is already a working workflow and the AI fills the gaps instead of starting from nothing.

**See it.** Ask AI, then Write the workflow, then Build it. The scripted walk-through (`pnpm console:walk`) does this with stand-ins.

**Limits.** The "sandbox" is a copy of the folder plus the provider's own tool limits, not an operating-system sandbox. The checks run the new component in a process of its own, before you have read it (see [12](#12-tools-connections-and-secrets-least-power)). The real Claude Code and Codex CLIs were only checked for readiness, never run through the app by a test.

---

## 15. Long tasks: save your place

**The problem.** Some jobs take many steps and a long time: research a topic, change a codebase, reconcile a month of invoices. A model has a limited memory (its context window), a process can crash, and a loop with no limit can run forever.

**The idea.** Work like a careful person on a long task: write a plan, do one step, check it, write down where you are, repeat. After a crash or a context reset, a fresh worker reads the notes and carries on. Set limits so it stops cleanly.

**In Code Hands AI.** `agents/long-run` (`packages/components/src/long-run`):

- writes a plan, then works one step at a time with a check per step;
- writes a checkpoint file per finished step, a `progress.log` and a `HANDOFF.md` to object storage;
- can hand work to sub-agents with a fresh context, and compacts old progress so the context stays small;
- stops cleanly on budgets: turns, cost, tokens, seconds, or no progress.

Tested with scripted models (27 tests in `tests/long-run.test.ts`).

**See it.** [long-running.md](long-running.md).

**Limits.** Parallel steps and a screen for the plan and log are not built.

---

## How the ideas fit together

One run, start to finish. Each numbered idea shows up at the point it protects:

```mermaid
flowchart TB
  T["Trigger: webhook, schedule, API, person"] --> I["Ingress: dedupe key, so a repeat is one run (3)"]
  I --> B["Pick the bundle the label points at (9)"]
  B --> S["Run the path in workflow.yaml (1)"]
  S --> H["Harness around each box (3)"]
  H --> C["Check input contract (2)"]
  C --> M["Model call through the gateway, with budget (10)"]
  M --> O["Check output contract, retry with feedback (2, 3)"]
  O --> R{"Risky?"}
  R -->|yes| P["Pause and ask a person (4)"]
  R -->|no| A["Action through a declared connection (12)"]
  P --> A
  A --> E[("Event log records every step and call (5)")]
  H --> E
  E --> MON["Rollups, alerts, failure clusters (13)"]
  E --> RP["Replay, rerun, scoring on test cases (6, 7)"]
  RP --> PR["Prompt proposals, memories, judges (7, 8, 11)"]
  PR -->|a person approves| B
```

The loop on the right is the important part. Running produces records. Records power replay and scoring. Scoring finds better prompts, models and memories. A person approves, a new bundle is made, and the cycle starts again. A system without this loop only gets worse as the world changes. A system with it can get better, and you can prove it.

## If you remove one idea

| Without this | You get |
| --- | --- |
| Fixed path | Different behaviour each run, nothing to test or draw |
| Contracts | Wrong data that fails far from where it started |
| Harness | Every author re-invents timeouts and retries, some forget |
| People in the loop | Confident mistakes reach customers |
| Event log | "We do not know what happened" |
| Replay | Every experiment is live and risky, or needs a separate test world |
| Tests and judges | Tuning by feel, regressions nobody sees |
| Prompt versions | An unexplained quality drop and no way back |
| Bundles and labels | Deploy equals overwrite, rollback equals panic |
| Gateway and budgets | Surprise bills, one provider outage stops everything |
| Approved memory | The system teaches itself wrong things, quietly |
| Least power | One prompt injection reaches the whole database |
| Monitoring | The client tells you first |
| Build is not run | A code-writing AI with the keys to production |
| Checkpoints | A crash on step 40 means starting over |

## What is not built yet

Honesty matters more than a long feature list. In short, at the time of writing:

- Everything above is built and tested against **stand-ins**: a fake model, fake ERP, fake mail, a fake coding agent and an embedded Postgres. Real Claude Code, Codex, Anthropic, OpenAI, Gmail, Slack, WhatsApp, SMTP, GitHub and Google sign-in have never been called by any test.
- CI has a job that builds the Docker image and starts the whole stack with stand-ins. It has not been run on a real server with a real domain.
- No OpenTelemetry, no outside security review.

The full, dated table of what is real, stubbed or untried is section 16 of [architecture.md](../architecture.md#16-real-stubbed-or-untried).

## Where to go next

| You want to | Read |
| --- | --- |
| Run it | the [README](../README.md) |
| See how the code is organised and how a workflow is made | [architecture.md](../architecture.md) |
| Add a box, tool, connector or workflow | [extending.md](extending.md) |
| Start from a ready-made workflow | [blueprints.md](blueprints.md) |
| Understand the quality loop in detail | [quality.md](quality.md) |
| Deploy for a client | [deploy.md](deploy.md) |
