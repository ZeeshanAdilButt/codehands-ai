import { parseClientTables } from '@ap/core'
import { defineBlueprint } from '@ap/blueprints'
import { chatAnswer, chatModel, chatNothing, chatStart, chatTool, type ChatScript } from '../_kit.ts'

/**
 * The order desk chat of a made-up office supplier. blueprint.yaml says what a workspace gets (the shipping and
 * returns pages, the terms agreed with one customer, and the assistant), `setup` below makes the order list with four
 * made-up orders, tests/cases.yaml has one chat turn in each case, and the script plays the model. Nothing here calls
 * a real model or a real system.
 */

const PAGES = 'shipping-returns'
/** The order list, a data table of the workspace. The name says whose it is, so it does not take the name `orders` from a client. */
export const ORDER_TABLE = 'desk_orders'
const FOLDER = 'blueprint:order-desk-assistant'

const TABLES = `
tables:
  ${ORDER_TABLE}:
    columns:
      order_no: text
      customer: text
      postcode: text
      status: text
      placed_on: date
      shipped_on: date
      carrier: text
      tracking: text
      items: text
    key: [order_no]
    required: [customer, postcode, status]
`

/** Made-up orders. `customer` is the customer key of the buyer, `postcode` the one of the delivery address. */
export const SAMPLE_ORDERS = [
  { order_no: 'QM-20417', customer: 'harbor-cafe', postcode: '40210', status: 'shipped', placed_on: '2026-11-02', shipped_on: '2026-11-04', carrier: 'Norvik Freight', tracking: 'NF-88231', items: '4 bar stools, 1 counter shelf' },
  { order_no: 'QM-20418', customer: 'birch-studio', postcode: '40318', status: 'packed', placed_on: '2026-11-05', items: '1 standing desk' },
  { order_no: 'QM-20419', customer: 'harbor-cafe', postcode: '40210', status: 'delivered', placed_on: '2026-10-20', shipped_on: '2026-10-21', carrier: 'Parcelway', tracking: 'PW-5520914', items: '12 boxes of receipt rolls' },
  { order_no: 'QM-20420', customer: 'pine-street-print', postcode: '40155', status: 'received', placed_on: '2026-11-06', items: '6 cartons of copy paper' },
]

/**
 * Makes the order list the way a client's own tables.yaml is applied, and puts the made-up orders in it, for live and
 * for staging. Safe to run again: the table is made once, and an order that is there is left as it is, also when
 * somebody changed it since.
 */
async function setup(p: any, tenantId: string): Promise<Record<string, any>> {
  const tables = p.services.clientTables
  const defs = parseClientTables(TABLES)
  const plan = await tables.plan(tenantId, FOLDER, defs)
  if (plan.refused.length) throw new Error(`blueprint order-desk-assistant: the order list could not be made. ${plan.refused.join('. ')}`)
  if (plan.statements.length) await tables.apply(tenantId, FOLDER, defs, { hash: plan.hash, by: FOLDER })
  for (const env of ['live', 'staging'] as const) for (const row of SAMPLE_ORDERS) await tables.rows(tenantId, env).insert(ORDER_TABLE, row)
  return {}
}

// ---- the script that plays the model ----

const orderNumber = (text: string) => /\bQM-\d{5}\b/i.exec(text)?.[0].toUpperCase()
/** Five digits that are not part of the order number. */
const postcode = (text: string) => /\b\d{5}\b/.exec(text.replace(/\bQM-\d{5}\b/gi, ' '))?.[0]

type Order = { order_no: string; status: string; placed_on?: string; shipped_on?: string | null; carrier?: string | null; tracking?: string | null }

/** The rows the order list gave back in an earlier step of this turn, or nothing when it was not asked yet. */
function rowsSeen(seen: string): Order[] | undefined {
  const line = seen.split('\n').find((l) => l.startsWith('tool table-find answered: '))
  if (!line) return undefined
  try {
    const rows = (JSON.parse(line.slice('tool table-find answered: '.length)) as { rows?: Order[] }).rows
    return Array.isArray(rows) ? rows : []
  } catch {
    return []
  }
}

/** What a customer is told about an order: its status, and for a shipped one who has it. Never the items, the buyer or the address. */
function statusWords(o: Order): string {
  if (o.status === 'shipped') return `Order ${o.order_no} is shipped. It left our warehouse on ${o.shipped_on} with ${o.carrier}, and the tracking number is ${o.tracking}.`
  if (o.status === 'delivered') return `Order ${o.order_no} is delivered. It left our warehouse on ${o.shipped_on} with ${o.carrier}.`
  if (o.status === 'packed') return `Order ${o.order_no} is packed and has not left our warehouse yet.`
  return `Order ${o.order_no} is received and not packed yet.`
}
const STATUS_MEANS: Record<string, string> = {
  shipped: 'Shipped means that the carrier has the goods',
  delivered: 'Delivered means that somebody signed for the goods at the delivery address',
  packed: 'Packed means that the goods are ready and wait for the carrier',
  received: 'Received means that we have the order',
}

