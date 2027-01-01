# Expense claim check against your own rules

**For:** any company where somebody approves expense claims by reading them next to a rule document.

The company, its rules and the people in this folder are made up.

## The problem

Whoever approves expenses opens the rule document for every claim. A missing receipt or a limit is easy to miss on the twentieth claim of the day.

## What this does

There is no chat here. It shows documents used by a workflow that has no assistant.

1. An expense claim arrives: who, the kind of cost, what was bought, the amount, the two dates and whether there is a receipt.
2. The rules are searched with the kind of cost and what was bought (`code/search-knowledge`).
3. The rules found are laid next to the claim (`agents/check-claim`). Each point names a passage and quotes its words.
4. The finance lead reads it and approves or rejects. **Every claim goes to a person.**

The step does not approve, refuse or pay anything, and its answer has no field for a verdict. Nothing is written to another system: the decision and the comment stay on the record of the run.

Two checks are made in code, whatever the model says:

- A point may only name a passage that the search gave, and its quote has to stand in that passage word for word (spacing aside). Otherwise the model is asked again.
- When no rule is found, no model is asked. The person is told that no rule was found.

## Try it

Run the sample claims: `pnpm vitest run tests/blueprint-claim-check.test.ts`.

In the running product the steps are meant to be these. **They were not tried:** only the tests were run. Set the blueprint up, run the workflow `claim-check` with an input like this, and open the review:

```json
{ "claimId": "C-101", "claimant": "Rosa Imani", "category": "meal on a work trip", "item": "dinner on the way to the Dunmore site", "amount": 52, "spentOn": "2026-11-02", "submittedOn": "2026-11-06", "receipt": true }
```

## Who sees what

Only the person who reviews, and whoever may open runs: they see the claim, the points with the quoted words, what to look at first, and the passages found. The one who sent the claim is told nothing by this workflow. The collection is searched only by the workflow `claim-check`, and the switch for other products is off.

## Why it is set up this way

- **Cut by headings.** Each rule has its own heading and number (`EX-3.1`), so a passage is one rule and the person can open it by that number.
- **One way to search.** The usual word search (`keyword`). The question is only the kind of cost and the item, a few words, so no search for an exact sentence. The share of the question's words (`terms`) next to it was measured too: it changed no score on the bench questions and handed over 25 passages instead of 21, so it is left out. The cut changes no score on these questions either.
- **Measured:** on the nine bench questions, the seven with an answer find the right document among four passages, and the two without one find nothing. This is a small made-up set, not proof for other rules. A real claim worded unlike the rules can miss the rule that applies, and a word shared by chance can bring in a rule that does not. The person deciding has to know that.

## What you connect

Nothing. Your rules go into the collection **Expense claim rules** on the Knowledge screen; replace the six sample documents with yours.

## Files

| File | What it is |
| --- | --- |
| `blueprint.yaml` | the collection with its settings and bench questions |
| `workflow.yaml` | claim, search, points, person |
| `components/` | the claim trigger and the step that lays rules next to a claim |
| `knowledge/claim-rules/` | six sample rule documents |
| `prompts/check-claim.main.md` | the first version of the prompt |
| `index.ts` | the scripted model for the sample claims |
| `tests/cases.yaml` | four sample claims |

## Built, tried, not built

- **Built:** the workflow, the two boxes, the documents, their settings and the test cases.
- **Tried only with stand-in models:** the points here come from a script. No real model has read a claim, and it ran only on the embedded database.
- **Not built:** reading a claim from an email or a receipt picture, a check that the same cost was not claimed twice, sending the decision to the claimant, and booking or paying anything.
