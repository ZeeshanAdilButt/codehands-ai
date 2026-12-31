# Support ticket triage with suggested replies

**For:** software companies, online shops, agencies and any team with a shared support inbox.

## The problem

Support tickets are answered in the order they arrive. An urgent outage waits behind a password question, and agents retype the same answers every day.

## What this does

1. A support email arrives.
2. The workflow **sorts** it: topic (billing, account, technical, shipping, other), priority (low to urgent), how the customer feels, and a one-line summary.
3. It **searches** your documents (help articles, policies) and takes the passages that fit best.
4. It **drafts a reply** using only those passages. A draft may only cite passages it was actually given, and without a source it cannot sound sure. If it makes one up, the draft is rejected and rewritten.
5. **Normal ticket, well supported draft:** the suggested reply is put on the ticket in your help desk. An agent reads it, edits it if needed, and sends it.
6. **Urgent ticket, or a draft with no good source:** senior support looks first. If they approve (with or without edits), the ticket is assigned to senior support with their reply attached. If they reject, nothing is sent.

**The workflow never emails the customer.** It only ever puts a suggestion on the ticket. A person sends.

## Where a person is asked

| When | Who | What they decide |
| --- | --- | --- |
| Priority is urgent, or confidence is below 70 percent | senior support | fix the reply and escalate, or reject |
| Always | the agent who owns the ticket | send, edit or discard the suggestion (in your help desk, outside this workflow) |

## What you connect

| Connection | What for | Access |
| --- | --- | --- |
| `helpdesk` | adding a suggested reply and an assignment to a ticket | write, with an idempotency key |

Your documents go into the knowledge base **Help center** on the Knowledge screen. It starts with seven sample documents; replace them with yours. How they are cut and searched is set there too, see [docs/knowledge.md](../../docs/knowledge.md).

## What you can tune

- What "urgent" means: the triage prompt (`prompts/triage-ticket.main.md`).
- The confidence bar and the urgent rule in the `safe` box.
- The tone of replies: the draft prompt (`prompts/draft-reply.main.md`).
- Topics that must always go to a person: add a rule such as `data.category != billing` to `safe`.

Prompts change in the Prompts screen without a deploy.

## How we test it

`tests/cases.yaml` holds seven synthetic tickets: a billing question, a password question, two outages (one waits, one is fixed and escalated), a question with no article that senior support rejects, and a warranty question where the model first cites an article that does not exist. They run end to end in the demo engine with a fake model, sample documents and a fake help desk. Nothing leaves the machine. Run them with `pnpm vitest run tests/blueprints.test.ts`.

## Files

| File | What it is |
| --- | --- |
| `blueprint.yaml` | title, business types, systems needed, interview questions |
| `workflow.yaml` | the boxes and arrows |
| `components/` | sort ticket, draft reply, help desk suggestion; `find-answers` only for workflows deployed before Knowledge |
| `knowledge/help-center/` | the sample documents |
| `prompts/` | first versions of the two prompts |
| `tests/cases.yaml` | the test set |
