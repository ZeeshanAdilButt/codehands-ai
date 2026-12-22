# Long-running agents

Some tasks take many steps and maybe hours: write a research report, migrate a module, work through a backlog. A single model call cannot hold that, and a loop that just keeps calling the model drifts, forgets, repeats itself and spends without limit. The `agents/long-run` component (kind `long-agent`) is the platform's answer. It follows the eight rules in [reading.md](reading.md) section 3, and every workflow gets them without writing any of it.

## The eight rules and where each one lives

| Rule | In the component |
| --- | --- |
| 1. Write the plan down outside the context window | A plan of small steps is written first (by the model, or given in the workflow's `steps`) and stored as part of the state. Every model call is handed the whole plan. |
| 2. Keep a progress log a fresh agent can read | `progress.log` (one JSON line per event, append only) and `HANDOFF.md` (plan, next step, facts, latest progress in words, rewritten at every checkpoint) |
| 3. Small steps, each checked and saved | A step ends only when its check passes. Each finished step writes a numbered checkpoint file that is never rewritten |
| 4. Define done by something checkable | `done`: a list of checks. A tool and a rule on its answer, a rule on the agent's own notes, or a person's approval |
| 5. Sub-agents with a fresh context, take back a summary | The agent can hand a piece to a sub-agent that sees only its task and the goal in one line, and gets one short summary back |
| 6. Compact before the context fills, keep plan and progress | When the context grows past a limit, older progress is summarised. The plan, the facts and the log are never dropped |
| 7. Budgets and stop conditions on every loop | Model calls, cost, tokens, time worked, calls without progress, tries per step, sub-agents, replans |
| 8. Pausing for a person is a normal state | An approval check pauses the run like any review. The saved state means the wait can last days |

## What the box looks like

```yaml
nodes:
  task:   { use: triggers/task }
  work:
    use: agents/long-run
    config:
      model: claude-sonnet            # any model name the gateway knows
      tools: [search, notes]          # the only tools the agent and its sub-agents may call
      budget: { maxTurns: 40, maxCostUsd: 2, maxSeconds: 3600 }
      stepChecks:
        s2: { name: sources are cited, tool: lint-report, rule: result.clean == true }
      done:
        - { name: tests pass, tool: run-tests, rule: result.passed == true }
        - { name: a person approves, kind: approval, question: Is the report good enough? }
    in: { goal: $.trigger.goal }
  ship:   { use: actions/publish, in: { report: $.nodes.work.facts.report } }
  desk:   { use: reviews/person, in: { data: $.nodes.work } }
edges:
  - task -> work
  - work.done -> ship
  - work.stopped -> desk
```

The box leaves through `done` or `stopped`. `stopped` carries the reason, so the workflow decides what a stop means: ask a person, retry with a bigger budget, give up.

Input: `goal` (required), `context` (background), `facts` (known at the start).

Output: `status`, `reason`, `detail`, `summary`, `steps` (id, title, status, result), `facts`, `doneChecks`, `usage`, `statePath`.

### Config

| Field | Default | Meaning |
| --- | --- | --- |
| `model` | required | the model for every call: plan, steps, sub-agents, compaction |
| `steps` | none | a written plan `[{id, title, instruction}]`. Without it the agent writes its own, at most `maxPlanSteps` (12) |
| `stepChecks` | none | `{ stepId: check }`. A step is done only when its check passes |
| `done` | none | the definition of done. With none, "the plan is finished" is done |
| `tools` | none | tools the agent may call. A call to any other is refused and the agent is told |
| `budget` | below | stop conditions |
| `context` | below | when and how to compact |
| `subagentSummaryChars` | 600 | longest summary kept from a sub-agent |
| `tries` / `timeout` | 2 / 3600 | harness settings for the box itself. A crash re-runs the box and it continues from its last checkpoint |
| prompts | `long-run.plan`, `.step`, `.subagent`, `.compact`, `.replan` | keys in the prompt store. First versions are exported as `longRunPrompts` |

Checks have three kinds:

| Kind | Reads | Example |
| --- | --- | --- |
| `tool` (default) | calls the tool, reads its answer as `result` | `{ tool: run-tests, rule: result.passed == true }` |
| `state` | the agent's own notes as `state` | `{ kind: state, rule: state.facts.report exists }` |
| `approval` | asks a person (a normal review, so it pauses) | `{ kind: approval, question: ... }` |

Rules use the same plain form as `decisions/rules`.

## How it runs

```mermaid
flowchart TD
  S[start or restart] --> L{state saved?}
  L -- no --> P[plan: given, or the model writes it]
  L -- yes, done --> O[return the saved result]
  L -- yes, stopped or running --> N[carry on from the saved plan]
  P --> CP1[checkpoint]
  CP1 --> W
  N --> W[next pending step]
  W --> B{budget left?}
  B -- no --> ST[stop with a reason, save]
  B -- yes --> M[model call with the context pack]
  M --> A{action}
  A -- tool --> T[call it, log the answer] --> W
  A -- delegate --> SA[sub-agent, fresh context, one summary] --> W
  A -- blocked --> ST
  A -- finish --> K{step check passes?}
  K -- no --> F[tell the model why, try again] --> W
  K -- yes --> CP2[step done, checkpoint] --> W
  W -- no steps left --> D{definition of done passes?}
  D -- yes --> DONE[done, checkpoint]
  D -- no, replans left --> RP[add steps] --> W
  D -- no --> ST
```

The model answers each turn with one JSON action:

```
{"action":"tool","tool":"search","input":{...}}
{"action":"delegate","task":"find the three biggest competitors"}
{"action":"finish","summary":"what I did","facts":{"competitors":[...]}}
{"action":"blocked","reason":"I need the client's login"}
```

An answer that is not one of these is not accepted; the model is told what was wrong and tries again.

## What is stored, and how a fresh agent continues

The component keeps no memory of its own. Everything it knows is in the run's object storage under `<tenant>/longrun/<run>/<box>/`:

```
state.json            the latest checkpoint: goal, plan with step statuses, facts, usage, stop reason, compacted summary
checkpoints/0003.json one file per saved step, never rewritten
progress.log          one JSON line per thing that happened
HANDOFF.md            the plan, the next step, the facts and the latest progress, in words
subagents/0001.json   everything a sub-agent saw and said
```

A new agent started on the same state (another worker, after a crash, a deploy or a raised budget) loads `state.json`, sees which steps are done, and carries on with the next one. It never redoes a finished step and never plans again. Its first context pack contains the plan with each step's result, the facts, any summary of older work and the newest log entries, which is everything the previous agent knew.

Three cases are tested:

- **Budget stop, then a bigger budget.** The first run stops with `budget:turns` after two steps. A second run, with nothing in memory but the same storage, finishes the third step only. Usage carries across, so the budget is for the whole task, not for each session.
- **Crash.** The model provider fails during step 2. The harness runs the box again; it continues at step 2.
- **Already done.** Running a finished task again returns its saved result and makes no model call.

A stopped task that is run again continues. This is how a person answers `stopped`: raise the budget, or fix the cause, and send it back to the same box.

## Sub-agents

When a step needs research or a side job that would flood the main context, the agent answers `delegate`. The sub-agent:

- starts with a fresh context: its task, the goal in one line, the tools list, and whatever it has seen itself. Nothing of the parent's plan, facts or progress.
- can call the allowed tools for up to four turns, then must finish with a summary.
- hands back that summary, cut to `subagentSummaryChars`. The parent's log and context get the summary only.
- leaves its whole transcript in `subagents/NNNN.json` for a person to read.

Sub-agent calls count against the same budget. `maxSubagents` (6) limits how many; past it the agent is told to do the work itself.

## Compaction

Before each model call the context pack is built and its size estimated (four characters to a token). Above `context.maxTokens` (6,000), progress entries older than the newest `keepRecent` (6) are summarised by a model call into one text of at most `summaryChars` (1,500), merged with the previous summary. If that call fails, the old entries are joined and clipped instead.

Never summarised: the goal, the definition of done, the whole plan with step results, and the facts. The log file keeps every entry word for word, so nothing is lost, only moved out of the context.

## Budgets and stop reasons

| Budget | Default | Stops with |
| --- | --- | --- |
| `maxTurns`: model calls in total, planning, sub-agents and compaction included | 40 | `budget:turns` |
| `maxCostUsd` | none | `budget:cost` |
| `maxTokens` | none | `budget:tokens` |
| `maxSeconds`: time worked, summed over every session | none | `budget:seconds` |
| `maxNoProgress`: calls in a row that finished no step and learned no new fact | 4 | `stuck` |
| the same answer three times in a row | always | `stuck` |
| `maxTriesPerStep` | 3 | `step-failed` |
| `maxTurnsPerStep`: turns in one try at a step | 8 | the try ends and counts |
| the agent answers `blocked` | always | `blocked`, with its reason |
| the plan is finished, the definition of done fails, `maxReplans` (1) used up | | `not-done`, naming the checks that fail |

Limits are checked before a call, so cost and tokens can go over by one call. The platform's own run budget ([architecture.md](architecture.md), Budgets) still applies on top; this one is finer and stops the task cleanly with state saved, where the platform one fails the run.

When the plan is finished but done does not pass, the agent is asked for the smallest set of new steps that would make it pass (`maxReplans` times), then works them.

## In the engine

- Every model call and tool call the long task makes is recorded in the event log like any other, with the box id.
- **Replay and shadow runs work in memory.** With `ctx.dryRun` the store is a throwaway; the real state is never read or written. The recorded model calls answer the replay.
- An approval check uses the normal review pause. The saved state is complete at that point, and on resume the box runs again, skips every finished step, and receives the answer.

## What is not built

- **No parallel steps.** Steps run one after another, and sub-agents run one at a time inside a step.
- **No stored per-step tools or checks from the model.** Checks come from the workflow only, so a model cannot choose what counts as done.
- **Time is wall clock in the worker**, not scheduler time, and not counted while a task waits for a person.
- **Token counts for the context estimate are a rough four characters to a token**, not the model's tokenizer.
- **State lives in object storage** (local folder or memory here). A real bucket adapter is a one-line swap, but list and overwrite semantics were only tested on the local ones.
- **No UI** for plan, log and checkpoints yet. `HANDOFF.md` is meant to be shown as is.
- **Coding tasks:** a long coding job is two layers. This agent plans and checks; the code itself is written by a CLI agent through the local runner (see [blueprints.md](blueprints.md)). Putting a `code-runner` tool in `tools` and a test run in `stepChecks` composes the two. That composition is not built as a blueprint.

## Tests

`tests/long-run.test.ts`, 27 tests, no network and no real model:

- plan, steps, checkpoints, done; a given plan; log and handoff; replay in memory
- a fresh agent continues after a budget stop; a finished task is answered again; a crash mid-step
- a check fails and the model is told why; step-failed; replan; not-done; a check on the agent's own notes
- sub-agent isolation, summary clipping, transcript kept, sub-agent limit
- compaction: summary used, plan and facts always present, log kept whole
- stop on cost, tokens, time (across sessions), no progress, repeats, blocked; a tool not given is refused; a bad action is refused; a stopped task continues
- through the engine: approval as definition of done, the `stopped` exit, replay leaves the saved state alone
