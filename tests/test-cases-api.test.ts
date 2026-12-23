import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest'
import { createApp, type Platform } from '@ap/control-api'
import { triagePlatform, runMsg, TRIAGE_YAML } from './quality-helpers.ts'
import { deploy, T } from './helpers.ts'

/** Adding, editing, deleting, importing and exporting test cases through the API. */

let p: Platform
let app: ReturnType<typeof createApp>
let live: string

const call = async (method: string, path: string, body?: unknown, role = 'owner') => {
  const res = await app.request(path, { method, headers: { authorization: 'Bearer k', 'x-tenant-id': T, 'x-role': role, 'content-type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) })
  const text = await res.text()
  const type = res.headers.get('content-type') ?? ''
  return { status: res.status, body: type.startsWith('application/json') && text ? JSON.parse(text) : null, text, type, disposition: res.headers.get('content-disposition') }
}

const expected = (label: string) => ({ nodes: { sort: { label } } })
const matrix = async () => (await call('GET', '/v1/workflows/triage/test-matrix')).body
const cases = async () => (await matrix()).cases as { id: string; name: string; input: unknown; expected: unknown; tags: string[]; sourceRunId: string | null }[]
const addCase = async (name: string, label = 'refund', text = 'refund please') => (await call('POST', '/v1/workflows/triage/tests', { name, input: { text }, expected: expected(label), tags: ['a'] })).body.caseId as string
const score = async () => (await call('POST', `/v1/workflows/triage/bundles/${live}/score`, {})).body
const bundleScore = async () => (await matrix()).bundles.find((b: any) => b.id === live).testScore

beforeAll(async () => {
  p = await triagePlatform()
  app = createApp(p, { apiKey: 'k' })
  live = (await deploy(p, TRIAGE_YAML)).id
})
beforeEach(async () => {
  await p.root.forTenant(T).query('delete from test_results')
  await p.root.forTenant(T).query('delete from test_cases')
})
afterAll(() => p.close())

describe('adding and editing a case by hand', () => {
  it('adds one with no recorded run', async () => {
    const r = await call('POST', '/v1/workflows/triage/tests', { name: ' Refund ', input: { text: 'refund please' }, expected: expected('refund'), tags: ['money', ' money ', 'x'] })
    expect(r.status).toBe(201)
    expect(await cases()).toEqual([expect.objectContaining({ id: r.body.caseId, name: 'Refund', sourceRunId: null, input: { text: 'refund please' }, expected: expected('refund'), tags: ['money', 'x'] })])
  })

  it('refuses what could never be checked, or could pass without checking anything', async () => {
    const bad = async (b: object) => {
      const r = await call('POST', '/v1/workflows/triage/tests', { name: 'n', input: { text: 'x' }, expected: expected('refund'), ...b })
      expect(r.status).toBe(400)
      return (r.body.errors ?? []).join(' ')
    }
    expect(await bad({ expected: { label: 'refund' } })).toContain('{"nodes"')
    expect(await bad({ expected: { nodes: {} } })).toContain('no fields to compare')
    expect(await bad({ expected: { nodes: { sort: {} } } })).toContain('no fields to compare')
    expect(await bad({ name: '  ' })).toContain('name')
    expect(await bad({ input: null })).toContain('input')
    expect(await bad({ tags: ['a;b'] })).toContain('tags')
    expect((await call('POST', '/v1/workflows/nothing/tests', { name: 'n', input: {}, expected: expected('refund') })).status).toBe(404)
    expect(await cases()).toEqual([])
  })

  it('keeps the results when only the name or tags change', async () => {
    const id = await addCase('one')
    await score()
    const r = await call('PATCH', `/v1/tests/${id}`, { name: 'renamed', tags: ['b'], expected: expected('refund') })
    expect(r.status).toBe(200)
    expect(await cases()).toEqual([expect.objectContaining({ name: 'renamed', tags: ['b'] })])
    expect((await matrix()).results[live][id]).toMatchObject({ score: 1 })
    expect(await bundleScore()).toBe(1)
  })

  it('forgets the results and the bundle score when the expected output changes', async () => {
    const id = await addCase('one')
    const other = await addCase('two')
    await score()
    await call('PATCH', `/v1/tests/${id}`, { expected: expected('other') })
    const m = await matrix()
    expect(m.results[live][id]).toBeUndefined()
    expect(m.results[live][other]).toBeDefined()
    expect(await bundleScore()).toBeNull()
    expect((await call('PATCH', `/v1/tests/${id}`, { expected: { label: 'x' } })).status).toBe(400)
    expect((await call('PATCH', '/v1/tests/case_nope', { name: 'x' })).status).toBe(404)
    // the input of a recorded case belongs to its run, so no edit takes an input
    expect((await call('PATCH', `/v1/tests/${id}`, { input: { text: 'y' } })).status).toBe(400)
  })

  it('deletes a case with its results and recomputes the bundle score from the rest', async () => {
    const good = await addCase('good')
    const bad = await addCase('bad', 'refund', 'hello')
    await score()
    expect(await bundleScore()).toBe(0.5)
    expect((await call('DELETE', `/v1/tests/${bad}`)).status).toBe(200)
    expect(await bundleScore()).toBe(1)
    expect(Object.keys((await matrix()).results[live])).toEqual([good])
    await call('DELETE', `/v1/tests/${good}`)
    expect(await bundleScore()).toBeNull()
    expect((await call('DELETE', `/v1/tests/${good}`)).status).toBe(404)
  })

  it('lets only people who may mark a run correct change cases', async () => {
    const id = await addCase('one')
    for (const [method, path, body] of [
      ['POST', '/v1/workflows/triage/tests', { name: 'n', input: {}, expected: expected('refund') }],
      ['POST', '/v1/workflows/triage/tests/import', { format: 'json', text: '[]' }],
      ['PATCH', `/v1/tests/${id}`, { name: 'x' }],
      ['DELETE', `/v1/tests/${id}`, undefined],
    ] as const) expect((await call(method, path, body, 'client-staff')).status, path).toBe(403)
    expect((await call('GET', '/v1/workflows/triage/tests/export?format=json', undefined, 'client-staff')).status).toBe(403)
  })
})

describe('import', () => {
  const imp = (format: string, text: string) => call('POST', '/v1/workflows/triage/tests/import', { format, text })

  it('adds many cases from CSV, with quotes, commas and line breaks in the cells', async () => {
    const q = (v: unknown) => `"${String(typeof v === 'string' ? v : JSON.stringify(v)).replaceAll('"', '""')}"`
    const csv = `\uFEFFName,Input,Expected,Tags\r\n${q('Refund, "urgent"')},${q({ text: 'refund,\nnow' })},${q(expected('refund'))},money; urgent\r\n\r\nplain,${q({ text: 'hi' })},${q(expected('other'))},\r\n`
    const r = await imp('csv', csv)
    expect(r.status).toBe(201)
    expect(r.body).toMatchObject({ imported: 2 })
    expect(await cases()).toEqual([
      expect.objectContaining({ name: 'Refund, "urgent"', input: { text: 'refund,\nnow' }, expected: expected('refund'), tags: ['money', 'urgent'], sourceRunId: null }),
      expect.objectContaining({ name: 'plain', tags: [] }),
    ])
    expect((await score()).score).toBe(1)
  })

  it('keeps the order of the file', async () => {
    const names = Array.from({ length: 12 }, (_, i) => `case ${String(i).padStart(2, '0')}`)
    await imp('json', JSON.stringify(names.map((name) => ({ name, input: { text: name }, expected: expected('other') }))))
    expect((await cases()).map((c) => c.name)).toEqual(names)
    const out = (await call('GET', '/v1/workflows/triage/tests/export?format=json')).body
    expect(out.map((c: { name: string }) => c.name)).toEqual(names)
  })

  it('names every bad row and imports nothing', async () => {
    const csv = ['name,input,expected', 'ok,"{""text"":""a""}","{""nodes"":{""sort"":{""label"":""other""}}}"', ',"{""text"":""a""}","{""nodes"":{""sort"":{""label"":""other""}}}"', 'broken,{text,{}', 'short', ''].join('\n')
    const r = await imp('csv', csv)
    expect(r.status).toBe(400)
    expect(r.body.error).toMatch(/nothing was imported/i)
    expect(r.body.errors).toEqual([
      expect.stringMatching(/^Row 3: .*name/),
      expect.stringMatching(/^Row 4: .*input is not valid JSON/),
      expect.stringMatching(/^Row 5: .*input/),
    ])
    expect(await cases()).toEqual([])

    const json = await imp('json', JSON.stringify([{ name: 'ok', input: { text: 'a' }, expected: expected('other') }, { name: 'no expected', input: {} }, 7]))
    expect(json.status).toBe(400)
    expect(json.body.errors).toEqual([expect.stringMatching(/^Case 2: .*expected/), expect.stringMatching(/^Case 3: /)])
    expect(await cases()).toEqual([])
  })

  it('says what is wrong with a file it cannot read at all', async () => {
    for (const [format, text, what] of [
      ['json', '[{', 'not valid JSON'],
      ['json', '{"name":"x"}', 'list'],
      ['json', '[]', 'no cases'],
      ['csv', 'title,in\nx,y', 'name, input and expected'],
      ['csv', 'name,input,expected\n"open,1,2', 'quote'],
      ['csv', '', 'no cases'],
    ]) {
      const r = await imp(format, text)
      expect(r.status, text).toBe(400)
      expect(JSON.stringify(r.body), text).toContain(what)
    }
  })
})

describe('export', () => {
  const rows = async () => (await cases()).map((c) => ({ name: c.name, input: c.input, expected: c.expected, tags: c.tags })).sort((a, b) => a.name.localeCompare(b.name))

  it('gives back a file that imports to the same cases, as JSON and as CSV', async () => {
    const run = await runMsg(p, 'refund, "really"\nplease')
    await call('POST', `/v1/runs/${run}/mark-correct`, { name: '=HYPERLINK("x")', tags: ['from run'] })
    await addCase('by hand', 'other', 'hello')
    const before = await rows()
    for (const format of ['json', 'csv']) {
      const out = await call('GET', `/v1/workflows/triage/tests/export?format=${format}`)
      expect(out.status).toBe(200)
      expect(out.disposition).toBe(`attachment; filename="triage-test-cases.${format}"`)
      // a spreadsheet must never run a name as a formula
      if (format === 'csv') expect(out.text).toContain("'=HYPERLINK")
      await p.root.forTenant(T).query('delete from test_cases')
      expect((await call('POST', '/v1/workflows/triage/tests/import', { format, text: out.text })).status).toBe(201)
      expect(await rows()).toEqual(before)
    }
    expect((await call('GET', '/v1/workflows/triage/tests/export?format=xml')).status).toBe(400)
  })
})
