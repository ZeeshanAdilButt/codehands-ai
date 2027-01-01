# Staff policy assistant

**For:** any company whose staff keep asking the office the same things about internal rules.

Larkmoor Office Supplies, its policies and the people in this folder are made up.

## The problem

How much notice do I give for leave, what may I spend on a work trip, who approves a subscription. The answers are written down, and the office manager is still asked every time.

## What this does

1. A member of staff asks a question in a chat (`triggers/chat`).
2. The assistant searches the staff policies and answers from what it found (`agents/assistant`).
3. The office manager takes over, and their reply appears in the same conversation, when:
   - the person asks for a person,
   - the question asks for an exception or is a complaint (matched on the words "exception" and "complaint", or on the topic the model names),
   - two answers in a row found nothing.

When nothing covers a question it says "I could not find this in the staff policies. Please ask the office manager."

## Try it

Run the sample questions: `pnpm vitest run tests/blueprint-staff-policy-assistant.test.ts`.

In the running product the steps below are what is meant to work. **They were not tried:** only the tests above were run. Set the blueprint up, make its workflow live, set it up once more so the assistant is made, then open **Assistants**, pick **Policy desk** and ask:

- How much notice do I give before taking leave?
- What does "WT-3" say?
- How much can I spend on an evening meal on a work trip? Then: And for lunch?

With the stand-in model, only the questions the script knows get a written answer; any other gets a practice answer that says so. The follow-up works only after that exact first question.

## What each audience sees

| | The one who asks (customer view) | The admin view |
| --- | --- | --- |
| The answer | the words, with no source marks | the words, with marks such as `[1]` |
| Sources | none | the passages, their document and clause, how well they matched and which search found them |
| Steps, cost, run, reason of a handover | none | all |

The policies are for staff to use and not to be handed out as documents, so the asker gets the answer and the clause number the assistant names in its words, and no passage.

Only the workflow `staff-policy-assistant` may search the collection. The switch for other products is off on the collection and on the assistant.

## Why it is set up this way

- **Cut by headings.** Each clause has its own heading and number (`LV-1`, `WT-3`), so a passage is one clause and carries that number.
- **Two ways to search.** The usual word search (`keyword`) and `exact`, which finds words in quotation marks exactly as written. `exact` helps only with a quoted question: without quotes it looks for the whole question word for word.
- **Typing mistakes are left out.** With them a bench question that no document answers got a passage.
- **No lowest match.** A lowest match of 0.5 handed over 11 passages instead of 24 with the same scores. It is not set, because with it a follow-up question in the cases of this blueprint found nothing.
- **Measured:** on the eleven bench questions, the nine with an answer find the right document first, and the two without one find nothing. Without `exact` the question about "stays with them" gets another document first. The share of the question's words (`terms`) changed no score and handed over 26 passages instead of 24, so it is left out. The cut changes no score on these questions. This is a small made-up set, not proof for other documents: a word shared by chance can bring in passages for a question nothing answers.

## What you connect

Nothing. Your policies go into the collection **Staff policies** on the Knowledge screen; replace the seven sample documents with yours.

## Files

| File | What it is |
| --- | --- |
| `blueprint.yaml` | the collection with its settings and bench questions, and the assistant |
| `workflow.yaml` | one turn: the question, the answer, the office manager |
| `knowledge/staff-policies/` | seven sample policies |
| `prompts/` | the three prompts of the assistant box |
| `index.ts` | the scripted model for the sample questions |
| `tests/cases.yaml` | one chat turn in each case |

## Built, tried, not built

- **Built:** the documents, their settings, the assistant, the handover and the test cases.
- **Tried only with stand-in models:** every answer here comes from a script. No real model has answered a question of this blueprint, and it ran only on the embedded database.
- **Not built:** sign-in for staff and a chat page for them (the console's test chat and the routes of the product are what there is), different documents for different staff, and search by meaning (it needs an embedding model that only a workspace can choose).
- **Set up from the console:** the console makes the workflow as a draft, and the assistant is made only by a setup after that workflow is live.
