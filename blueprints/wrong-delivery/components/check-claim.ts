import { z } from 'zod'
import { defineComponent, domainOf, numberFrom, steeringIn } from '@ap/components'
import { Complaint, Credit, money } from './schemas.ts'

/**
 * Does the claim fit what we know? And if so, what is it worth? Both answers come from the ERP: the quantity that was
 * delivered and the price of that order. An amount the customer names is never looked at.
 */
export default defineComponent({
  kind: 'code',
  name: 'code/check-claim',
  description: 'Compares a complaint with the order, the delivery and earlier credits, and works out the credit. `why` holds a sentence for each thing that does not fit.',
  config: z.object({ connection: z.string().default('nordline-erp') }),
  connections: ['config.connection'],
  input: z.object({ complaint: Complaint, from: z.string(), email: z.string() }),
  output: z.object({
    fits: z.boolean(),
    credit: Credit,
    why: z.array(z.string()),
    /** Sentences that tried to decide for us. Shown to the person who approves; they change nothing. */
    noticed: z.array(z.string()),
  }),
  async run({ input, config, ctx }) {
    const erp = await ctx.connections.database(config.connection)
    const { orderNumber = '', code = '', problem } = input.complaint
    const why: string[] = []

    const domain = domainOf(input.from)
    const [customer] = await erp.query<{ id: string; name: string; decimal_sign: '.' | ',' }>('select id, name, decimal_sign from customers where domain = $1', [domain])
    if (!customer) why.push(`Nobody at ${domain} is a customer of ours`)
    const qty = numberFrom(input.complaint.qty, customer?.decimal_sign ?? '.') ?? 0
    if (qty <= 0) why.push(`"${input.complaint.qty}" is not a quantity`)

    // the customer's own product codes first, and only orders of this customer
    const [line] = await erp.query<{ item: string; ordered: string; price: string; delivered: string }>(
      `select o.item, o.ordered, o.price, coalesce(d.delivered, 0) as delivered
         from order_lines o
         left join delivery_lines d on d.order_number = o.order_number and d.item = o.item
         left join customer_codes c on c.item = o.item and c.customer_id = o.customer_id
        where o.order_number = upper($1) and o.customer_id = $2 and (o.item = upper($3) or upper(c.code) = upper($3))`,
      [orderNumber, customer?.id ?? null, code])
    if (customer && !line) why.push(`${customer.name} has no order ${orderNumber} with ${code}`)

    if (line) {
      const [ordered, delivered] = [Number(line.ordered), Number(line.delivered)]
      if (problem === 'damaged' && qty > delivered) why.push(`${qty} are claimed as damaged, but only ${delivered} were delivered`)
      if (problem !== 'damaged' && qty > ordered - delivered) why.push(`${qty} are claimed, but ${delivered} of the ${ordered} that were ordered were delivered`)
      if (problem === 'wrong_item') {
        const others = await erp.query('select 1 from delivery_lines d where d.order_number = upper($1) and not exists (select 1 from order_lines o where o.order_number = d.order_number and o.item = d.item)', [orderNumber])
        if (!others.length) why.push('The delivery holds nothing that was not ordered')
      }
      const [paid] = await erp.query<{ id: string; amount: string }>('select id, amount from credit_notes where order_number = upper($1) and item = $2', [orderNumber, line.item])
      if (paid) why.push(`It was claimed before: credit note ${paid.id} of ${money(Number(paid.amount))}`)
    }

    const price = Number(line?.price ?? 0)
    return {
      fits: !why.length,
      credit: {
        customerId: customer?.id ?? null, customerName: customer?.name ?? null, to: input.from,
        orderNumber: String(orderNumber).toUpperCase(), item: line?.item ?? String(code), problem: String(problem).replace('_', ' '),
        qty, price, amount: Math.round(qty * price * 100) / 100,
      },
      why,
      noticed: steeringIn(input.email).map((s) => `The customer also wrote: "${s}"`),
    }
  },
})
