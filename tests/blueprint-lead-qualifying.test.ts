import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import { platformFor, seedBlueprint, runBlueprintCase, type Platform } from '@ap/control-api'
import lead from '../blueprints/lead-qualifying/index.ts'

let p: Platform
let fakes: Record<string, any>
const T = 'demo'
const run = (name: string) => runBlueprintCase(p, lead, T, lead.cases.find((c) => c.name.startsWith(name))!)

beforeAll(async () => {
  p = await platformFor(lead)
  fakes = (await seedBlueprint(p, lead, T)).fakes
})
afterAll(() => p.close())

describe('lead qualifying blueprint', () => {
  it('tells the sales channel about a hot lead, naming the account owner', async () => {
    await run('a strong lead')
    const msg = fakes.chat.at('/messages').at(-1).body
    expect(msg.channel).toBe('#sales-leads')
    expect(msg.text).toMatch(/Hot lead: Dana Cole \(Globex\), score 100/)
    expect(msg.text).toMatch(/Account owner: Priya/)
  })

  it('files the lead once per email: a second submission updates the same record', async () => {
    await run('a strong lead')
    await runBlueprintCase(p, lead, T, { ...lead.cases[0], name: 'same person again', input: { ...(lead.cases[0].input as object), message: 'Just checking in.', budget: undefined } })
    const filed = fakes.crmApi.at('/leads/dana%40globex.com')
    expect(filed.length).toBe(1)
    expect(filed[0].body.owner).toBe('Priya')
  })

  it('files nothing for spam, and says nothing to sales', async () => {
    const before = fakes.crmApi.records.length
    const chats = fakes.chat.records.length
    const r = await run('spam is dropped')
    expect(r.status).toBe('finished')
    expect(fakes.crmApi.records.some((x: any) => x.body.email === 'seo.master@gmail.com')).toBe(false)
    expect(fakes.crmApi.records.length).toBe(before)
    expect(fakes.chat.records.length).toBe(chats)
  })

  it('corrects a label that disagrees with its score', async () => {
    const r = await run('a label that does not match')
    const view = (await p.services.runs.get(T, r.runId))!
    expect(String(view.events.find((e) => e.type === 'node.retried' && e.nodeId === 'score')?.data.error)).toMatch(/is warm, not hot/)
  })

  it('never writes to the lead: no request goes anywhere but the CRM and the chat', async () => {
    for (const c of lead.cases) await runBlueprintCase(p, lead, T, c)
    const paths = [...fakes.crmApi.requests, ...fakes.chat.requests].map((q: any) => String(q.url).split('/')[1])
    expect(new Set(paths)).toEqual(new Set(['leads', 'messages']))
  })
})
