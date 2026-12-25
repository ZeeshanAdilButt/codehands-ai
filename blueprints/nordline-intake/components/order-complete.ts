import { z } from 'zod'
import { exit } from '@ap/core'
import { defineComponent } from '@ap/components'
import { cents, money, Order } from './schemas.ts'

/**
 * A person may say yes to a price that is off. Nobody can say yes to an order without a customer or with a product we do
 * not have, because there is nothing to book. Such an order goes back to them.
 */
export default defineComponent({
  kind: 'decision',
  name: 'decisions/order-complete',
  description: 'After a person approved: does the order have a customer, a number, for every line a product of ours, a quantity and a price, and a total that fits? Exit `no` says in `missing` what to fill in.',
  config: z.object({}),
  ports: ['yes', 'no'],
  input: z.object({ order: Order }),
  output: z.object({ missing: z.array(z.string()) }),
  async run({ input: { order } }) {
    const sum = cents(order.lines.reduce((t, l) => t + (l.qty ?? 0) * (l.price ?? 0), 0))
    const missing = [
      ...(order.customerId ? [] : ['Fill in the customer id']),
      ...(order.poNumber ? [] : ['Fill in the order number']),
      ...(order.lines.length ? [] : ['Fill in at least one line']),
      ...order.lines.flatMap((l, i) => [
        ...(l.item ? [] : [`Line ${i + 1}, ${l.code}: fill in our product code as "item"`]),
        ...(l.qty && l.qty > 0 ? [] : [`Line ${i + 1}, ${l.code}: fill in the quantity`]),
        ...(l.price === null ? [`Line ${i + 1}, ${l.code}: fill in the price`] : []),
      ]),
      ...(Math.abs(sum - order.total) < 0.01 ? [] : [`The lines make ${money(sum)}, the total says ${money(order.total)}`]),
    ]
    return exit(missing.length ? 'no' : 'yes', { missing })
  },
})
