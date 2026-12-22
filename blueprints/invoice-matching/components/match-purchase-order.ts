import { z } from 'zod'
import { defineComponent } from '@ap/components'
import { InvoiceDraft, MatchResult } from './schemas.ts'

const round = (n: number) => Math.round(n * 100) / 100

/**
 * Three-way match through a read-only connection: the invoice against the purchase order (what was ordered)
 * and against what was received. Also finds invoices already posted.
 */
export default defineComponent({
  kind: 'code',
  name: 'code/match-purchase-order',
  description: 'Matches the invoice to its purchase order and goods receipt: vendor, quantities, prices, duplicates.',
  config: z.object({ connection: z.string().default('purchasing'), priceTolerance: z.number().default(0.02) }),
  connections: ['purchasing'],
  input: z.object({ invoice: InvoiceDraft }),
  output: MatchResult,
  async run({ input, config, ctx }) {
    const db = await ctx.connections.database(config.connection)
    const inv = input.invoice
    const problems: string[] = []
    const dup = await db.query('select 1 as x from posted_invoices where lower(vendor) = lower($1) and upper(invoice_number) = upper($2)', [inv.vendorName, inv.invoiceNumber])
    const duplicate = dup.length > 0
    if (duplicate) problems.push(`invoice ${inv.invoiceNumber} from ${inv.vendorName} was already posted`)

    const po = inv.poNumber ? (await db.query<{ vendor: string }>('select vendor from purchase_orders where upper(po_number) = upper($1)', [inv.poNumber]))[0] : undefined
    const poFound = !!po
    if (!inv.poNumber) problems.push('the invoice has no purchase order number')
    else if (!po) problems.push(`purchase order ${inv.poNumber} does not exist`)
    const vendorMatches = !!po && po.vendor.toLowerCase() === inv.vendorName.toLowerCase()
    if (po && !vendorMatches) problems.push(`purchase order ${inv.poNumber} belongs to ${po.vendor}, not ${inv.vendorName}`)

    const lines = []
    let expected = 0
    for (const l of inv.lines) {
      const issues: string[] = []
      const row = poFound && l.sku
        ? (await db.query<{ qty: string; unit_price: string; received_qty: string }>('select qty, unit_price, received_qty from po_lines where upper(po_number) = upper($1) and upper(sku) = upper($2)', [inv.poNumber, l.sku]))[0]
        : undefined
      const ordered = row ? Number(row.qty) : null
      const received = row ? Number(row.received_qty) : null
      const price = row ? Number(row.unit_price) : null
      if (poFound && !row) issues.push('not on the purchase order')
      if (row) {
        if (l.qty > ordered!) issues.push(`invoiced ${l.qty}, only ${ordered} ordered`)
        else if (l.qty > received!) issues.push(`invoiced ${l.qty}, only ${received} received`)
        if (Math.abs(l.unitPrice - price!) > price! * config.priceTolerance) issues.push(`price ${l.unitPrice} differs from ${price} on the order by ${round(((l.unitPrice - price!) / price!) * 100)}%`)
        expected += Math.min(l.qty, ordered!) * price!
      }
      for (const i of issues) problems.push(`${l.sku ?? l.description}: ${i}`)
      lines.push({ sku: l.sku ?? null, description: l.description, invoicedQty: l.qty, orderedQty: ordered, receivedQty: received, invoicedPrice: l.unitPrice, orderedPrice: price, issues })
    }
    return {
      invoiceNumber: inv.invoiceNumber, poNumber: inv.poNumber ?? null, poFound, vendorMatches, duplicate, lines,
      invoiceTotal: inv.total, expectedTotal: round(expected), problems,
      matched: problems.length === 0,
    }
  },
})
