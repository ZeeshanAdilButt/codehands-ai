/**
 * The rows of a table in a turn that has a customer: the table tools of the assistant see and write only the rows of
 * that customer, whatever the model asks for. On a real platform with real tables. Only the model is a script.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { parseClientTables } from '@ap/core'
import { createPlatform, type Platform } from '@ap/control-api'
import type { AssistantStep, ModelProvider, TableRow } from '@ap/ports'

let p: Platform
/** What the model says next, one entry for each call. When the list is empty it gives a plain answer. */
let replies: unknown[] = []
/** Every prompt the model was given, in order. */
let prompts: string[] = []
const script: ModelProvider = {
  name: 'script', supports: (m) => m === 'script',
  generate: async (r) => {
    prompts.push(r.prompt ?? '')
    const reply = replies.shift() ?? { action: 'answer', answer: 'Done.', found: true }
    return { text: JSON.stringify(reply), json: reply, model: r.model, provider: 'script', tokensIn: 100, tokensOut: 10, costUsd: 0.01 }
  },
}
const W = 'rows'
const TABLES = `
tables:
  cr_orders:
    columns: { order_no: text, customer: text, status: text }
    key: [order_no]
  cr_tickets:
    columns: { id: text, buyer: text, note: text }
    key: [id]
  cr_prices:
    columns: { item: text, price: text }
    key: [item]
  cr_staff:
    columns: { person: text, pay: text }
    key: [person]
  cr_claims:
    columns: { key: text, run_id: text, step: text, at: timestamp, about: json, customer: text }
    key: [key]
`
const SETTINGS = {
  knowledge: [], grounded: false, model: 'script',
  tables: ['cr_orders', 'cr_tickets', 'cr_prices', 'cr_staff', 'cr_claims'],
  // the tickets say whose they are in "buyer", and the price list is the same for everybody
  tableCustomer: { cr_tickets: 'buyer', cr_prices: null },
  tools: ['table-insert', 'table-update', 'table-claim'],
}
const rows = (table: string, where: TableRow = {}) => p.services.clientTables.rows(W, 'live').find(table, { where }).then((r) => r.rows)

/** One turn in which the model calls one tool and then answers. Gives what the tool was called with, what the model read next, and the steps. */
const turn = async (tool: string, input: unknown, customer?: string) => {
  replies = [{ action: 'tool', tool, input }]
  prompts = []
  const r = await p.assistants.ask(W, 'desk', { message: 'Please look.', customer, by: 'test' })
  replies = []
  expect(r.turn.status).toBe('done')
  const called = (await p.services.runs.eventsAfter(W, r.turn.runId!, 0)).filter((e) => e.type === 'call.tool').map((e) => ({ name: (e.data as { name: string }).name, input: (e.data as { input: Record<string, any> }).input }))
  const steps: AssistantStep[] = r.turn.reply!.steps
  return { called, told: prompts[1] ?? '', first: prompts[0] ?? '', step: steps.find((s) => s.kind === 'tool')! }
}

beforeAll(async () => {
  p = await createPlatform({ extraProviders: [script], worker: { retryInMs: 0 } })
  await p.services.admin.ensureTenant(W)
  const defs = parseClientTables(TABLES)
  const plan = await p.services.clientTables.plan(W, 'rows', defs)
  if (plan.refused.length) throw new Error(plan.refused.join('. '))
  await p.services.clientTables.apply(W, 'rows', defs, { hash: plan.hash, by: 'test' })
  const live = p.services.clientTables.rows(W, 'live')
  await live.insert('cr_orders', { order_no: 'A-1', customer: 'cust-a', status: 'sent' })
  await live.insert('cr_orders', { order_no: 'B-1', customer: 'cust-b', status: 'packed zq-b' })
  await live.insert('cr_tickets', { id: 't-a', buyer: 'cust-a', note: 'a note of a' })
  await live.insert('cr_tickets', { id: 't-b', buyer: 'cust-b', note: 'a note of b, zq-b' })
  await live.insert('cr_prices', { item: 'chair', price: '40' })
  await live.insert('cr_staff', { person: 'ana', pay: 'zq-pay' })
  await p.assistants.create(W, { title: 'Desk', settings: SETTINGS }, 'me')
}, 180000)
afterAll(() => p.close())

