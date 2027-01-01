# Wrong or missing goods, from complaint to credit note

**For:** wholesalers and distributors who give credits when a delivery was wrong.

Nordline Wholesale is a made-up company. All people, products and amounts in this sample are invented.

## The problem

A complaint takes five emails. Somebody gives a credit from memory, and nobody notices that the same one was paid last month.

## What this does

1. A customer writes that something was wrong or missing. A model reads which order, which product, how many and what happened.
2. **When something is missing, the workflow asks once** and waits up to three days for the answer. No worker is busy while it waits, and a restart does not lose it.
3. **Code compares the claim with the ERP and works out the credit.** The amount never comes from the customer or from the model.
4. One person approves a credit up to 500. Above 500 it needs two people.
5. The workflow looks whether this credit was given before, writes the credit note and tells the customer.

## Where a person is asked

- For every credit. Above 500 two people have a day, with a reminder. When the time is up, it goes to one person to decide.
- When the claim does not fit what was ordered and delivered.
- When the customer does not answer, or the answer does not help.
- When there is a credit for this order and product already.

## What you connect

| Connection | What for | Access |
| --- | --- | --- |
| `nordline-erp` | what was ordered, what was delivered, and which credits exist | read only |
| `nordline-erp-write` | writing the credit note, once for each key | write |
| `nordline-mail` | asking the customer and telling them about the credit | write |

In the sample all three are stand-ins on your own computer, so no email is sent.

## What you can tune

- How long to wait for the customer (`for` on the `reply` step).
- The limit for one approval (the rule of the `small` step), and how long two people have (`due_in` on the `two_yes` step).
- The two letters, which are plain text in `workflow.yaml`.
- The prompt that reads a complaint (`prompts/read-complaint.main.md`).

## How we test it

`tests/cases.yaml` holds seven complaints: the wrong bolts, half of the cable, a message that does not say what is missing, more than was delivered, the same claim twice, a customer who writes the amount themselves, and a credit where one yes is not enough. They run in the demo engine with a stand-in model.

## Files

| File | What it is |
| --- | --- |
| `blueprint.yaml` | title, business types, systems needed, interview questions |
| `workflow.yaml` | the steps, the arrows and the two letters |
| `components/` | reading a complaint, checking the claim, writing the credit note (filling in a letter is in the shared library) |
| `prompts/` | first version of the reading prompt |
| `tests/cases.yaml` | the test set |
