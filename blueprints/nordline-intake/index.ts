import type { ModelRequest } from '@ap/ports'
import { defineBlueprint } from '@ap/blueprints'
import { addClaimTable } from '../_kit.ts'
import { addNordline, restoreNordline } from '../_nordline.ts'
import checkOrder from './components/check-order.ts'
import checkPackingList from './components/check-packing-list.ts'
import createSalesOrder from './components/create-sales-order.ts'
import orderComplete from './components/order-complete.ts'
import postGoodsReceipt from './components/post-goods-receipt.ts'
import readCustomerOrder from './components/read-customer-order.ts'
import readPackingList from './components/read-packing-list.ts'

const CODE = /^[A-Z]{2,}(-[A-Z0-9]+)+$/
const WORDS: Record<string, string> = { one: '1', two: '2', three: '3', four: '4', five: '5' }

/** The rows of a table under its headings, whichever way the file kept the columns apart. */
function table(text: string) {
  const rows = text.split('\n').map((row) => ({ row, cells: row.split(/\t|;|\s{2,}/).map((c) => c.trim()) }))
  const head = rows.findIndex((r) => r.cells.some((c) => /^(code|artikel|item)$/i.test(c)))
  const column = (name: RegExp) => (head < 0 ? -1 : rows[head]!.cells.findIndex((c) => name.test(c)))
  const at = { code: column(/^(code|artikel|item)$/i), qty: column(/^(qty|menge|quantity)$/i), price: column(/^(price|preis)$/i), amount: column(/^(amount|betrag)$/i), cartons: column(/^cartons$/i) }
  return rows.slice(head + 1).filter((r) => head >= 0 && CODE.test(r.cells[at.code] ?? '')).map((r) => ({
    row: r.row.trim(),
    ...Object.fromEntries(Object.entries(at).filter(([, i]) => i >= 0 && r.cells[i]).map(([name, i]) => [name, r.cells[i]])),
  }))
}

/**
 * Plays the models of this sample, so it runs without a key and costs nothing. It reads the documents in `fixtures/` the
 * way a careful reader would. Choose a real model in the settings of a box and the same prompts go to that one.
 */
export function nordlineModel(req: ModelRequest): unknown {
  const key = req.meta?.promptKey
  if (key === 'nordline-kind.main') {
    const mail = req.prompt.slice(req.prompt.lastIndexOf('\nSubject:'))
    if (/out of office|automatic reply/i.test(mail)) return { label: 'automatic', reason: 'a note that a mail program sent' }
    if (/packing list/i.test(mail)) return { label: 'packing_list', reason: 'a supplier announces a delivery' }
    if (/missing|damaged|wrong|instead of|too few/i.test(mail)) return { label: 'complaint', reason: 'something about a delivery is wrong' }
    if (/\borders?\b|bestellung/i.test(mail) && !/\?/.test(mail)) return { label: 'order', reason: 'the sender wants to buy' }
    return { label: 'question', reason: 'a person has to answer this' }
  }
  if (key !== 'read-customer-order.main' && key !== 'read-packing-list.main') return { error: 'the demo model does not know this prompt' }
  const subject = /Subject of the email: (.*)/.exec(req.prompt)?.[1] ?? ''
  const text = /<document>\n([\s\S]*)\n<\/document>/.exec(req.prompt)?.[1] ?? ''
  const lines = table(text)
  if (key === 'read-packing-list.main') {
    const find = (what: RegExp) => what.exec(`${text}\n${subject}`)?.[0]
    return { listNumber: find(/\bPL-\d+\b/), poNumber: find(/\bPO-\d+\b/), lines }
  }
  const total = text.split('\n').find((l) => /^\s*(total|gesamt)\b/i.test(l))?.trim().split(/\t|\s{2,}/).filter(Boolean).at(-1)
  // no table: the order is written in the email itself
  const typed = [...text.matchAll(/\b(\d+|one|two|three|four|five)\s+(?:(?:boxes|box|pieces|m)\s+(?:of\s+)?)?([A-Z]{2,}(?:-[A-Z0-9]+)+)/g)].map((m) => ({ code: m[2], qty: WORDS[m[1]!] ?? m[1], row: m[0] }))
  return { orderNumber: /\b[A-Z]{2}-\d{4}\b/.exec(`${text}\n${subject}`)?.[0], lines: lines.length ? lines : typed, ...(total ? { total } : {}) }
}

/** What the sample needs in a workspace. Safe to run again: it adds what is missing and keeps the rest. */
async function setup(p: any, tenantId: string, o: { dataDir?: string } = {}) {
  const nordline = await addNordline(p, tenantId, o)
  await addClaimTable(p, tenantId, 'nordline-intake', 'nordline_orders_done')
  await p.services.policy.set(tenantId, 'nordline-intake', {
    id: 'nordline-big-orders', component: 'actions/create-sales-order', when: { path: 'order.total', gt: 10_000 }, then: 'review', message: 'Orders above 10,000 need the approval of a person',
  })
  await p.services.ingress.defineSource(tenantId, { name: 'nordline-orders', kind: 'email', workflow: 'nordline-intake', settings: { mailbox: 'orders@nordline.example' } })
  return nordline
}

export default defineBlueprint(import.meta.url, {
  components: [readCustomerOrder, checkOrder, orderComplete, createSalesOrder, readPackingList, checkPackingList, postGoodsReceipt],
  fakeModel: nordlineModel,
  setup,
  setupAgain: true,
  restore: restoreNordline,
})
