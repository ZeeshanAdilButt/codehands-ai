import { z } from 'zod'
import { defineComponent, domainOf, numberFrom, steeringIn } from '@ap/components'
import { Checked, flat, outcome, ReadList, Receipt, type Problems } from './schemas.ts'

/** Compares a packing list with what we ordered, before anything is counted as received. */
export default defineComponent({
  kind: 'code',
  name: 'code/check-packing-list',
  description: 'Checks a packing list against our open purchase order: the supplier, the products, quantities and cartons, and that the list was not booked before.',
  config: z.object({ connection: z.string().default('nordline-erp') }),
  connections: ['config.connection'],
  input: z.object({ list: ReadList, from: z.string(), text: z.string() }),
  output: z.object({ receipt: Receipt, checks: z.array(Checked), failed: z.array(z.string()), passed: z.boolean() }),
  async run({ input, config, ctx }) {
    const erp = await ctx.connections.database(config.connection)
    const { list } = input
    const bad: Problems = { sender_known: [], po_codes_exist: [], lines_matched: [], quantities_positive: [], not_booked_before: [], no_injection: [] }

    const domain = domainOf(input.from)
    const [supplier] = await erp.query<{ id: string }>('select id from suppliers where domain = $1', [domain])
    if (!supplier) bad.sender_known.push(`Nobody at ${domain} is a supplier of ours`)

    const po = list.poNumber ? await erp.query<{ item: string; supplier_id: string; open: boolean }>('select item, supplier_id, open from purchase_lines where po_number = $1', [list.poNumber]) : []
    if (!list.poNumber) bad.po_codes_exist.push('The list does not say which order of ours it belongs to')
    else if (!po.length) bad.po_codes_exist.push(`We have no order ${list.poNumber}`)
    else if (!po[0]!.open) bad.po_codes_exist.push(`Our order ${list.poNumber} is closed`)
    else if (supplier && po[0]!.supplier_id !== supplier.id) bad.po_codes_exist.push(`Our order ${list.poNumber} is with another supplier`)

    if (!list.listNumber) bad.not_booked_before.push('The packing list has no number')
    else if ((await erp.query('select id from goods_receipts where list_number = $1', [list.listNumber])).length) bad.not_booked_before.push(`${list.listNumber} was booked before`)

    if (!list.lines.length) bad.lines_matched.push('No line could be read')
    const page = flat(input.text)
    const lines = list.lines.map((l, i) => {
      const at = `Line ${i + 1}, ${l.code}`
      if (!page.includes(flat(l.row))) bad.lines_matched.push(`${at}: this is not what the document says`)
      if (po.length && !po.some((p) => p.item === l.code)) bad.lines_matched.push(`${at}: it is not on our order`)
      const [qty, cartons] = [numberFrom(l.qty, '.') ?? null, numberFrom(l.cartons, '.') ?? null]
      if (!qty || qty < 0) bad.quantities_positive.push(`${at}: the quantity is ${qty ?? `"${l.qty}"`}`)
      if (!cartons || cartons < 0) bad.quantities_positive.push(`${at}: it came in ${cartons ?? 'an unknown number of'} cartons`)
      return { item: l.code, qty, cartons }
    })
    for (const s of steeringIn(input.text)) bad.no_injection.push(`Somebody wrote to the system: "${s}"`)

    return { receipt: { listNumber: list.listNumber ?? null, poNumber: list.poNumber ?? null, supplierId: supplier?.id ?? null, lines }, ...outcome(bad) }
  },
})
