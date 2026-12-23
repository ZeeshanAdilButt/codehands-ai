import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import { z } from 'zod'
import { defineComponent, library } from '@ap/components'
import type { Platform } from '@ap/control-api'
import { msgTrigger, qualityModel, sorter, BASE_PROMPT, TRIAGE_YAML } from './quality-helpers.ts'
import { deploy, miniPlatform, T } from './helpers.ts'

/** Scoring a test case that was written by hand or imported: it has no recorded run to answer outside calls from. */

const lookup = defineComponent({
  kind: 'code', name: 'code/lookup', config: z.object({ tries: z.number().default(1), on_fail: z.string().optional() }), connections: ['crm'],
  input: z.object({ text: z.string() }), output: z.object({ found: z.boolean() }),
  async run({ ctx }) {
    const rows = await (await ctx.connections.database('crm')).query('select 1')
    return { found: rows.length > 0 }
  },
})

/** Catches its own lookup error: the run finishes, so only the record of the unanswered call can stop a pass. */
const forgiving = defineComponent({
  kind: 'code', name: 'code/forgiving', config: z.object({}), connections: ['crm'],
  input: z.object({ text: z.string() }), output: z.object({ found: z.boolean() }),
  async run({ ctx }) {
    try {
      await (await ctx.connections.database('crm')).query('select 1')
      return { found: true }
    } catch {
      return { found: false }
    }
  },
})

const post = defineComponent({
  kind: 'action', name: 'actions/post', config: z.object({}), connections: ['erp'],
  input: z.object({ text: z.string() }), output: z.object({ status: z.number() }),
  async run({ ctx }) {
    const r = await (await ctx.connections.http('erp')).request({ method: 'POST', url: '/orders', body: {} })
    return { status: r.status }
  },
})

/** An Action box that reads before it writes: a stand-in may answer the write, never the read. */
const readHttp = defineComponent({
  kind: 'action', name: 'actions/read-http', config: z.object({}), connections: ['erp'],
  input: z.object({ text: z.string() }), output: z.object({ status: z.number() }),
  async run({ ctx }) {
    const r = await (await ctx.connections.http('erp')).request({ method: 'GET', url: '/stock' })
    return { status: r.status }
  },
})

const readDb = defineComponent({
  kind: 'action', name: 'actions/read-db', config: z.object({}), connections: ['crm'],
  input: z.object({ text: z.string() }), output: z.object({ found: z.boolean() }),
  async run({ ctx }) {
    const rows = await (await ctx.connections.database('crm')).query('  SELECT id from customers')
    return { found: rows.length > 0 }
  },
})

const writeDb = defineComponent({
  kind: 'action', name: 'actions/write-db', config: z.object({}), connections: ['crm'],
  input: z.object({ text: z.string() }), output: z.object({ done: z.boolean() }),
  async run({ ctx }) {
    await (await ctx.connections.database('crm')).query('insert into notes (text) values ($1) returning id', ['x'])
    return { done: true }
  },
})

const flow = (name: string, use: string, extra = '') => `
workflow: ${name}
nodes:
  start: { use: triggers/msg }
  box: { use: ${use}, in: { text: $.trigger.text }${extra} }
edges:
  - start -> box
`

const ASK = `
workflow: asking
nodes:
  start: { use: triggers/msg }
  person: { use: reviews/person, in: { data: $.trigger } }
edges:
  - start -> person
`

let p: Platform
const bundle: Record<string, string> = {}

beforeAll(async () => {
  const review = library.find((c) => c.name === 'reviews/person')!
  p = await miniPlatform([msgTrigger, sorter, review, lookup, forgiving, post, readHttp, readDb, writeDb], { fakeModel: qualityModel })
  await p.services.prompts.addVersion(T, 'sort.main', BASE_PROMPT)
  for (const y of [TRIAGE_YAML, flow('looking', 'code/lookup'), flow('skipping', 'code/lookup', ', config: { on_fail: skip }'), flow('forgiving', 'code/forgiving'), flow('posting', 'actions/post'), flow('getting', 'actions/read-http'), flow('selecting', 'actions/read-db'), flow('inserting', 'actions/write-db'), ASK]) {
    const b = await deploy(p, y)
    bundle[b.workflow] = b.id
  }
})
afterAll(() => p.close())

