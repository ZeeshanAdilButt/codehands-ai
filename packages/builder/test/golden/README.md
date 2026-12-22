# Order intake

An order email arrives, the orders in its attachments are read and checked against the ERP, and created or sent to a person.

## Boxes
| Box | Kind | Component |
| --- | --- | --- |
| An order email arrives | trigger | library `triggers/email` |
| What kind of email is it | route | library `routes/classify` |
| For each attachment | for-each | library `flow/for-each` |
| Get the text | code | library `code/attachment-text` |
| Read the order | agent | library `agents/read-order` |
| Check against the ERP | code | library `code/verify-erp` |
| Safe to create? | decision | library `decisions/checks` |
| Order desk looks at it | review | library `reviews/person` |
| Create the order | action | library `actions/erp-create-order` |
| Summarise the order | code | needs code (`code/summarise-order`) |

## Connections
- `erp` (database, read only): Customers and products, read only
- `erp-api` (http, can write): Creates orders

## Volumes
About 200 order emails a day.

## When something fails
The run stops and the email stays in the mailbox for the next try.

## Test coverage
A run can end in 2 places. Test cases with a path check 0 of them.

No test case ends at:
- Summarise the order (`summary`)
- Order desk looks at it, answered rejected (`desk.rejected`)

## Files
- `workflow.yaml`: the boxes, the arrows and what each box receives. Checked by the compiler.
- `schemas/`: shared data shapes (Zod).
- `components/`: one folder per box that needs code, with its contract, README and test cases. `component.ts` is added by "Build it".
- `tests/cases.yaml`: workflow level test cases.
- `prompts/`: first versions of the prompts. The live text is kept in the prompt store.
- `connections.yaml`: connection names only.
- `spec.json`: what the interview learned. Everything above is generated from it.
