import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { parseClientTables } from '@ap/core'
import { createPlatform, type Platform } from '@ap/control-api'
import { deploy, runOnce, T } from './helpers.ts'

/** code/claim-once: the same order in a second email, a changed one, two at the same moment, and a crash after the claim. */
const TABLES = parseClientTables(`
tables:
  order_claims:
    columns: { key: text, run_id: text, step: text, at: timestamp, about: json }
    key: [key]
`)
const FLOW = `
workflow: claims
nodes:
  email: { use: triggers/email }
  seen: { use: code/claim-once, config: { table: order_claims }, in: { who: $.trigger.from, number: $.trigger.subject, about: ABOUT } }
edges:
  - email -> seen
`
const about = (qty: number) => `{ lines: [{ item: NW-CAB-3C15, qty: ${qty} }], total: ${qty * 2} }`
const mail = (subject: string) => ({ messageId: `<${Math.random()}@test>`, from: 'mia@brannan.example', subject, body: '' })

describe('claim once', () => {
  let p: Platform
  const run = async (subject: string, qty = 200) => {
    await deploy(p, FLOW.replace('ABOUT', about(qty)))
    const v = await runOnce(p, 'claims', mail(subject))
    const seen = v.nodes.find((n) => n.nodeId === 'seen')!
    return { runId: v.run.id, port: seen.port, why: (seen.output as { why: string[] }).why }
  }
  beforeAll(async () => {
    p = await createPlatform({ worker: { retryInMs: 0 } })
    await p.services.admin.ensureTenant(T)
    const plan = await p.services.clientTables.plan(T, 'test', TABLES)
    await p.services.clientTables.apply(T, 'test', TABLES, { hash: plan.hash })
  }, 60_000)
  afterAll(() => p.close())

  it('lets the first one through, and names it when the same comes again', async () => {
    const first = await run('BE-1')
    expect(first).toMatchObject({ port: 'new', why: [] })
    const second = await run('be-1 ')
    expect(second.port).toBe('same')
    expect(second.why[0]).toContain(first.runId.slice(-8))
  })

  it('says what is different', async () => {
    await run('BE-2', 200)
    const second = await run('BE-2', 300)
    expect(second.port).toBe('changed')
    expect(second.why.slice(1)).toEqual(['Line 1, NW-CAB-3C15: 200 before, 300 now', 'The total: 400.00 before, 600.00 now'])
  })

  it('names a line without a quantity by what it is', async () => {
    const line = async (item: string) => {
      await deploy(p, FLOW.replace('ABOUT', `{ lines: [{ item: ${item} }] }`))
      return (await runOnce(p, 'claims', mail('BE-2b'))).nodes.find((n) => n.nodeId === 'seen')!.output as { why: string[] }
    }
    await line('a broken window')
    expect((await line('water in the hall')).why.slice(1)).toEqual(['Line 1: a broken window before, water in the hall now'])
  })

  it('gives it to one of two that come at the same moment', async () => {
    await deploy(p, FLOW.replace('ABOUT', about(1)))
    const both = await Promise.all([runOnce(p, 'claims', mail('BE-3')), runOnce(p, 'claims', mail('BE-3'))])
    expect(both.map((v) => v.nodes.find((n) => n.nodeId === 'seen')!.port).sort()).toEqual(['new', 'same'])
  })

  it('knows its own row when the box is tried again after a crash', async () => {
    const tool = p.tools.get('table-claim')!
    const scope = { tenantId: T, workflow: 'claims', nodeId: 'seen', environment: 'live' as const, runId: 'r-1', step: 's-1' }
    const deps = { documents: p.documents, tables: p.services.clientTables.rows(T, 'live') }
    const input = { table: 'order_claims', key: 'x / be-4', about: {} }
    expect(await tool.call(input, { ...deps, scope })).toMatchObject({ mine: true })
    expect(await tool.call(input, { ...deps, scope })).toMatchObject({ mine: true })
    expect(await tool.call(input, { ...deps, scope: { ...scope, step: 's-2' } })).toMatchObject({ mine: false, runId: 'r-1' })
  })

  it('answers a replay from the record', async () => {
    const first = await run('BE-5')
    const again = await p.engine.replay({ tenantId: T, sourceRunId: first.runId })
    const v = (await p.services.runs.get(T, again.runId))!
    expect(v.nodes.find((n) => n.nodeId === 'seen')!.port).toBe('new')
  })

  it('goes on in a replay that asks something else, and writes nothing', async () => {
    await deploy(p, FLOW.replace('ABOUT', about(5)))
    const first = await runOnce(p, 'claims', mail('BE-6'))
    await deploy(p, FLOW.replace('ABOUT', about(6)))
    const rows = async () => (await p.services.clientTables.rows(T, 'live').find('order_claims')).rows
    const before = await rows()
    const bundleId = (await p.services.deployments.labels(T, 'claims')).live!.bundleId
    const again = await p.engine.replay({ tenantId: T, sourceRunId: first.run.id, bundleId })
    const v = (await p.services.runs.get(T, again.runId))!
    expect(v.nodes.find((n) => n.nodeId === 'seen')).toMatchObject({ status: 'ok', port: 'new' })
    expect(await rows()).toEqual(before)
  })
})
