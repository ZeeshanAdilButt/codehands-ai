# Summarise the order

Component `code/summarise-order` (code). Writes one line: PO number, number of lines and total.

## Receives
| Field | Type | Notes |
| --- | --- | --- |
| order | object |  |

Mapping from the run state:

- `order` from `$.nodes.verify`

## Returns
| Field | Type | Notes |
| --- | --- | --- |
| summary | string | One line for the log |

## To build it
Write `component.ts` next to this file. It must default-export `defineComponent({...})` from `@ap/components`, use the shapes in `contract.ts`, and never import another component, open a database or API itself (ask `ctx` for a connection), or know the rest of the workflow.
