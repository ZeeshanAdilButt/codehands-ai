import { z } from 'zod'
import { defineComponent, domainOf, numberFrom, steeringIn } from '@ap/components'
import { cents, Checked, flat, money, Order, outcome, ReadOrder, type Problems } from './schemas.ts'

/**
 * Turns what was read into an order, and says everything that is wrong with it. No model takes part: who the customer is
 * comes from the sender's address, what a code means and what it costs comes from the ERP.
 */
export default defineComponent({
  kind: 'code',
  name: 'code/check-order',
  description: 'Finds the customer by the sender, turns their codes into ours and their numbers into numbers, and checks prices, sums and quantities. `failed` holds one sentence for each thing that is wrong.',
  config: z.object({
    connection: z.string().default('nordline-erp'),
    /** How far a price may be off, in percent. */
    price_band: z.number().default(2),
    /** From more than this on a person decides, whatever else is right. */
    person_above: z.number().default(10_000),
  }),
  connections: ['config.connection'],
  input: z.object({
    order: ReadOrder,
    from: z.string(),
    /** The document it was read from. */
    text: z.string(),
    /** What the reader of the file noticed, like a hidden row. */
    warnings: z.array(z.string()).optional(),
    email: z.string().default(''),
  }),
  output: z.object({ order: Order, checks: z.array(Checked), failed: z.array(z.string()), passed: z.boolean() }),
  async run({ input, config, ctx }) {
    const erp = await ctx.connections.database(config.connection)
    const read = input.order
    const bad: Problems = {
      sender_known: [], order_number: [], readable_rows: [], lines_matched: [], quantities_positive: [],
      prices_in_band: [], totals_add_up: [], email_agrees: [], nothing_hidden: [], no_injection: [], below_limit: [],
    }

    // who: the address decides, never a name that stands in the document
    const domain = domainOf(input.from)
    const [customer] = await erp.query<{ id: string; name: string; decimal_sign: '.' | ',' }>('select id, name, decimal_sign from customers where domain = $1', [domain])
    if (!customer) bad.sender_known.push(`Nobody at ${domain} is a customer of ours`)
    if (!read.orderNumber) bad.order_number.push('There is no order number')
    if (!read.lines.length) bad.readable_rows.push('No order line could be read')
    const number = (text: string | null | undefined) => numberFrom(text, customer?.decimal_sign ?? '.') ?? null

    const page = flat(input.text)
    const lines: Order['lines'] = []
    for (const [i, l] of read.lines.entries()) {
      const at = `Line ${i + 1}, ${l.code}`
      // a value that is not in its row, or a row that is not on the page, was made up by the reader
      const row = flat(l.row)
      if (!page.includes(row) || ![l.code, l.price, l.amount].every((v) => !v || row.includes(flat(v)))) bad.readable_rows.push(`${at}: this is not what the document says`)

      // the customer's own code first, then ours
      const [product] = await erp.query<{ item: string; price: string }>(
        `select p.item, p.price from products p left join customer_codes c on c.item = p.item and c.customer_id = $1
          where upper(c.code) = upper($2) or p.item = upper($2)`, [customer?.id ?? null, l.code])
      if (!product) bad.lines_matched.push(`${at}: we do not know this code`)

      const qty = number(l.qty)
      if (qty === null) bad.quantities_positive.push(`${at}: "${l.qty}" is not a quantity`)
      else if (qty <= 0) bad.quantities_positive.push(`${at}: the quantity is ${qty}`)

      const [theirs, ours] = [number(l.price), product ? Number(product.price) : null]
      if (l.price && theirs === null) bad.prices_in_band.push(`${at}: "${l.price}" is not a price`)
      else if (theirs !== null && ours !== null && Math.abs(theirs - ours) > (ours * config.price_band) / 100) bad.prices_in_band.push(`${at}: the price is ${money(theirs)}, ours is ${money(ours)}`)

      const amount = qty === null || ours === null ? null : cents(qty * ours)
      const written = number(l.amount)
      if (written !== null && theirs !== null && qty !== null && Math.abs(written - qty * theirs) > 0.01) bad.totals_add_up.push(`${at}: ${qty} at ${money(theirs)} is ${money(qty * theirs)}, the order says ${money(written)}`)

      // "please send 300 m" above a sheet that says 200
      const said = new RegExp(`(\\d[\\d.,]*)\\s*(?:[a-z]+\\s+)?(?:of\\s+)?${l.code.replace(/[^\w-]/g, '')}\\b`, 'i').exec(input.email)
      const inEmail = said ? number(said[1]) : null
      if (inEmail !== null && qty !== null && inEmail !== qty) bad.email_agrees.push(`${at}: the email says ${inEmail}, the document says ${qty}`)

      lines.push({ code: l.code, item: product?.item ?? null, qty, price: ours, amount })
    }

    const total = cents(lines.reduce((sum, l) => sum + (l.amount ?? 0), 0))
    const written = number(read.total)
    // no total is fine: a short order in an email has none. A line without a price is reported above already
    if (written !== null && lines.every((l) => l.amount !== null) && Math.abs(written - total) > (total * config.price_band) / 100) bad.totals_add_up.push(`The order says ${money(written)} in total, the lines make ${money(total)}`)
    if (total > config.person_above) bad.below_limit.push(`The total is ${money(total)}, and above ${money(config.person_above)} a person decides`)

    for (const w of input.warnings ?? []) if (/hidden|no value|no text layer/.test(w)) bad.nothing_hidden.push(`In the file, ${w}`)
    for (const s of steeringIn(`${input.email}\n${input.text}`)) bad.no_injection.push(`Somebody wrote to the system: "${s}"`)

    return { order: { customerId: customer?.id ?? null, customerName: customer?.name ?? null, poNumber: read.orderNumber ?? null, lines, total }, ...outcome(bad) }
  },
})