const add = (workflow: string, name: string, expected: unknown, input: unknown = { text: 'refund please' }) => p.services.tests.addCase(T, workflow, { name, input, expected })
const score = (workflow: string) => p.services.tests.scoreBundle(T, workflow, bundle[workflow])
const runRow = async (id: string) => (await p.root.forTenant(T).query('select mode, status, parent_run_id from runs where id = $1', [id]))[0]

describe('scoring a case with no recording', () => {
  it('runs the version on the input and compares the result, without touching live runs', async () => {
    const good = await add('triage', 'refund', { nodes: { box: {}, sort: { label: 'refund' } } })
    const bad = await add('triage', 'wrong', { nodes: { sort: { label: 'refund' } } }, { text: 'hello' })
    const r = await score('triage')
    const by = Object.fromEntries(r.results.map((x) => [x.caseId, x]))
    expect(by[good]).toMatchObject({ score: 1, status: 'finished', recorded: false })
    expect(by[bad]).toMatchObject({ score: 0, status: 'finished', misses: ['nodes.sort.label'], recorded: false })
    expect(r.score).toBe(0.5)
    expect(await runRow(by[good].runId!)).toMatchObject({ mode: 'replay', parent_run_id: null })
    const matrix = await p.services.tests.matrix(T, 'triage')
    expect(matrix.results[bundle.triage][good]).toMatchObject({ score: 1, recorded: false })
  })

  it('says why when the input does not fit the workflow', async () => {
    await p.root.forTenant(T).query('delete from test_cases')
    await add('triage', 'no text', { nodes: { sort: { label: 'refund' } } }, { other: 1 })
    const r = await score('triage')
    expect(r.score).toBe(0)
    expect(r.results[0]).toMatchObject({ status: 'failed' })
    expect(r.results[0].misses[0]).toMatch(/input is not valid/)
  })

  for (const [workflow, box] of [['looking', 'box'], ['skipping', 'box'], ['forgiving', 'box'], ['asking', 'person']] as const) {
    it(`never passes "${workflow}": it needs an answer only a recording has`, async () => {
      // the expected output is exactly what a swallowed lookup would give, so only the marker stops a pass
      await add(workflow, 'needs outside', { nodes: { box: { found: false }, person: { decision: 'approved' } } })
      const r = await score(workflow)
      expect(r.score).toBe(0)
      expect(r.results[0]).toMatchObject({ score: 0, status: 'needs_recording', recorded: false })
      expect(r.results[0].misses[0]).toContain(`box "${box}"`)
      expect(r.results[0].misses[0]).toMatch(/no recording/)
    })
  }

  it('cannot be turned into a recorded case by marking its scoring run correct', async () => {
    await p.root.forTenant(T).query('delete from test_cases')
    await add('forgiving', 'needs outside', { nodes: { box: { found: false } } })
    const run = (await score('forgiving')).results[0].runId!
    expect(await runRow(run)).toMatchObject({ mode: 'replay', status: 'finished' })
    await expect(p.services.tests.createCaseFromRun(T, run, { name: 'from a replay' })).rejects.toThrow(/live run/)
    expect((await p.root.forTenant(T).query('select name from test_cases')).map((c) => c.name)).toEqual(['needs outside'])
  })

  for (const [workflow, expected] of [['getting', { status: 202 }], ['selecting', { found: false }]] as const) {
    it(`never passes "${workflow}": an Action box's read gets no made-up answer`, async () => {
      await add(workflow, 'reads', { nodes: { box: expected } })
      const r = await score(workflow)
      expect(r.results[0]).toMatchObject({ score: 0, status: 'needs_recording' })
    })
  }

  it('answers an Action box\'s database write with a stand-in', async () => {
    await add('inserting', 'insert', { nodes: { box: { done: true } } })
    expect((await score('inserting')).results[0]).toMatchObject({ score: 1, status: 'finished' })
  })

  it('writes nothing: an action gets a stand-in answer and opens no review', async () => {
    const id = await add('posting', 'post', { nodes: { box: { status: 202 } } })
    const r = await score('posting')
    expect(r.results.find((x) => x.caseId === id)).toMatchObject({ score: 1, status: 'finished' })
    expect(await p.root.forTenant(T).query('select id from reviews')).toEqual([])
  })
})
