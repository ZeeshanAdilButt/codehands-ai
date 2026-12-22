# Order intake from email

**For:** wholesalers, distributors, manufacturers and traders whose customers email purchase orders.

## The problem

Someone on the team retypes every emailed order into the ERP. Mistakes in quantities, prices and customer names cost money, and orders wait until that person gets to them.

## What this does

1. An order email arrives. The workflow decides whether it is an **order**, an **inquiry** or something else.
2. For every attachment on an order email it **reads the order**: customer, PO number, lines with product code, quantity and price. If the reading is not in the right shape (a quantity written "200 pcs"), it is asked again with the exact problem.
3. It **checks the order against your ERP**: is the customer known, does every product exist, are prices within 5 percent of yours, what is the total.
4. **Everything checks out and the total is under 10,000:** the order is created in the ERP. No person needed.
5. **Something does not check out:** the order desk sees the order and what is wrong, fixes it or rejects it. Approving creates the order with their changes.
6. A question or an unrelated email is left alone.

Nothing is created twice, even if the system retries after a crash: the order carries a key the ERP checks. A policy backstop also blocks any order above 10,000 that no person has approved.

## Where a person is asked

| When | Who | What they decide |
| --- | --- | --- |
| A product or customer is unknown, a price is off, or the total is 10,000 or more | order desk | fix and approve, or reject |

## What you connect

| Connection | What for | Access |
| --- | --- | --- |
| `erp` | customers, products, prices | read only |
| `erp-api` | creating the order | write, with an idempotency key |

## What you can tune

- The checks in plain words on the `safe` box: `all products found`, `customer found`, `total under 10000`, `no price mismatch`, `every quantity under N`, `at most N lines`.
- The price tolerance on the `verify` box.
- The reading prompt and the routing prompt (`prompts/`), changed in the Prompts screen with no deploy.

This version reads text, CSV and HTML attachments. PDFs and images need a reader component (a builder job).

## How we test it

`tests/cases.yaml` holds seven cases on six synthetic emails: a clean order, an unknown product (waits, and is rejected), a big order, a plain question, a messy sheet that is read again with feedback, and an email with two attachments. They run end to end in the demo engine with a fake model and a fake ERP. Nothing leaves the machine. Run them with `pnpm vitest run tests/blueprints.test.ts`, or watch the whole story with `pnpm demo`.

## Files

| File | What it is |
| --- | --- |
| `blueprint.yaml` | title, business types, systems needed, interview questions |
| `workflow.yaml` | the boxes and arrows |
| `prompts/` | first versions of the routing and reading prompts |
| `fixtures/` | synthetic order emails |
| `tests/cases.yaml` | the test set |

It uses only shared components, so it has no `components/` folder.
