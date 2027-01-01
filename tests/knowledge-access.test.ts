import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { z } from 'zod'
import { defineComponent } from '@ap/components'
import { createPlatform, type Platform } from '@ap/control-api'
import { PolicyBlocked } from '@ap/core'
import { refusal } from '@ap/documents'
import type { ToolScope } from '@ap/ports'
import { T } from './helpers.ts'

const WF = (name: string) => `
workflow: ${name}
nodes:
  start: { use: triggers/question }
  find: { use: code/search-knowledge, config: { base: contracts }, in: { question: $.trigger.question }, tries: 3 }
edges:
  - start -> find
`
const question = defineComponent({
  kind: 'trigger', name: 'triggers/question', config: z.object({}), input: z.object({ question: z.string() }).passthrough(), output: z.object({ question: z.string() }),
  async run({ input }) { return { question: input.question } },
})
let p: Platform
const scope = (workflow: string, customer?: string): ToolScope => ({ tenantId: T, workflow, nodeId: 'find', ...(customer ? { customer } : {}) })
/** A run of a workflow as the engine starts it, for a customer or for none. */
const run = async (workflow: string, customer?: string, input: Record<string, unknown> = {}) => {
  const { runId } = await p.engine.createRun({ tenantId: T, workflow, input: { question: 'notice period', ...input }, triggerKind: 'api', ...(customer ? { customer } : {}) })
  await p.engine.process(T, runId)
  const v = (await p.services.runs.get(T, runId))!
  return { v, find: v.nodes.find((n: any) => n.nodeId === 'find') as any }
}

beforeAll(async () => {
  p = await createPlatform({ components: [question], worker: { retryInMs: 0 } })
  await p.services.admin.ensureTenant(T)
  await p.knowledge.create(T, { title: 'Handbook' }, 'me')
  await p.knowledge.add(T, 'handbook', { title: 'Leave', data: 'The notice period for leave is 2 weeks.' }, 'me')
  await p.knowledge.create(T, { title: 'Secret contract notes', name: 'contracts', customer: 'northwind', details: { owner: 'Legal desk' } }, 'me')
  await p.knowledge.add(T, 'contracts', { title: 'Supply contract', data: 'The notice period of the supply contract is 90 days.' }, 'me')
  await p.knowledge.create(T, { title: 'Team only', access: { workflows: ['answer'] } }, 'me')
  await p.knowledge.add(T, 'team-only', { title: 'Rota', data: 'The notice period for a shift swap is 3 days.' }, 'me')
  for (const name of ['answer', 'other-flow']) await p.deployWorkflow(T, WF(name))
})
afterAll(() => p.close())

describe('whose a collection is and who may search it', () => {
  it('is open to every workflow and belongs to the client until it is said otherwise', async () => {
    expect(await p.knowledge.get(T, 'handbook')).toMatchObject({ customer: null, access: { workflows: null, readers: 'everyone' }, details: {}, api: false })
    // as a base made before these columns were there has it
    expect((await p.root.forTenant(T).query(`select customer, access, details, api from knowledge_bases where name = 'handbook'`))[0]).toEqual({ customer: null, access: null, details: {}, api: false })
    expect((await p.knowledge.reader(scope('any-flow')).search('handbook', 'notice period')).found).toBe(true)
  })
  it('keeps the customer, the access, the details and the switch for other products', async () => {
    expect(await p.knowledge.get(T, 'contracts')).toMatchObject({ customer: 'northwind', access: { workflows: null, readers: 'everyone' }, details: { owner: 'Legal desk' }, api: false })
    const b = await p.knowledge.configure(T, 'handbook', { access: { readers: 'builders' }, details: { language: 'en' }, api: true }, 'me')
    expect(b).toMatchObject({ customer: null, access: { workflows: null, readers: 'builders' }, details: { language: 'en' }, api: true })
    // one part at a time: what is not given stays
    expect(await p.knowledge.configure(T, 'handbook', { access: { workflows: ['answer', ' answer ', ''] } }, 'me')).toMatchObject({ access: { workflows: ['answer'], readers: 'builders' }, api: true, details: { language: 'en' } })
    expect(await p.knowledge.configure(T, 'handbook', { settings: { search: { take: 5 } } }, 'me')).toMatchObject({ access: { workflows: ['answer'], readers: 'builders' }, api: true })
    expect(await p.knowledge.configure(T, 'handbook', { access: { workflows: null, readers: 'everyone' }, api: false, customer: 'acme' }, 'me')).toMatchObject({ customer: 'acme', access: { workflows: null, readers: 'everyone' }, api: false })
    expect(await p.knowledge.configure(T, 'handbook', { customer: null }, 'me')).toMatchObject({ customer: null })
    const log = await p.root.forTenant(T).query(`select detail from audit_log where target = 'handbook' and action = 'knowledge.access' order by id`)
    expect(log.at(-1)!.detail).toEqual({ customer: null, access: { workflows: null, readers: 'everyone' }, api: false })
  })
})

