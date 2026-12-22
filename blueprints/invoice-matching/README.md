# Supplier invoice matching

**For:** wholesalers, distributors, manufacturers, builders, any business that buys goods on purchase orders.

## The problem

Every supplier invoice has to be checked against the purchase order and against what actually arrived. Done by hand, it is slow, and the mistakes cost real money: a price that crept up, goods billed but never received, the same invoice paid twice.

## What this does

1. An invoice arrives (email attachment or upload).
2. The workflow **reads** it: supplier, invoice number, purchase order number, each line and the total. If the lines do not add up to the total, it reads again until they do (a decimal comma is the classic trap).
3. It **matches** the invoice to your records: does the purchase order exist, does it belong to this supplier, was each quantity ordered and received, is each price within your tolerance, was this invoice posted before?
4. **Everything agrees:** the bill is posted to accounting. No person needed.
5. **Something is off:** accounts payable gets the invoice with the exact reasons ("PLATE-200: invoiced 20, only 10 received") and approves or rejects it. Approving posts the bill, rejecting ends it.
6. **Looks like a duplicate:** held for a person, always.

Nothing is posted twice, even if the system retries after a crash: the posting carries a key the accounting system checks.

## Where a person is asked

| When | Who | What they decide |
| --- | --- | --- |
| Price, quantity, supplier or purchase order does not match, or the total is 20,000 or more | accounts payable | post anyway, or reject |
| The invoice number was already posted for this supplier | accounts payable | post anyway, or reject |

## What you connect

| Connection | What for | Access |
| --- | --- | --- |
| `purchasing` | purchase orders, goods received, invoices already posted | read only |
| `accounting` | creating the bill to pay | write, with an idempotency key |

## What you can tune

- Price tolerance (2 percent by default) on the `match` box.
- The amount above which a person always looks (20,000), in the `ok` rules.
- The wording of the reading prompt (`prompts/read-invoice.main.md`), which later changes in the Prompts screen, no deploy needed.
- Two-way instead of three-way matching: drop the received-quantity check in `match-purchase-order`.

## How we test it

`tests/cases.yaml` holds seven synthetic invoices: a clean match, a price increase, an unknown purchase order (approved and rejected), a duplicate, goods not yet received, and a decimal comma that needs a second read. They run end to end in the demo engine with a fake model and fake purchasing and accounting systems. Nothing leaves the machine. Run them with `pnpm vitest run tests/blueprints.test.ts`.

## Files

| File | What it is |
| --- | --- |
| `blueprint.yaml` | title, business types, systems needed, interview questions |
| `workflow.yaml` | the boxes and arrows |
| `components/` | the three boxes this blueprint adds: read invoice, match purchase order, post bill |
| `prompts/` | first version of the reading prompt |
| `fixtures/` | synthetic invoices |
| `tests/cases.yaml` | the test set |