describe('table-find in a turn of a customer', () => {
  it('gives only the rows of that customer, whatever the model sent for the column', async () => {
    const asked = await turn('table-find', { table: 'cr_orders', where: { customer: 'cust-b' } }, 'cust-a')
    expect(asked.called).toEqual([{ name: 'table-find', input: { table: 'cr_orders', where: { customer: 'cust-a' }, limit: 10 } }])
    expect(asked.told).toContain('"order_no":"A-1"')
    expect(asked.told).not.toContain('zq-b')
    // and with no condition at all
    const all = await turn('table-find', { table: 'cr_orders' }, 'cust-a')
    expect(all.called[0]!.input.where).toEqual({ customer: 'cust-a' })
    expect(all.told).not.toContain('zq-b')
    // the row of the other customer by its key: nothing comes back
    const byKey = await turn('table-find', { table: 'cr_orders', where: { order_no: 'B-1' } }, 'cust-a')
    expect(byKey.called[0]!.input.where).toEqual({ order_no: 'B-1', customer: 'cust-a' })
    expect(byKey.step.found).toBe(0)
    expect(byKey.told).not.toContain('zq-b')
  })

  it('tells the model that it gets only the rows of the customer', async () => {
    const asked = await turn('table-find', { table: 'cr_orders' }, 'cust-a')
    expect(asked.first).toContain('only the rows of the customer of this conversation (every row of: cr_prices), on the tables: cr_orders, cr_tickets, cr_prices, cr_staff, cr_claims')
  })

  it('goes by the column that the setting tableCustomer names for the table', async () => {
    const asked = await turn('table-find', { table: 'cr_tickets', where: { buyer: 'cust-b' } }, 'cust-a')
    expect(asked.called[0]!.input.where).toEqual({ buyer: 'cust-a' })
    expect(asked.told).toContain('a note of a')
    expect(asked.told).not.toContain('zq-b')
  })

  it('reads every row of a table that the settings call shared by all customers (null)', async () => {
    const asked = await turn('table-find', { table: 'cr_prices' }, 'cust-a')
    expect(asked.called).toEqual([{ name: 'table-find', input: { table: 'cr_prices', limit: 10 } }])
    expect(asked.told).toContain('"item":"chair"')
  })
})

describe('a table with no column for the customer and no entry in tableCustomer', () => {
  it('is not read in a turn of a customer, and the model is told why in plain words', async () => {
    const asked = await turn('table-find', { table: 'cr_staff' }, 'cust-a')
    const why = 'the table "cr_staff" is not set up for customers: it has no column "customer" that says whose a row is, so it is not read or written in a conversation of a customer'
    expect(asked.step).toEqual({ kind: 'tool', name: 'table-find', detail: `refused: ${why}` })
    expect(asked.told).toContain(why)
    expect(asked.told).not.toContain('zq-pay')
  })

  it('is not written to either', async () => {
    const asked = await turn('table-insert', { table: 'cr_staff', row: { person: 'planted', pay: '1' } }, 'cust-a')
    expect(asked.step.detail).toMatch(/^refused: the table "cr_staff" is not set up for customers/)
    expect((await rows('cr_staff')).map((r) => r.person)).toEqual(['ana'])
  })
})

describe('table-insert in a turn of a customer', () => {
  it('writes the row as a row of that customer, whatever the model sent for the column', async () => {
    const asked = await turn('table-insert', { table: 'cr_orders', row: { order_no: 'A-2', customer: 'cust-b', status: 'new' } }, 'cust-a')
    expect(asked.called[0]!.input.row).toEqual({ order_no: 'A-2', customer: 'cust-a', status: 'new' })
    expect(await rows('cr_orders', { order_no: 'A-2' })).toEqual([{ order_no: 'A-2', customer: 'cust-a', status: 'new' }])
  })
})

