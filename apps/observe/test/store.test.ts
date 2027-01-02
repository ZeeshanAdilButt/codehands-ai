import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { openDatabase } from '../scripts/sqlite.ts'
import { sampleProject } from '../src/sample.ts'
import { LONGEST_TEXT, SpansIn, toRow, type NewSpan } from '../src/span.ts'
import { addProject, forgetUser, getTrace, listTraces, putSpans, removeOld, setFlag, stats } from '../src/store.ts'

const NOW = Date.parse('2027-01-02T12:00:00Z')
let db: ReturnType<typeof openDatabase>
beforeEach(() => { db = openDatabase() })
afterEach(() => db.close())

const put = (spans: NewSpan[], project = 'p', now = NOW) => putSpans(db, project, SpansIn.parse({ spans }).spans.map(toRow), now)
const run = (id: string, o: Partial<NewSpan> = {}): NewSpan => ({ id: `${id}-root`, traceId: id, name: 'Run', kind: 'agent', startedAt: NOW - 10_000, endedAt: NOW - 9_000, ...o })

describe('saving steps', () => {
  it('a step sent at its start and again at its end is one step, and keeps what only the first one said', async () => {
    await put([run('t', { endedAt: null, input: 'hello' })])
    expect(await getTrace(db, 'p', 't')).toMatchObject({ status: 'running', latencyMs: null })
    await put([run('t', { output: 'bye' })])
    const t = await getTrace(db, 'p', 't')
    expect(t).toMatchObject({ status: 'ok', latencyMs: 1000, steps: 1 })
    expect(t!.spans[0]).toMatchObject({ input: 'hello', output: 'bye' })
  })

  it('a start that arrives after the end does not make the run open again', async () => {
    await put([run('t')])
    await put([run('t', { endedAt: null })])
    expect(await getTrace(db, 'p', 't')).toMatchObject({ status: 'ok', latencyMs: 1000 })
  })

  it('sending the same steps twice counts their cost once', async () => {
    const spans: NewSpan[] = [run('t'), { id: 'a', traceId: 't', parentId: 't-root', name: 'm', kind: 'model', startedAt: NOW - 9_900, endedAt: NOW - 9_100, costUsd: 0.25, tokensIn: 10, tokensOut: 5 }]
    await put(spans)
    await put(spans)
    expect(await getTrace(db, 'p', 't')).toMatchObject({ steps: 2, costUsd: 0.25, tokensIn: 10, tokensOut: 5 })
  })

  it('a child that comes before its run leaves the run open until the run itself is here', async () => {
    await put([{ id: 'a', traceId: 't', parentId: 't-root', name: 'child', startedAt: NOW - 9_900, endedAt: NOW - 9_100 }])
    expect(await getTrace(db, 'p', 't')).toMatchObject({ name: 'child', status: 'running', latencyMs: null })
    await put([run('t')])
    expect(await getTrace(db, 'p', 't')).toMatchObject({ name: 'Run', status: 'ok', latencyMs: 1000 })
  })

  it('a failed step in a run that went well is counted, and the run stays good', async () => {
    await put([run('t'), { id: 'a', traceId: 't', parentId: 't-root', name: 'tool', startedAt: NOW - 9_900, endedAt: NOW - 9_100, error: 'no answer' }])
    expect(await getTrace(db, 'p', 't')).toMatchObject({ status: 'ok', failedSteps: 1, error: null })
  })

  it('a failed run without words of its own shows those of the step that failed', async () => {
    await put([run('t', { status: 'error' }), { id: 'a', traceId: 't', parentId: 't-root', name: 'tool', startedAt: NOW - 9_900, endedAt: NOW - 9_100, error: 'no answer' }])
    expect(await getTrace(db, 'p', 't')).toMatchObject({ status: 'error', error: 'no answer' })
  })

  it('a very long text is cut to what fits in a row, and says so', async () => {
    await put([run('t', { input: '"é\n'.repeat(400_000) })])
    const input = (await getTrace(db, 'p', 't'))!.spans[0]!.input as { cutTo: string; fullLength: number }
    expect(input.fullLength).toBe(1_200_000)
    expect(Buffer.byteLength(JSON.stringify(input))).toBeLessThanOrEqual(LONGEST_TEXT)
    expect(input.cutTo).not.toContain('\ufffd')
  })
})

