# Order intake from email

**For:** wholesalers, distributors, manufacturers and traders whose customers email purchase orders.

## The problem

Someone on the team retypes every emailed order into the ERP. Mistakes in quantities, prices and customer names cost money, and orders wait until that person gets to them.

## What this does

1. An order email arrives. The workflow decides whether it is an **order**, an **inquiry** or something else.
2. For every attachment on an order email it **reads the order**: customer, PO number, lines with product code, quantity and price. If the reading is not in the right shape (a quantity written "200 pcs"), it is asked again with the exact problem.
3. It **checks the order against your ERP**: is the customer known, does every product exist, are prices within 5 percent of yours, what is the total.
4. It looks for **what a person does not see in the file**: white or tiny text in a PDF, hidden rows, columns and sheets in Excel.
5. **Everything checks out and the total is under 10,000:** the order is created in the ERP. No person needed.
6. **Something does not check out:** the order desk sees the order and what is wrong, fixes it or rejects it. Approving creates the order with their changes.
7. **The same order came before**, in another email: the order desk sees which run had it and what is different, and decides whether the customer wants it again. An order without a number goes to them too, because nobody can say whether it came before.
8. A question or an unrelated email is left alone.

A retry after a crash creates nothing twice: the order carries a key the ERP checks. In a draft or a test, the very same email may be played again and again; only a new email with the same order counts as a repeat. A policy backstop also blocks any order above 10,000 that no person has approved.

## Where a person is asked

| When | Who | What they decide |
| --- | --- | --- |
| A product or customer is unknown, a price is off, the total is 10,000 or more, or the file has something hidden in it | order desk | fix and approve, or reject |
| The same customer and order number came before, or the order has no number | order desk | approve it as a new order, or reject the repeat |

## What you connect

| Connection | What for | Access |
| --- | --- | --- |
| `erp` | customers, products, prices | read only |
| `erp-api` | creating the order | write, with an idempotency key |

## What you can tune

- The checks in plain words on the `safe` box: `all products found`, `customer found`, `total under 10000`, `no price mismatch`, `order number given`, `every quantity under N`, `at most N lines`, `nothing hidden in the file`. The last one needs `warnings: $.nodes.text.warnings` in the inputs of the box.
- The price tolerance on the `verify` box.
- The reading prompt and the routing prompt (`prompts/`), changed in the Prompts screen with no deploy.

This version reads text, CSV, HTML, PDF, Word and Excel attachments. Scans and photos need another reader (`agents/read-file`). White text in a Word or Excel file is not found.

## How we test it

`tests/cases.yaml` holds ten cases on nine synthetic emails: a clean order, an unknown product (waits, and is rejected), a big order, a plain question, a messy sheet that is read again with feedback, an email with two attachments, the first order in a second email (rejected as a repeat), the same number with another quantity, and an order without a number. They run end to end in the demo engine with a fake model and a fake ERP. Nothing leaves the machine. Run them with `pnpm vitest run tests/blueprints.test.ts`, or watch the whole story with `pnpm demo`.

## Files

| File | What it is |
| --- | --- |
| `blueprint.yaml` | title, business types, systems needed, interview questions |
| `workflow.yaml` | the boxes and arrows |
| `prompts/` | first versions of the routing and reading prompts |
| `fixtures/` | synthetic order emails |
| `tests/cases.yaml` | the test set |

It uses only shared components, so it has no `components/` folder. The orders that were done are kept in the data table `orders_done`, which is made
when the workflow is deployed from Code Hands AI. A workflow that you move to a server needs that table there first.
