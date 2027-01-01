/**
 * Review, second round, security: the review of a handed-over turn of an assistant that a blueprint made. The fix of
 * the first round changed the workflow an assistant gets by itself. The workflow of the order desk blueprint still
 * gives the whole reply of the assistant box to the person box, so the review that everybody with a seat may read
 * holds the passages that were read (also of the collection of one customer) and every step of the turn.
 *
 * Real platform, the blueprint as it is seeded. Only the model is played by the script of the blueprint.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { createApp, platformFor, seedBlueprint, type Platform } from '@ap/control-api'
import orderDesk from '../blueprints/order-desk-assistant/index.ts'

let p: Platform
let app: ReturnType<typeof createApp>
const T = 'demo'

/** Every name of a field in a value, however deep. */
const fieldsOf = (value: unknown, into = new Set<string>()): Set<string> => {
  if (Array.isArray(value)) for (const v of value) fieldsOf(v, into)
  else if (value && typeof value === 'object') for (const [k, v] of Object.entries(value)) fieldsOf(v, into.add(k))
  return into
}

beforeAll(async () => {
  p = await platformFor(orderDesk)
  app = createApp(p, { apiKey: 'k-test' })
  await seedBlueprint(p, orderDesk, T)
}, 180000)
afterAll(() => p.close())

describe('the review of a handed-over turn of the order desk blueprint, read by client staff', () => {
  it('holds the question, what the customer was told and the titles of the documents, and no passage or step', async () => {
    const r = await p.assistants.ask(T, 'order-desk', { message: 'I want to make a complaint. How long do I have to return goods?', customer: 'harbor-cafe', by: 'test' })
    expect(r.turn.reply?.handover).toBeTruthy()
    const open = await app.request('/v1/reviews', { headers: { authorization: 'Bearer k-test', 'x-tenant-id': T, 'x-role': 'client-staff' } })
    expect(open.status).toBe(200)
    const mine = ((await open.json()) as { runId: string; data: unknown }[]).find((v) => v.runId === r.turn.runId)!
    expect(mine).toBeDefined()
    const fields = fieldsOf(mine.data)
    // how the turn was made: every call, with what it was called with and what came back
    expect.soft([...fields]).not.toContain('steps')
    // the passages that the search read out, with their text
    expect.soft([...fields]).not.toContain('text')
    // among them what was agreed with this one customer
    expect.soft(JSON.stringify(mine.data)).not.toContain('"base":"harbor-cafe-terms"')
    expect.soft([...fields].sort()).toEqual(['answer', 'question', 'sources'])
  })
})