describe('reading', () => {
  it('a project never sees the runs of another one, also with the same ids', async () => {
    await put([run('t', { name: 'mine' })])
    await put([run('t', { name: 'theirs' })], 'other')
    expect((await listTraces(db, 'p', {}, NOW)).traces.map((t) => t.name)).toEqual(['mine'])
    expect((await getTrace(db, 'p', 't'))!.spans).toHaveLength(1)
    expect((await stats(db, 'p', '24h', NOW)).traces).toBe(1)
  })

  it('pages through runs that started at the same moment without losing or repeating one', async () => {
    await put(Array.from({ length: 25 }, (_, i) => run(`t${i}`)))
    const seen: string[] = []
    let cursor: string | undefined
    do {
      const page = await listTraces(db, 'p', { limit: 10, cursor }, NOW)
      seen.push(...page.traces.map((t) => t.id))
      cursor = page.next ?? undefined
    } while (cursor)
    expect(seen).toHaveLength(25)
    expect(new Set(seen).size).toBe(25)
  })

  it('searches names, errors, inputs and people, and takes % as a plain character', async () => {
    await put([run('a', { name: 'Refund 50%' }), run('b', { error: 'Expected billing' }), run('c', { input: 'charged twice', userId: 'u1' })])
    const find = async (q: string) => (await listTraces(db, 'p', { q }, NOW)).traces.map((t) => t.id)
    expect(await find('50%')).toEqual(['a'])
    expect(await find('%')).toEqual(['a'])
    expect(await find('BILLING')).toEqual(['b'])
    expect(await find('twice')).toEqual(['c'])
    expect(await find('u1')).toEqual(['c'])
  })

  it('works out the four numbers from finished runs, and leaves older ones out', async () => {
    await put([
      ...Array.from({ length: 100 }, (_, i) => run(`t${i}`, { startedAt: NOW - 3_600_000, endedAt: NOW - 3_600_000 + (i + 1) * 10, costUsd: 0.01, status: i < 4 ? 'error' : 'ok' })),
      run('open', { endedAt: null }),
      run('old', { startedAt: NOW - 2 * 86_400_000, endedAt: NOW - 2 * 86_400_000 + 99_000 }),
    ])
    const s = await stats(db, 'p', '24h', NOW)
    expect(s).toMatchObject({ traces: 101, errors: 4, errorRate: 0.04, p95Ms: 950 })
    expect(s.costUsd).toBeCloseTo(1)
    expect(s.series).toHaveLength(24)
    expect(s.series.reduce((n, b) => n + b.traces, 0)).toBe(101)
    expect(s.series[23]!.p95Ms).toBe(950)
  })

  it('an empty project has no error rate and no speed, not zero', async () => {
    expect(await stats(db, 'p', '7d', NOW)).toMatchObject({ traces: 0, errorRate: null, p95Ms: null, costUsd: 0 })
  })
})

describe('keeping and forgetting', () => {
  it('a flag stays when more steps of the run arrive', async () => {
    await put([run('t')])
    expect(await setFlag(db, 'p', 't', 'tahira', NOW)).toBe(true)
    await put([run('t')])
    expect((await listTraces(db, 'p', { flagged: true }, NOW)).traces).toMatchObject([{ id: 't', flaggedBy: 'tahira' }])
    expect(await setFlag(db, 'other', 't', 'x', NOW)).toBe(false)
  })

  it('forgets every run a person is part of, in this project only', async () => {
    const child: NewSpan = { id: 'x', traceId: 'b', parentId: 'b-root', name: 's', startedAt: NOW, endedAt: NOW, userId: 'u1' }
    await put([run('a', { userId: 'u1' }), run('b'), child, run('c', { userId: 'u2' })])
    await put([run('a', { userId: 'u1' })], 'other')
    expect(await forgetUser(db, 'p', 'u1')).toBe(2)
    expect((await listTraces(db, 'p', {}, NOW)).traces.map((t) => t.id)).toEqual(['c'])
    expect(await getTrace(db, 'other', 'a')).not.toBeNull()
    expect(await db.prepare("SELECT count(*) n FROM spans WHERE project_id = 'p'").first()).toEqual({ n: 1 })
  })

  it('removes old runs with their steps, over several parts', async () => {
    const day = 86_400_000
    await put([...Array.from({ length: 25 }, (_, i) => run(`o${i}`, { startedAt: NOW - 100 * day + i, endedAt: null })), run('new')])
    expect(await removeOld(db, NOW - 90 * day, 10)).toBe(25)
    expect(await db.prepare('SELECT count(*) n FROM spans').first()).toEqual({ n: 1 })
  })
})

it('the sample project can be made again without growing, and starts with the failed refund', async () => {
  await addProject(db, 'Real', NOW)
  await sampleProject(db, NOW)
  await sampleProject(db, NOW)
  const { traces } = await listTraces(db, 'sample', { limit: 200 }, NOW)
  expect(traces[0]).toMatchObject({ name: 'Refund routing', status: 'error', latencyMs: 3900, error: 'Expected billing, got general.' })
  expect((await stats(db, 'sample', '30d', NOW)).traces).toBeGreaterThan(300)
  expect((await getTrace(db, 'sample', traces[0]!.id))!.spans.length).toBe(5)
})
