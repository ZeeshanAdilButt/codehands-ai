# Code change with plan, tests and pull request

**Not available: no process starts a code runner.** The blueprint is not in the library. The folder and its test are kept.

**For:** software teams, agencies and startups that want small changes done by a coding agent without losing control of what ships.

## The problem

Small changes wait weeks for a developer. Handing them straight to a coding agent is faster but produces changes nobody trusts: no plan was agreed, nobody saw the tests fail, and the diff went into the repository unread.

## What this does

1. A change request arrives: a title, a description, the repository, and optionally which agent should do it (Claude Code or Codex, chosen per task).
2. A **plan** is written: what will change, in which files, how risky. **A person approves the plan before any code exists.** A rejected plan ends the run.
3. The **local runner** (Code Hands) makes a private copy of the repository on a machine you control and starts the chosen agent in it. The agent can edit files in that copy and run your test command. It cannot ask questions, push, or touch your repository. What the agent does streams into the run as it happens.
4. The **tests run**. If they fail, the agent goes back for another try and is given the exact failure output. Three tries at most. After that a person decides: one more try, or stop.
5. When the tests pass, a second reader **reviews the diff** against the request and writes comments.
6. **A person approves the diff.** Only then is a **pull request** opened, with the plan, test result and review notes in its description.

Nothing is merged. Nothing is pushed by the agent. The pull request is opened once, even if the system retries.

## Where a person is asked

| When | Who | What they decide |
| --- | --- | --- |
| After the plan is written | tech lead | approve the plan, or stop |
| Tests still fail after three tries | tech lead | one more try, or stop |
| After the diff review | tech lead | approve and open the pull request, or stop |

## What you connect

| Connection | What for | Access |
| --- | --- | --- |
| `code-runner` | runs Claude Code or Codex in a private clone, on your machine | a local tool, not a network connection |
| `github` | opening the pull request | write, with an idempotency key |

The runner is told which repositories it may use and how each one is tested. A task can only name one of those, never a path.

## What you can tune

- Which repositories and test commands the runner knows (in the runner's setup).
- Tries before the tech lead is asked (`attempt < 3` in the `gate` box).
- Time and budget for one job: `timeoutSec` and `maxBudgetUsd` on the `code` box. The budget applies to Claude Code; Codex jobs are limited by time.
- The plan and review prompts (`prompts/`), changed in the Prompts screen with no deploy.
- Who approves: the `who` on each review box.

## How we test it

`tests/cases.yaml` holds seven cases: a change from plan to pull request, tests that fail once and then pass with the failure fed back, Codex chosen per task, a rejected plan, a rejected diff, tests that never pass, and a crashing agent. They run end to end in the demo engine with a fake planner, a **fake agent executable** in place of the real CLIs, a sample repository in a temporary folder and a fake code host. The real Claude Code and Codex are never started and nothing leaves the machine. Run them with `pnpm vitest run tests/blueprints.test.ts`.

In the fixtures the task text carries a tag such as `[fake:greeting]` that tells the fake agent what to do. A real task has no tags.

## Files

| File | What it is |
| --- | --- |
| `blueprint.yaml` | title, business types, systems needed, interview questions |
| `workflow.yaml` | the boxes and arrows, including the loop back on failing tests |
| `components/` | change request trigger, plan, run coding job, review diff, open pull request |
| `prompts/` | first versions of the plan and review prompts |
| `tests/cases.yaml` | the test set |
