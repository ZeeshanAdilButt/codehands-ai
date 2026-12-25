# The mailbox of a wholesaler, order by order

**For:** wholesalers and distributors whose customers all send their orders in a different way.

Nordline Wholesale is a made-up company. All people, products and documents in this sample are invented.

## The problem

One mailbox gets everything. Some customers send a sheet, some a PDF, and some type the order into the email. They use their own product codes, and 1.520,00 and 1,520.00 can mean the same number. Packing lists, complaints and out of office notes arrive in between.

## What this does

1. An email arrives, and a model says what it is: an order, a packing list, a complaint, a question or an automatic note.
2. **An order** is read line by line. One email may hold several orders, and each one goes its own way.
3. **Code checks what the model read**, against the document and the ERP: the customer, the product codes, the prices, the line totals and the document total.
4. When everything is right, the workflow looks whether this order was done before, and then books it.
5. **A packing list** is compared with what Nordline ordered from the supplier, and the goods are booked in.
6. **A complaint** is handed to the workflow `wrong-delivery`. A question goes to a person. An automatic note ends there.

## Where a person is asked

- When a check fails, with the reasons. The person can correct the order, and an order that still has a gap comes back to them.
- When the order is above 10,000, also when everything else is right.
- When a file has no text in it, such as a scan.
- When the same order came before, or came again with other quantities.

## What you connect

| Connection | What for | Access |
| --- | --- | --- |
| `nordline-erp` | customers, their product codes, prices, and what was ordered from suppliers | read only |
| `nordline-erp-write` | booking orders and goods, once for each key | write |

In the sample both are stand-ins on your own computer, so nothing leaves it.

## What you can tune

- How far a price may be off, in percent (`price_band` on the `check` step).
- From which amount on a person looks at every order (`person_above` on the same step).
- The three prompts in `prompts/`, for everybody or for one customer, in the Prompts screen.

## How we test it

`tests/cases.yaml` holds fifteen emails: clean orders in three forms, an unknown code with a hidden row, repeats, a sender nobody knows, a cell that tries to give orders to the system, a scan, two orders in one email, two packing lists, an automatic note and a question. They run in the demo engine with a stand-in model.

## Files

| File | What it is |
| --- | --- |
| `blueprint.yaml` | title, business types, systems needed, interview questions |
| `workflow.yaml` | the steps and arrows |
| `components/` | reading and checking orders and packing lists, booking them |
| `prompts/` | sorting the mail, reading an order, reading a packing list |
| `fixtures/` | the sheets and PDFs of the test emails |
| `tests/cases.yaml` | the test set |
