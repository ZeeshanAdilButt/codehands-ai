import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import { platformFor, seedBlueprint, runBlueprintCase, type Platform } from '@ap/control-api'
import support from '../blueprints/support-ticket-triage/index.ts'

let p: Platform
let fakes: Record<string, any>
const T = 'demo'
const run = (name: string) => runBlueprintCase(p, support, T, support.cases.find((c) => c.name.startsWith(name))!)

beforeAll(async () => {
  p = await platformFor(support)
  fakes = (await seedBlueprint(p, support, T)).fakes
})
afterAll(() => p.close())

describe('support ticket triage blueprint', () => {
  it('only ever writes suggestions to the help desk, never anything else', async () => {
    for (const c of support.cases) await runBlueprintCase(p, support, T, c)
    expect(fakes.helpdesk.records.length).toBeGreaterThan(0)
    expect(new Set(fakes.helpdesk.records.map((r: any) => r.path))).toEqual(new Set(['/suggested-replies']))
    expect(fakes.helpdesk.records.every((r: any) => r.body.kind === 'suggested-reply')).toBe(true)
  })

  it('puts the senior agent edit on the escalated ticket, assigned to senior support', async () => {
    await run('senior support fixes the reply')
    const rec = fakes.helpdesk.records.find((r: any) => r.body.assignTo === 'senior-support')
    expect(rec.body.reply).toBe('We are on it right now. Calling you in 10 minutes.')
  })

  it('does not suggest anything for an urgent ticket until a person answers', async () => {
    const r = await run('an outage goes to senior support')
    expect(r.status).toBe('waiting')
    expect(fakes.helpdesk.records.some((x: any) => x.body.ticketRef === '<t3@shop.example>')).toBe(false)
  })

  it('does not find unpublished articles', async () => {
    const rows = await fakes.knowledge.query("select id from kb_articles where published and title like '%retired%'")
    expect(rows).toEqual([])
  })

  it('rewrites a draft that cites an article it was not given', async () => {
    const r = await run('an invented article')
    const view = (await p.services.runs.get(T, r.runId))!
    const retry = view.events.find((e) => e.type === 'node.retried' && e.nodeId === 'draft')
    expect(String(retry?.data.error)).toMatch(/KB-999/)
  })
})
