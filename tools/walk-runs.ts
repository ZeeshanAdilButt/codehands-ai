/**
 * Runs for looking at the run page, made by the real engine: one with a for-each, a retry, a failed line, a model call with a
 * customer text and a memory, hidden values and a person's correction after a day; one that failed after three tries; one that
 * waits for a person; a replay; and one with more steps than the page loads at once. Used by tools/walk-server.ts.
 */
import { exit, parseWorkflowYaml } from '@ap/core'
import { defineComponent } from '@ap/components'
import { z } from 'zod'
import type { ConsoleContext } from '../apps/console/src/index.ts'

const Line = z.object({ sku: z.string(), description: z.string(), quantity: z.number(), unitPrice: z.number() })
const Order = z.object({
  from: z.string(), subject: z.string(), body: z.string(), receivedAt: z.string(), orderNumber: z.string(), currency: z.string(), total: z.number(), urgent: z.boolean(),
  deliverBy: z.string(), deliveryAddress: z.object({ street: z.string(), city: z.string(), country: z.string() }), trackingUrl: z.string(), notes: z.string().nullable(),
  attachments: z.array(z.object({ ref: z.string(), filename: z.string(), contentType: z.string() })), lines: z.array(Line),
})
const Stock = z.object({ sku: z.string(), description: z.string(), quantity: z.number(), inStock: z.boolean(), warehouse: z.string() })
const Reply = z.object({ to: z.string(), subject: z.string(), reply: z.string(), confidence: z.number() })
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))

const boxes = [
  defineComponent({ kind: 'trigger', name: 'triggers/walk-order', config: z.object({}), input: Order, output: Order, async run({ input }) { return input } }),
  defineComponent({
    kind: 'code', name: 'code/walk-stock', config: z.object({ tries: z.number().default(2) }), tools: ['stock-lookup'], input: z.object({ line: Line }), output: Stock,
    async run({ input, ctx }) {
      const r = (await ctx.tools.call('stock-lookup', { sku: input.line.sku })) as { inStock: boolean; warehouse: string } | null
      if (!r) throw new Error(`${input.line.sku} is not in the catalogue`)
      return { sku: input.line.sku, description: input.line.description, quantity: input.line.quantity, ...r }
    },
  }),
  defineComponent({
    kind: 'agent', name: 'agents/walk-reply', config: z.object({ model: z.string().default('fake-reader'), prompt: z.string().default('order-reply.main') }), input: z.object({ order: Order, stock: z.array(z.any()) }),
    output: Reply,
    async run({ input, config, ctx }) {
      const p = await ctx.prompt(config.prompt, { from: input.order.from, order: input.order.orderNumber, lines: JSON.stringify(input.stock) })
      const r = await ctx.model.generate({ model: config.model, system: 'You write short, friendly replies for the order desk. Never promise a date that is not in the data.', prompt: p.text, schema: z.object({ subject: z.string(), reply: z.string(), confidence: z.number() }) })
      return { to: input.order.from, ...(r.json as { subject: string; reply: string; confidence: number }) }
    },
  }),
  defineComponent({
    kind: 'review', name: 'reviews/walk-reply', config: z.object({}), ports: ['approved', 'rejected'], input: Reply, output: Reply,
    async run({ input, ctx }) {
      const a = await ctx.askHuman({ question: 'Order desk: may this reply go out?', data: input, options: ['approved', 'rejected'] })
      return exit(a.decision, { ...input, ...(a.changes ?? {}) })
    },
  }),
  defineComponent({
    kind: 'code', name: 'code/walk-book', config: z.object({ tries: z.number().default(3) }), tools: ['book-order'], input: z.object({ orderNumber: z.string(), total: z.number(), currency: z.string(), reply: Reply }),
    output: z.object({ booked: z.boolean(), orderNumber: z.string(), total: z.number(), currency: z.string(), bookedAt: z.string(), link: z.string() }),
    async run({ input, ctx }) {
      await ctx.tools.call('book-order', { orderNumber: input.orderNumber, total: input.total, currency: input.currency })
      return { booked: true, orderNumber: input.orderNumber, total: input.total, currency: input.currency, bookedAt: new Date().toISOString(), link: `https://erp.example.com/orders/${input.orderNumber}` }
    },
  }),
  defineComponent({ kind: 'trigger', name: 'triggers/walk-list', config: z.object({}), input: z.object({ skus: z.array(z.string()) }), output: z.object({ skus: z.array(z.string()) }), async run({ input }) { return input } }),
  defineComponent({
    kind: 'code', name: 'code/walk-one', config: z.object({}), tools: ['stock-count'], input: z.object({ sku: z.string() }), output: z.object({ sku: z.string(), count: z.number() }),
    async run({ input, ctx }) { return { sku: input.sku, count: ((await ctx.tools.call('stock-count', { sku: input.sku })) as { count: number }).count } },
  }),
]

