# Invoice PDF test kit

A complete client folder for testing the whole flow in the console: an email with real PDF invoices attached, read, matched to the purchase order, posted for payment or sent to a person. Everything runs on stand-ins: the invoice matching blueprint's model, ERP database and accounting API. Nothing outside this machine is called.

`tests/e2e-invoice-pdf.test.ts` runs every case below through the same console endpoints the browser uses.

## Load it into the console

Copy this folder to `clients/<workspace>/invoice-pdf-test` (for the E2E Test Co workspace: `clients/e2e-test-co/invoice-pdf-test`), then open **Workflows** or the client in the console. `blueprint.json` links the folder to the invoice matching blueprint, so the first deploy sets up the stand-in systems and the stand-in reader.

## The flow

```mermaid
flowchart LR
  start([Email to ap@company.example]) --> invoices[[Each attached invoice]]
  invoices --> pdf_text[Read the PDF into text] --> read_invoice[Read the invoice] --> match_po[Match to PO and goods receipt]
  match_po --> not_duplicate{Not posted before?}
  not_duplicate -- yes --> match_ok{Does it match?}
  not_duplicate -- no --> dupe_review[/Possible duplicate/]
  match_ok -- yes --> post_bill[Post for payment]
  match_ok -- no --> clerk_review[/Clerk checks the invoice/]
  clerk_review -- approved --> post_bill
  dupe_review -- approved --> post_bill
```

## What the stand-in ERP holds

| PO | Vendor | Lines (ordered / received) |
|---|---|---|
| PO-5001 | Acme Fasteners | BOLT-M8, 1000 at 0.11 (received 1000); NUT-M8, 500 at 0.04 (received 500) |
| PO-5002 | Steelworks Ltd | PLATE-200, 20 at 44.00 (received **10**) |

Already posted: Acme Fasteners INV-7000.

## The PDFs and what each case expects

| Case | PDF | Expected |
|---|---|---|
| 1 | `inv-clean.pdf` (INV-7781, total 130.00) | **finished**, posted, no person |
| 2 | `inv-price-up.pdf` (bolts at 0.12) | **waiting** at Clerk checks the invoice |
| 3 | `inv-price-up.pdf`, clerk approves | **finished**, posted |
| 4 | `inv-unknown-po.pdf` (PO-9999), clerk rejects | **finished**, nothing posted |
| 5 | `inv-duplicate.pdf` (INV-7000) | **waiting** at Possible duplicate |
| 6 | `inv-over-received.pdf` (20 billed, 10 received) | **waiting** at Clerk checks the invoice |
| 7 | `inv-decimal-comma.pdf` (total "110,00") | **finished**, posted after one retry of the reader |
| 8 | `inv-clean.pdf` + `inv-over-received.pdf` in one email | **waiting**: the first is posted, the second goes to the clerk |

The PDFs have a real text layer. The stand-in reader understands this layout only: `INVOICE <number>`, `Vendor:`, `PO:`, `Line: SKU | text | qty N | unit P`, `Total:`. To make a new PDF, keep those lines and change the values; a PO other than PO-5001 or PO-5002 is "not found".