describe('table-update in a turn of a customer', () => {
  it('changes no row of another customer', async () => {
    const asked = await turn('table-update', { table: 'cr_orders', key: { order_no: 'B-1' }, set: { status: 'cancelled' } }, 'cust-a')
    expect(asked.called[0]!.input).toEqual({ table: 'cr_orders', key: { order_no: 'B-1' }, set: { status: 'cancelled' }, where: { customer: 'cust-a' } })
    expect(asked.told).toContain('tool table-update answered: {"updated":false}')
    expect(await rows('cr_orders', { order_no: 'B-1' })).toEqual([{ order_no: 'B-1', customer: 'cust-b', status: 'packed zq-b' }])
  })

  it('changes a row of its own customer, and never whose the row is', async () => {
    const asked = await turn('table-update', { table: 'cr_orders', key: { order_no: 'A-1' }, set: { status: 'returned', customer: 'cust-b' }, where: { customer: 'cust-b' } }, 'cust-a')
    expect(asked.called[0]!.input).toEqual({ table: 'cr_orders', key: { order_no: 'A-1' }, set: { status: 'returned' }, where: { customer: 'cust-a' } })
    expect(asked.told).toContain('tool table-update answered: {"updated":true}')
    expect(await rows('cr_orders', { order_no: 'A-1' })).toEqual([{ order_no: 'A-1', customer: 'cust-a', status: 'returned' }])
  })

  it('cannot reach the rows of other customers with a key that fits many rows, or with the column written in another case', async () => {
    const live = p.services.clientTables.rows(W, 'live')
    await live.insert('cr_orders', { order_no: 'A-9', customer: 'cust-a', status: 'open' })
    await live.insert('cr_orders', { order_no: 'B-9', customer: 'cust-b', status: 'open' })
    const before = await rows('cr_orders')
    // "every open order": one of them is the customer's own, so the look before the change finds a row. The table
    // itself changes a row only by its whole key, so no row is changed, and the model is told why
    const many = await turn('table-update', { table: 'cr_orders', key: { status: 'open' }, set: { status: 'cancelled' } }, 'cust-a')
    expect(many.told).toContain('the key to update is exactly order_no')
    // the key names the other customer outright
    const named = await turn('table-update', { table: 'cr_orders', key: { order_no: 'B-9', customer: 'cust-b' }, set: { status: 'cancelled' } }, 'cust-a')
    expect(named.told).toContain('tool table-update answered: {"updated":false}')
    // a column of another name is no column of the table: nothing is changed, and the owner stays
    const cased = await turn('table-update', { table: 'cr_orders', key: { order_no: 'A-9' }, set: { Customer: 'cust-b' } }, 'cust-a')
    expect(cased.told).toMatch(/has no column \\?"Customer\\?"/)
    expect(await rows('cr_orders')).toEqual(before)
  })
})

describe('table-claim in a turn of a customer', () => {
  it('writes the row as a row of that customer, and gives another customer nothing of it', async () => {
    const first = await turn('table-claim', { table: 'cr_claims', key: 'refund-7', about: { note: 'zq-claim of a' } }, 'cust-a')
    expect(first.called[0]!.input).toEqual({ table: 'cr_claims', key: 'refund-7', about: { note: 'zq-claim of a' }, where: { customer: 'cust-a' } })
    expect(await rows('cr_claims', { key: 'refund-7' })).toMatchObject([{ key: 'refund-7', customer: 'cust-a', about: { note: 'zq-claim of a' } }])
    // the other customer asks for the same key: it is taken, and nothing of the row is told
    const other = await turn('table-claim', { table: 'cr_claims', key: 'refund-7', about: { note: 'of b' }, where: { customer: 'cust-a' } }, 'cust-b')
    expect(other.called[0]!.input.where).toEqual({ customer: 'cust-b' })
    expect(other.step.detail).toContain('failed:')
    expect(other.told).toContain('is taken and cannot be read')
    expect(other.told).not.toContain('zq-claim')
    expect(await rows('cr_claims', { key: 'refund-7' })).toMatchObject([{ customer: 'cust-a', about: { note: 'zq-claim of a' } }])
    // the customer it belongs to finds its own row again
    const again = await turn('table-claim', { table: 'cr_claims', key: 'refund-7', about: { note: 'again' } }, 'cust-a')
    expect(again.told).toContain('zq-claim of a')
  })
})

describe('a turn with no customer (a person of the team, or an assistant for the client\'s own people)', () => {
  it('is not narrowed: every row is read, and a table with no column for the customer too', async () => {
    const orders = await turn('table-find', { table: 'cr_orders', where: { customer: 'cust-b' } })
    expect(orders.called).toEqual([{ name: 'table-find', input: { table: 'cr_orders', where: { customer: 'cust-b' }, limit: 10 } }])
    expect(orders.told).toContain('zq-b')
    expect(orders.first).not.toContain('only the rows of the customer')
    const staff = await turn('table-find', { table: 'cr_staff' })
    expect(staff.told).toContain('zq-pay')
  })

  it('does not pass on a "where" that the model wrote for a tool that writes', async () => {
    const asked = await turn('table-update', { table: 'cr_tickets', key: { id: 't-b' }, set: { note: 'seen' }, where: { buyer: 'nobody' } })
    expect(asked.called[0]!.input).toEqual({ table: 'cr_tickets', key: { id: 't-b' }, set: { note: 'seen' } })
    expect(await rows('cr_tickets', { id: 't-b' })).toMatchObject([{ note: 'seen' }])
  })
})