const REPLIES = `workflow: order-replies
version: 1
nodes:
  received: { label: Order arrives, use: triggers/walk-order }
  lines: { label: Each order line, use: flow/for-each, over: $.trigger.lines }
  stock: { label: Check the stock, use: code/walk-stock, in: { line: $.item }, config: { on_fail: skip } }
  write: { label: Write the reply, use: agents/walk-reply, in: { order: $.trigger, stock: $.nodes.lines.items } }
  check: { label: May it go out, use: reviews/walk-reply, in: { to: $.nodes.write.to, subject: $.nodes.write.subject, reply: $.nodes.write.reply, confidence: $.nodes.write.confidence } }
  book: { label: Book the order, use: code/walk-book, in: { orderNumber: $.trigger.orderNumber, total: $.trigger.total, currency: $.trigger.currency, reply: $.nodes.check } }
edges:
  - received -> lines
  - lines -> stock
  - lines.done -> write
  - write -> check
  - check.approved -> book
`
const COUNT = `workflow: stock-count
version: 1
nodes:
  list: { use: triggers/walk-list }
  products: { label: Each product, use: flow/for-each, over: $.trigger.skus, config: { parallel: 4 } }
  count: { label: Count the stock, use: code/walk-one, in: { sku: $.item } }
edges:
  - list -> products
  - products -> count
`

const order = (n: number, extra: Partial<z.infer<typeof Order>> = {}): z.infer<typeof Order> => ({
  from: 'marta.lind@northshop.example', subject: `Order PO-${n}`,
  body: `Hello,\n\nPlease send us the items below to our warehouse in Bergen. The blue boxes are for a customer who waits for them, so tell us at once if one is not there.\n\nYou can reach me on +47 912 34 567 until five.\n\nThe invoice goes to accounts@northshop.example as always. We would like one delivery and not three like last time, because our dock is only open in the morning and each delivery costs us a person for half an hour. If something is missing, send what you have and keep the rest for the next order.\n\nThank you,\nMarta Lind\nNorth Shop`,
  receivedAt: '2026-11-16T08:12:40.000Z', orderNumber: `PO-${n}`, currency: 'EUR', total: 1840.5, urgent: true, deliverBy: '2026-11-20',
  deliveryAddress: { street: 'Dock Road 14', city: 'Bergen', country: 'Norway' }, trackingUrl: `https://north-shop.example/orders/PO-${n}`, notes: null,
  attachments: [],
  lines: [
    { sku: 'BX-100', description: 'Blue box, small', quantity: 40, unitPrice: 12.5 }, { sku: 'BX-220', description: 'Blue box, large', quantity: 20, unitPrice: 21 },
    { sku: 'TP-9', description: 'Packing tape', quantity: 12, unitPrice: 4.25 }, { sku: 'LB-77', description: 'Labels, 1,000 on a roll', quantity: 6, unitPrice: 14.9 },
  ],
  ...extra,
})

