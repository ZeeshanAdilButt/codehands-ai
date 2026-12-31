import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import { platformFor, prepareWorkspaceForBlueprint, restoreStandIns, seedBlueprint, runBlueprintCase, type Platform } from '@ap/control-api'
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

  it('answers from the documents of the workspace, and stops using one that is switched off', async () => {
    const question = support.cases.find((c) => c.name.startsWith('a password question'))!
    let n = 0
    // another name each time: the same one again is answered with the run it already had
    const ask = async () => {
      const r = await runBlueprintCase(p, support, T, { ...question, name: `${question.name} ${++n}` })
      return (await p.services.runs.get(T, r.runId))!.events.find((e) => e.type === 'node.finished' && e.nodeId === 'find')!.data.output as { found: boolean; passages: { id: string }[] }
    }
    expect((await ask()).passages[0]!.id).toBe('KB-201')
    await p.knowledge.change(T, 'help-center', 'KB-201', { enabled: false }, 'me')
    expect((await ask()).passages.map((x) => x.id)).not.toContain('KB-201')
    await p.knowledge.change(T, 'help-center', 'KB-201', { enabled: true }, 'me')
  })

  it('leaves the documents alone when the example is set up again', async () => {
    await p.knowledge.drop(T, 'help-center', 'KB-102', 'me')
    await prepareWorkspaceForBlueprint(p, support, T)
    expect((await p.knowledge.documents(T, 'help-center')).map((d) => d.id)).not.toContain('KB-102')
  })

  it('still runs a workflow that was deployed when the articles were a table', async () => {
    const old = support.workflowYaml
      .replace('code/search-knowledge', 'code/find-answers').replace('{ base: help-center, max: 4 }', '{ connection: knowledge, max: 3 }')
      .replace('{ question: $.nodes.triage.summary, more: $.trigger.body }', '{ category: $.nodes.triage.category, summary: $.nodes.triage.summary }')
      .replace('$.nodes.find.passages', '$.nodes.find.articles')
    await seedBlueprint(p, support, 'old')
    await p.services.connections.upsert('old', { name: 'knowledge', env: 'live', kind: 'pglite', settings: { instance: 'old:knowledge' }, readOnly: true, rateLimitPerMin: 600 })
    restoreStandIns(p, [support])
    await p.deployWorkflow('old', old)
    const r = await runBlueprintCase(p, support, 'old', support.cases.find((c) => c.name.startsWith('a billing question'))!)
    expect(r.status).toBe('finished')
    const view = (await p.services.runs.get('old', r.runId))!
    expect(view.events.find((e) => e.type === 'node.finished' && e.nodeId === 'find')!.data.output).toMatchObject({ articles: [{ id: 'KB-101' }, { id: 'KB-102' }] })
  })

  it('rewrites a draft that cites an article it was not given', async () => {
    const r = await run('an invented article')
    const view = (await p.services.runs.get(T, r.runId))!
    const retry = view.events.find((e) => e.type === 'node.retried' && e.nodeId === 'draft')
    expect(String(retry?.data.error)).toMatch(/KB-999/)
  })
})