/** Questions the pages answer: what is asked, the words of the passage that answers it, and what the script says with its number. */
const KNOWN: { ask: RegExp; passage: RegExp; say: (n: number) => string }[] = [
  { ask: /cost.*ship.*parcel|ship.*parcel.*cost|how much.*parcel/i, passage: /Shipping a parcel costs EUR 6\.50/, say: (n) => `Shipping a parcel costs EUR 6.50 and is free for orders of EUR 150 or more [${n}].` },
  { ask: /cost.*ship.*pallet|ship.*pallet.*cost|how much.*pallet/i, passage: /Shipping a pallet costs EUR 48/, say: (n) => `Shipping a pallet costs EUR 48 [${n}].` },
  { ask: /how long.*parcel/i, passage: /A parcel takes 2 to 3 working days/, say: (n) => `A parcel takes 2 to 3 working days [${n}].` },
  { ask: /return number/i, passage: /You need a return number/, say: (n) => `Yes. You need a return number before you send anything back. Ask the order desk for one and write it on the outside of the parcel [${n}].` },
  { ask: /cancel my order/i, passage: /cancel an order free of charge/, say: (n) => `You can still cancel an order free of charge while its status is Received. You cannot cancel a packed order [${n}].` },
  { ask: /before i sign|sign for/i, passage: /Count the parcels or pallets/, say: (n) => `Count the parcels or pallets and look at the wrapping before you sign, and write anything torn, wet or missing on the delivery note [${n}].` },
]

/** Questions neither the pages nor the order list answer. */
const NOT_COVERED = /forklifts?|public holiday/i

/**
 * Plays the model for the turns of the order desk chat. It looks an order up only with the order number and the
 * postcode together, answers from the row that came back and from the numbered sources, and says that nothing covers
 * the question where that is so. Every turn that is not of this blueprint is declined.
 */
export const orderDeskScript: ChatScript = (turn) => {
  // a follow-up names no table and no collection, so only the one follow-up of the cases is played
  if (turn.kind === 'rewrite') return /^the postcode is 40318$/i.test(turn.message) && /customer: Where is my order QM-20418\?/.test(turn.history) ? 'Where is my order QM-20418? The postcode of the delivery address is 40318.' : undefined
  if (!turn.tables.includes(ORDER_TABLE) || !turn.collections.includes(PAGES)) return undefined
  const source = (words: RegExp) => turn.sources.find((s) => words.test(s.text))
  if (/(talk|speak) to a person/i.test(turn.message)) return chatAnswer('I will ask a colleague of the order desk.', { askedForPerson: true })
  if (/damaged/i.test(turn.question)) return chatAnswer('A colleague of the order desk looks at every report of damaged goods.', { topic: 'damaged' })

  const order = orderNumber(turn.question)
  if (order) {
    const code = postcode(turn.question)
    // no lookup without the postcode. The words for "nothing found" tell the customer what is needed.
    if (!code) return chatNothing('The postcode of the delivery address is missing, so the order list was not asked.')
    const rows = rowsSeen(turn.seen)
    // first step: ask the order list, with both values. A row comes back only when both are right.
    if (!rows) return turn.seen ? chatNothing() : chatTool('table-find', { table: ORDER_TABLE, where: { order_no: order, postcode: code } })
    const row = rows[0]
    // a wrong postcode and an order that does not exist look the same to the customer
    if (!row) return chatNothing('No order has this number and this postcode.')
    // second step: the page that says what the status means, so the customer gets it with its source
    const meaning = source(/Shipped means that the carrier has the goods/)
    if (!meaning && !turn.seen.includes('search-knowledge')) return chatTool('search-knowledge', { base: PAGES, question: `What does the status ${row.status} mean?` })
    return chatAnswer(`${statusWords(row)}${meaning && STATUS_MEANS[row.status] ? ` ${STATUS_MEANS[row.status]} [${meaning.n}].` : ''}`)
  }

  if (NOT_COVERED.test(turn.question)) return chatNothing()
  if (/how long.*return|return.*(how long|time limit)/i.test(turn.question)) {
    // what was agreed with the customer of this conversation comes before the general rule
    const agreed = source(/within 60 days of delivery, as agreed/)
    if (agreed) return chatAnswer(`Harbor Cafe may return unopened goods within 60 days of delivery, as agreed [${agreed.n}].`)
    const rule = source(/return goods within 30 days of delivery/)
    return rule ? chatAnswer(`You can return goods within 30 days of delivery. They must be unopened and in their first packaging [${rule.n}].`) : chatNothing()
  }
  const known = KNOWN.find((k) => k.ask.test(turn.question))
  if (!known) return undefined
  const page = source(known.passage)
  return page ? chatAnswer(known.say(page.n)) : chatNothing()
}

export default defineBlueprint(import.meta.url, {
  fakeModel: chatModel(orderDeskScript),
  setup,
  // a case is one message to the assistant "order-desk"
  start: chatStart('order-desk'),
})
