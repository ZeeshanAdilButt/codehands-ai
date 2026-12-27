import { z } from 'zod'
import { defineComponent } from '../define.ts'
import { OrderDraft, VerifiedOrder } from '../schemas.ts'

/** Checks an order draft against the ERP through a read-only connection: customer, products, prices. */
export default defineComponent({
  kind: 'code',
  name: 'code/verify-erp',
  description: 'Matches the customer and every line against the ERP and computes the total.',
  config: z.object({ connection: z.string().default('erp'), priceTolerance: z.number().default(0.05) }),
  connections: ['erp'],
  input: z.object({ order: OrderDraft }),
  output: VerifiedOrder,
  async run({ input, config, ctx }) {
    const db = await ctx.connections.database(config.connection)
    const o = input.order
    let customerId: string | null = null
    if (o.customerName) {
      const c = await db.query<{ id: string }>('select id from customers where lower(name) = lower($1)', [o.customerName])
      customerId = c[0]?.id ?? null
    }
    const lines = []
    for (const l of o.lines) {
      const rows = l.sku
        ? await db.query<{ id: string; unit_price: number }>('select id, unit_price from products where upper(sku) = upper($1)', [l.sku])
        : await db.query<{ id: string; unit_price: number }>('select id, unit_price from products where lower(name) = lower($1)', [l.description])
      const p = rows[0]
      const erpPrice = p ? Number(p.unit_price) : null
      // An unknown product has no price to compare with, so its price is not ok.
      const priceOk = !!p && (l.unitPrice === undefined || Math.abs(l.unitPrice - Number(p.unit_price)) <= Number(p.unit_price) * config.priceTolerance)
      lines.push({ ...l, productId: p?.id ?? null, found: !!p, erpPrice, priceOk })
    }
    const total = Math.round(lines.reduce((a, l) => a + l.qty * (l.erpPrice ?? l.unitPrice ?? 0), 0) * 100) / 100
    return {
      customerName: o.customerName,
      poNumber: o.poNumber,
      currency: o.currency,
      customerId,
      customerFound: customerId !== null,
      lines,
      allFound: lines.every((l) => l.found),
      total,
    }
  },
})
