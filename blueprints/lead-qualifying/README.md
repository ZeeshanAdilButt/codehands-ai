# Lead qualifying from a web form

**For:** software and SaaS companies, agencies, consultancies, manufacturers selling to other businesses, anyone with a contact or demo form.

## The problem

Leads wait in an inbox until someone has time. The hot ones go cold, and salespeople lose hours on spam and on people who were never a fit.

## What this does

1. Someone submits your contact or demo form. The email is cleaned and checked for a free mailbox (gmail and the like).
2. The workflow **looks in your CRM**: is this person already a contact, and does their company already have an account and an owner?
3. It **scores the lead** from 0 to 100 against your ideal customer, which you describe in plain words, and says why ("budget of 8000 a month; asks for a demo; known account owned by Priya"). The label (hot, warm, cold) must agree with the score, or it is asked again.
4. **Hot (70 or more):** the lead is filed in the CRM as hot, with the score, reasons and a suggested next step, and the sales channel is told, including the account owner if there is one.
5. **Warm or cold (20 or more):** filed for nurturing.
6. **Below 20:** treated as noise and dropped. Nothing is filed.

Filing is an upsert by email. The same person submitting twice updates one record, never makes two, and an existing owner is kept.

**The workflow never writes to the lead.** It only files and tells your own team.

## Where a person is asked

Nowhere inside the workflow. Sales acts on the message in the channel. If you want a person to approve what gets dropped, add a review box before the end of the "Worth keeping?" branch.

## What you connect

| Connection | What for | Access |
| --- | --- | --- |
| `crm` | contacts and accounts, to spot known people and owners | read only |
| `crm-api` | creating or updating the lead | write, upsert by email |
| `chat` | posting hot leads to the sales channel | write |

## What you can tune

- Who a good customer is: the `icp` text on the `score` box.
- Where hot and warm start (70 and 40) and the drop line (20).
- The wording of the scoring prompt (`prompts/score-lead.main.md`), changed in the Prompts screen with no deploy.
- The channel for hot leads.

## How we test it

`tests/cases.yaml` holds six synthetic submissions: a strong lead from a known account, a curious person on a free mailbox, a warm lead, spam, a label that disagrees with its score (corrected on the second try), and a form with a bad email address. They run end to end in the demo engine with a fake model, a fake CRM and a fake chat. Nothing leaves the machine. Run them with `pnpm vitest run tests/blueprints.test.ts`.

## Files

| File | What it is |
| --- | --- |
| `blueprint.yaml` | title, business types, systems needed, interview questions |
| `workflow.yaml` | the boxes and arrows |
| `components/` | form trigger, CRM check, score lead, CRM upsert, notify sales |
| `prompts/` | first version of the scoring prompt |
| `tests/cases.yaml` | the test set |
