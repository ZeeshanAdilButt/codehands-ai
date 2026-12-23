import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest'
import { createApp, type Platform } from '@ap/control-api'
import { triagePlatform, runMsg, TRIAGE_YAML } from './quality-helpers.ts'
import { deploy, T } from './helpers.ts'

/** The field rules of a test set: saving them, scoring with them, and the judge. */

let p: Platform
let app: ReturnType<typeof createApp>
let live: string
let judge: string

const call = async (method: string, path: string, body?: unknown, role = 'owner') => {
  const res = await app.request(path, { method, headers: { authorization: 'Bearer k', 'x-tenant-id': T, 'x-role': role, 'content-type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) })
  const text = await res.text()
  return { status: res.status, body: text ? JSON.parse(text) : null }
}

const RULES = '/v1/workflows/triage/test-rules'
const put = (rules: unknown, role?: string) => call('PUT', RULES, { rules }, role)
const add = async (label: string, text = 'refund please') => (await call('POST', '/v1/workflows/triage/tests', { name: `${label} ${text}`, input: { text }, expected: { nodes: { sort: { label } } } })).body.caseId as string
const score = async () => (await call('POST', `/v1/workflows/triage/bundles/${live}/score`, {})).body
const matrix = async () => (await call('GET', '/v1/workflows/triage/test-matrix')).body
const bundleScore = async () => (await matrix()).bundles.find((b: any) => b.id === live).testScore
const judgeCalls = () => p.fake.calls.filter((c) => c.meta?.promptKey === `judge:${judge}`).length
const judgeRule = () => ({ path: 'nodes.sort.label', type: 'judge', judgeId: judge })

beforeAll(async () => {
  p = await triagePlatform()
  app = createApp(p, { apiKey: 'k' })
  live = (await deploy(p, TRIAGE_YAML)).id
  // the fake judge passes a box whose label is "refund"
  judge = await p.quality.judges.create(T, { workflow: 'triage', nodeId: 'sort', name: 'sorted right', model: 'fake-judge', prompt: 'Input: {{input}}\nOutput: {{output}}' })
})
beforeEach(async () => {
  for (const t of ['test_results', 'test_cases', 'test_rules']) await p.root.forTenant(T).query(`delete from ${t}`)
})
afterAll(() => p.close())

describe('saving the rules of a test set', () => {
  it('starts with none, and keeps what is saved', async () => {
    expect((await call('GET', RULES)).body).toEqual({ rules: [] })
    const r = await put([{ path: 'nodes.sort.label', type: 'text' }, { path: 'nodes.a.n', type: 'number', tolerance: 2, extra: 'dropped' }])
    expect(r).toMatchObject({ status: 200, body: { changed: true } })
    expect((await call('GET', RULES)).body.rules).toEqual([{ path: 'nodes.a.n', type: 'number', tolerance: 2 }, { path: 'nodes.sort.label', type: 'text' }])
    expect((await p.root.forTenant(T).query(`select action, target from audit_log where action = 'test.rules.changed'`))[0]).toMatchObject({ target: 'triage' })
  })

  it('forgets the results and the deployment score when a rule changes, and only then', async () => {
    const id = await add('REFUND')
    expect((await score()).score).toBe(0)
    await put([])
    expect(await bundleScore()).toBe(0)
    await put([{ path: 'nodes.sort.label', type: 'text' }])
    expect(await bundleScore()).toBeNull()
    expect((await matrix()).results[live]?.[id]).toBeUndefined()
    expect((await score()).score).toBe(1)
    expect((await put([{ path: 'nodes.sort.label', type: 'text' }])).body.changed).toBe(false)
    expect(await bundleScore()).toBe(1)
  })

  it('says why a field missed, and nothing extra without rules', async () => {
    const id = await add('other')
    await score()
    const details = async () => (await p.root.forTenant(T).query('select details from test_results where case_id = $1 order by created_at desc, id desc limit 1', [id]))[0].details
    expect(await details()).toEqual({ misses: ['nodes.sort.label'], status: 'finished', recorded: false })
    expect((await matrix()).results[live][id]).not.toHaveProperty('reasons')
    await put([{ path: 'nodes.sort.label', type: 'contains' }])
    expect((await score()).results[0].reasons['nodes.sort.label']).toContain('does not contain')
    expect((await matrix()).results[live][id].reasons['nodes.sort.label']).toContain('does not contain')
  })

  it('refuses rules that cannot be applied', async () => {
    const other = await p.quality.judges.create(T, { workflow: 'another', nodeId: 'sort', name: 'elsewhere', model: 'fake-judge', prompt: '{{output}}' })
    const refused = async (rules: unknown) => {
      const r = await put(rules)
      expect(r.status).toBe(400)
      return (r.body.errors ?? []).join(' ')
    }
    expect(await refused('ignore')).toContain('list')
    expect(await refused([{ path: '', type: 'ignore' }])).toContain('field')
    expect(await refused([{ path: 'a', type: 'fuzzy' }])).toContain('must be one of')
    expect(await refused([{ path: 'a', type: 'number', tolerance: -1 }])).toContain('tolerance')
    expect(await refused([{ path: 'a', type: 'ignore' }, { path: 'a', type: 'text' }])).toContain('two rules')
    expect(await refused([{ path: 'nodes.sort.label', type: 'judge', judgeId: 'judge_none' }])).toContain('no judge')
    expect(await refused([{ path: 'nodes.sort.label', type: 'judge', judgeId: other }])).toContain('no judge')
    // a judge reads one box, so it can only be asked about a field of that box, outside any list
    expect(await refused([{ path: 'nodes.sorter.label', type: 'judge', judgeId: judge }])).toContain('nodes.sort.')
    expect(await refused([{ path: 'nodes.sort.items[*].label', type: 'judge', judgeId: judge }])).toContain('list')
    expect((await call('GET', RULES)).body.rules).toEqual([])
    expect((await call('PUT', '/v1/workflows/nothing/test-rules', { rules: [] })).status).toBe(404)
  })

  it('lets only admins read or set them', async () => {
    expect((await put([], 'client-staff')).status).toBe(403)
    expect((await call('GET', RULES, undefined, 'client-staff')).status).toBe(403)
    expect((await put([], 'client-admin')).status).toBe(200)
  })
})

describe('a judge for a free-text field', () => {
  it('decides a field whose text differs, and is not asked when it is the same', async () => {
    await put([judgeRule()])
    await add('refund')
    const before = judgeCalls()
    expect((await score()).score).toBe(1)
    expect(judgeCalls()).toBe(before)

    await p.root.forTenant(T).query('delete from test_cases')
    const yes = await add('A refund request')
    const no = await add('A polite greeting', 'hello')
    const r = await score()
    expect(judgeCalls()).toBe(before + 2)
    const by = Object.fromEntries(r.results.map((x: any) => [x.caseId, x]))
    expect(by[yes]).toMatchObject({ score: 1, misses: [] })
    expect(by[no]).toMatchObject({ score: 0, misses: ['nodes.sort.label'] })
    expect(by[no].reasons['nodes.sort.label']).toBe('the judge said no: sloppy first judge')
  })

  it('does not pass a field the judge could not answer for', async () => {
    const broken = await p.quality.judges.create(T, { workflow: 'triage', nodeId: 'sort', name: 'broken', model: 'no-such-model', prompt: '{{output}}' })
    await put([{ path: 'nodes.sort.label', type: 'judge', judgeId: broken }])
    await add('A refund request')
    const r = await score()
    expect(r.results[0]).toMatchObject({ score: 0, status: 'finished' })
    // no provider takes this model name, so nothing outside the test can be reached
    expect(r.results[0].reasons['nodes.sort.label']).toContain('the judge could not answer: no provider for model "no-such-model"')
  })
})

describe('proposals score with the same rules', () => {
  it('counts a field as right when the rule says so', async () => {
    await put([{ path: 'nodes.sort.label', type: 'text' }])
    await p.services.tests.createCaseFromRun(T, await runMsg(p, 'refund please'), { name: 'shouting', expected: { nodes: { sort: { label: 'REFUND' } } } })
    const prop = await p.quality.proposals.propose(T, { workflow: 'triage', key: 'sort.main', model: 'fake-proposer' })
    expect(prop).toMatchObject({ baselineScore: 1, candidateScore: 1 })
  })
})