describe('reading through the scope of a run', () => {
  it('refuses a run of another customer or of none, with words and no content', async () => {
    const mine = await p.knowledge.reader(scope('answer', 'northwind')).search('contracts', 'notice period')
    expect(mine.passages[0]!.text).toContain('90 days')
    for (const [who, words] of [[undefined, /this run is for no customer/], ['acme', /this run is for another customer/]] as const) {
      const e = await p.knowledge.reader(scope('answer', who)).search('contracts', 'notice period').catch((x) => x)
      expect(e).toBeInstanceOf(PolicyBlocked)
      expect(e.message).toMatch(words)
      // nothing of the base is in the refusal: not its title, its customer or its words
      expect(JSON.stringify({ ...e, message: e.message })).not.toMatch(/northwind|Secret|90 days|Supply/)
      expect(e).not.toHaveProperty('passages')
    }
  })
  it('refuses a workflow that is not on the list', async () => {
    expect((await p.knowledge.reader(scope('answer')).search('team-only', 'shift swap')).found).toBe(true)
    const e = await p.knowledge.reader(scope('other-flow')).search('team-only', 'shift swap').catch((x) => x)
    expect(e).toBeInstanceOf(PolicyBlocked)
    expect(e.message).toBe('The workflow "other-flow" is not on the list of workflows that may search the collection "team-only". It was not searched.')
    // an empty list closes it to every workflow
    await p.knowledge.configure(T, 'team-only', { access: { workflows: [] } }, 'me')
    await expect(p.knowledge.reader(scope('answer')).search('team-only', 'shift swap')).rejects.toThrow(/not on the list/)
    await p.knowledge.configure(T, 'team-only', { access: { workflows: ['answer'] } }, 'me')
  })
  it('asks for both when a collection has a customer and a list', async () => {
    expect(refusal('b', 'northwind', { workflows: ['answer'], readers: 'everyone' }, { workflow: 'answer', customer: 'northwind' })).toBeUndefined()
    expect(refusal('b', 'northwind', { workflows: ['answer'], readers: 'everyone' }, { workflow: 'other-flow', customer: 'northwind' })).toMatch(/not on the list/)
    expect(refusal('b', 'northwind', { workflows: ['answer'], readers: 'everyone' }, { workflow: 'answer' })).toMatch(/belongs to one customer/)
    // who may open it in the console is not a matter for a run
    expect(refusal('b', null, { workflows: null, readers: 'builders' }, { workflow: 'answer' })).toBeUndefined()
  })
  it('lists the collections a scope may read', async () => {
    const names = async (workflow: string, customer?: string) => (await p.knowledge.reader(scope(workflow, customer)).bases!()).map((b) => b.name)
    expect(await names('other-flow')).toEqual(['handbook'])
    expect(await names('answer')).toEqual(['handbook', 'team-only'])
    expect(await names('other-flow', 'acme')).toEqual(['handbook'])
    expect(await p.knowledge.reader(scope('answer', 'northwind')).bases!()).toEqual([{ name: 'handbook', title: 'Handbook' }, { name: 'contracts', title: 'Secret contract notes', customer: 'northwind' }, { name: 'team-only', title: 'Team only' }])
  })
  it('still says that a collection is not there', async () => {
    await expect(p.knowledge.reader(scope('answer')).search('nothing', 'x')).rejects.toThrow(/no knowledge base called "nothing"/)
  })
})

describe('a run that searches a collection of one customer', () => {
  it('finds for that customer, and the customer is the one the engine gave the run', async () => {
    const ok = await run('answer', 'northwind')
    expect(ok.v.run.status).toBe('finished')
    expect(ok.find.output).toMatchObject({ found: true, passages: [{ document: 'supply-contract' }] })

    for (const who of [undefined, 'acme']) {
      // a customer named in the input of the run is only data
      const no = await run('answer', who, { customer: 'northwind', scope: { customer: 'northwind' } })
      expect(no.v.run).toMatchObject({ status: 'failed', error: expect.stringMatching(/belongs to one customer/) })
      expect(no.find.output ?? null).toBeNull()
      // a refusal is final: the box is not tried again, although it may try three times
      expect(no.v.events.filter((e) => e.type === 'node.retried')).toEqual([])
      expect(no.find).toMatchObject({ status: 'failed', attempt: 1 })
      expect(JSON.stringify(no.v)).not.toContain('90 days')
    }
  })
  it('keeps to the list of workflows, and a replay of an earlier run still has what it found', async () => {
    const before = await run('other-flow', 'northwind')
    expect(before.find.output).toMatchObject({ found: true })
    await p.knowledge.configure(T, 'contracts', { access: { workflows: ['answer'] } }, 'me')
    expect((await run('answer', 'northwind')).v.run.status).toBe('finished')
    expect((await run('other-flow', 'northwind')).v.run).toMatchObject({ status: 'failed', error: expect.stringMatching(/workflow "other-flow" is not on the list/) })
    // the record of the earlier run holds the passages, and a replay reads the record, not the collection
    const again = await p.engine.replay({ tenantId: T, sourceRunId: before.v.run.id })
    expect(again.status).toBe('finished')
    expect(((await p.services.runs.get(T, again.runId))!.nodes.find((n: any) => n.nodeId === 'find') as any).output).toEqual(before.find.output)
  })
})