/** A PDF of one page with one line on it. */
const onePage = (line: string) => {
  const text = `BT /F1 24 Tf 60 760 Td (${line}) Tj ET`
  const objects = ['<< /Type /Catalog /Pages 2 0 R >>', '<< /Type /Pages /Kids [3 0 R] /Count 1 >>', '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595 842] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>', `<< /Length ${text.length} >>\nstream\n${text}\nendstream`, '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>']
  let out = '%PDF-1.4\n'
  const at = objects.map((o, i) => { const here = out.length; out += `${i + 1} 0 obj\n${o}\nendobj\n`; return here })
  const table = out.length
  out += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n${at.map((x) => `${String(x).padStart(10, '0')} 00000 n \n`).join('')}trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${table}\n%%EOF\n`
  return out
}

export async function seedRunPages(c: ConsoleContext): Promise<Record<string, string>> {
  const p = c.p
  const T = c.tenant
  const sent = (n: number, extra = {}) => order(n, { attachments: [{ ref: `${T}/walk/po-${n}.pdf`, filename: `PO-${n}.pdf`, contentType: 'application/pdf' }, { ref: `${T}/walk/note-${n}.txt`, filename: `delivery note ${n}.txt`, contentType: 'text/plain' }], ...extra })
  const db = p.root.forTenant(T)
  for (const b of boxes) if (!p.registry.has(b.name)) p.registry.register(b)
  let slow = false
  p.tools.set('stock-lookup', { name: 'stock-lookup', async call(i: any) {
    await sleep(i.sku === 'BX-220' ? 700 : 160)
    if (i.sku === 'BX-220' && (slow = !slow)) throw new Error('the stock system did not answer in 0.7 s')
    if (i.sku === 'LB-77') return null
    return { inStock: i.sku !== 'TP-9', warehouse: 'Oslo' }
  } })
  p.tools.set('book-order', { name: 'book-order', async call(i: any) { await sleep(320); if (i.orderNumber === 'PO-7003') throw new Error('The order system refused PO-7003: the credit limit of this customer is used up.'); return { ok: true, id: `ERP-${i.orderNumber}` } } })
  p.tools.set('stock-count', { name: 'stock-count', async call(i: any) { return { count: i.sku.length * 7 } } })
  const generate = p.fake.generate.bind(p.fake)
  p.fake.generate = async (req) => {
    if (!/order desk/i.test(req.system ?? '')) return generate(req)
    await sleep(1900)
    const json = { subject: 'Your order: three of four items are on their way', reply: 'Hello Marta,\n\nThank you for your order. The small and large blue boxes are in stock and leave our warehouse today.\n\nThe packing tape is sold out until next week. The labels you asked for are not in our catalogue. Could you send us the number on the old roll?\n\nKind regards,\nThe order desk', confidence: 0.86 }
    const text = JSON.stringify(json)
    return { text, json, model: req.model, provider: 'fake', tokensIn: Math.ceil(((req.system ?? '').length + req.prompt.length) / 4), tokensOut: Math.ceil(text.length / 4), costUsd: 0 }
  }
  await p.services.prompts.addVersion(T, 'order-reply.main', 'Write a reply to {{from}} about order {{order}}.\n\nWhat the stock system said about each line:\n{{lines}}\n\nSay what is sent, what is sold out and what we could not find. Use at most 120 words.', { by: 'dana' })
  await p.services.prompts.setLayer(T, 'order-reply.main', 'north-shop', 'North Shop wants one delivery, never several. Address Marta by first name.')
  await p.services.memory.approve(T, await p.services.memory.propose(T, { scope: 'workflow', scopeRef: 'order-replies', text: 'Never call an item cancelled when it is only sold out.', by: 'dana' }), 'owner@codehands.local')
  for (const y of [REPLIES, COUNT]) {
    const ir = parseWorkflowYaml(y)
    const b = await p.services.deployments.createBundle(T, { workflow: ir.workflow, ir, codeRef: 'walk' })
    await p.services.deployments.promote(T, ir.workflow, b.id, 'live')
  }
  await p.services.budgets.set(T, 'run', { scopeRef: 'stock-count', maxSteps: 5000, maxSeconds: 600 })
  const start = async (wf: string, input: unknown, customer?: string) => { const { runId } = await p.engine.createRun({ tenantId: T, workflow: wf, input, triggerKind: 'email', customer }); await p.engine.process(T, runId); return runId }
  const answer = async (run: string, a: { decision: string; comment?: string; changes?: Record<string, unknown> }) => {
    // the question was asked a day ago: move everything so far back, so the wait is a real one
    const back = `interval '25 hours 40 minutes'`
    await db.query(`update events set ts = ts - ${back} where run_id = $1`, [run])
    await db.query(`update node_runs set started_at = started_at - ${back}, finished_at = finished_at - ${back} where run_id = $1`, [run])
    await db.query(`update runs set created_at = created_at - ${back}, started_at = started_at - ${back} where id = $1`, [run])
    await db.query(`update reviews set asked_at = asked_at - ${back} where run_id = $1`, [run])
    const r = (await p.services.runs.openReviews(T)).find((x: any) => x.runId === run)!
    await p.services.runs.answerReview(T, r.id, { by: 'dana@demo.example', ...a })
    // the answer travels through the queue: this worker or the server's own one takes it
    for (let i = 0; i < 100; i++) {
      await p.worker.drain()
      if (['finished', 'failed'].includes((await db.query('select status from runs where id = $1', [run]))[0]!.status as string)) return
      await sleep(300)
    }
    throw new Error(`run ${run} did not go on after its answer`)
  }
  const fixed = { subject: 'Your order PO-7001: what we send today', reply: 'Hello Marta,\n\nBoth sizes of blue boxes leave our warehouse today, in one delivery.\n\nThe tape is sold out until Tuesday and comes with your next order. Which labels do you need?\n\nKind regards,\nThe order desk' }
  for (const n of [7001, 7002, 7003]) {
    for (const [kind, name, type, data] of [['po', `PO-${n}.pdf`, 'application/pdf', onePage(`Purchase order PO-${n}`)], ['note', `delivery note ${n}.txt`, 'text/plain', `Delivery note for PO-${n}\n\nDock 4, before noon.\nRing the bell twice.`]] as const) {
      const key = `${T}/walk/${kind}-${n}.${kind === 'po' ? 'pdf' : 'txt'}`
      await p.documents.put(key, data, { contentType: type })
      await db.query('insert into documents (tenant_id, key, filename, content_type, size) values ($1,$2,$3,$4,$5) on conflict do nothing', [T, key, name, type, data.length])
    }
  }
  const finished = await start('order-replies', sent(7001), 'north-shop')
  await answer(finished, { decision: 'approved', comment: 'Made it shorter and said when the tape is back.', changes: fixed })
  const failed = await start('order-replies', sent(7003), 'north-shop')
  await answer(failed, { decision: 'approved' })
  const waiting = await start('order-replies', sent(7002, { urgent: false }), 'north-shop')
  const replay = (await p.engine.replay({ tenantId: T, sourceRunId: finished })).runId
  const long = await start('stock-count', { skus: Array.from({ length: 520 }, (_, i) => `SKU-${1000 + i}`) })
  return { finished, failed, waiting, replay, long }
}
