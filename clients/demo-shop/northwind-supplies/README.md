# Order intake from email

Customers email purchase orders as attachments. The workflow reads each order, checks the customer, products and prices against your ERP, creates the order when everything checks out, and asks your order desk when something does not.

## Boxes
| Box | Kind | Component |
| --- | --- | --- |
| An order email arrives in the orders@ mailbox... | trigger | library `triggers/email` |
| What kind of email is it | route | library `routes/classify` |
| For each attachment | for-each | library `flow/for-each` |
| Get the text | code | library `code/attachment-text` |
| Read the order | agent | library `agents/read-order` |
| Check against the ERP | code | library `code/verify-erp` |
| Safe to create? | decision | library `decisions/checks` |
| Order desk looks at it | review | library `reviews/person` |
| Does it have a number? | decision | library `decisions/checks` |
| Did we have it before? | code | library `code/claim-once` |
| A new order or a repeat? | review | library `reviews/person` |
| Create the order | action | library `actions/erp-create-order` |

## Connections
- `erp` (database, read only): to look up customers
- `erp-api` (http, can write): to create the order

## Volumes
About 120 orders a day

## Open points
- Started from the "Order intake from email" blueprint. Problem it solves: Someone on the team retypes every emailed order into the ERP, and mistakes in quantities, prices or customer names cost money.
- Started from the "Order intake from email" blueprint. Problem it solves: two people retype every emailed order into the ERP, and mistakes in quantities or wrong product codes cost money in returns.
- Orders arrive as PDF or Excel attachments to orders@. Each attachment is read into text by code/attachment-text before the order reader works on it.
- Volume is about 120 orders a day.
- Not discussed yet: When something fails

## Files
- `workflow.yaml`: the boxes, the arrows and what each box receives. Checked by the compiler.
- `schemas/`: shared data shapes (Zod).
- `components/`: one folder per box that needs code, with its contract, README and test cases. `component.ts` is added by "Build it".
- `tests/cases.yaml`: workflow level test cases.
- `prompts/`: first versions of the prompts. The live text is kept in the prompt store.
- `connections.yaml`: connection names only.
- `spec.json`: what the interview learned. Everything above is generated from it.
