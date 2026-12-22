import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import { platformFor, seedBlueprint, runBlueprintCase, type Platform } from '@ap/control-api'
import invoiceMatching from '../blueprints/invoice-matching/index.ts'

let p: Platform
let fakes: Record<string, any>
const T = 'demo'
const run = (name: string) => runBlueprintCase(p, invoiceMatching, T, invoiceMatching.cases.find((c) => c.name.startsWith(name))!)

beforeAll(async () => {
  p = await platformFor(invoiceMatching)
  fakes = (await seedBlueprint(p, invoiceMatching, T)).fakes
})
afterAll(() => p.close())

describe('invoice matching blueprint', () => {
  it('posts nothing until a person approves a mismatch', async () => {
    const before = fakes.accounting.records.length
    const r = await run('an invoice for a purchase order that does not exist')
    expect(r.status).toBe('waiting')
    expect(fakes.accounting.records.length).toBe(before)
  })

  it('posts a matching invoice once, with the match result attached', async () => {
    const before = fakes.accounting.at('/bills').length
    const r = await run('a matching invoice')
    expect(r.ok, r.problems.join('; ')).toBe(true)
    const bills = fakes.accounting.at('/bills')
    expect(bills.length).toBe(before + 1)
    expect(bills.at(-1).body).toMatchObject({ invoiceNumber: 'INV-7781', matched: true, total: 130 })
  })

  it('names the exact reason in the review a person sees', async () => {
    const r = await run('invoiced quantity above what was received')
    const open = (await p.services.runs.openReviews(T)).find((x) => x.runId === r.runId)!
    expect(open.data.problems).toEqual(['PLATE-200: invoiced 20, only 10 received'])
  })

  it('reads a decimal comma again after feedback', async () => {
    const r = await run('a decimal comma')
    const view = (await p.services.runs.get(T, r.runId))!
    expect(view.events.some((e) => e.type === 'node.retried' && e.nodeId === 'read')).toBe(true)
  })

  it('never posts the same run twice when the post box repeats with the same key', async () => {
    const r = await run('a matching invoice')
    const key = fakes.accounting.requests.filter((q: any) => q.idempotencyKey).at(-1).idempotencyKey
    const before = fakes.accounting.records.length
    const again = await fakes.accounting.request({ method: 'POST', url: '/bills', idempotencyKey: key, body: {} })
    expect(again.status).toBe(200)
    expect(fakes.accounting.records.length).toBe(before)
    expect(r.ok).toBe(true)
  })
})
