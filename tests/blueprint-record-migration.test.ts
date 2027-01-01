import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import type { ModelRequest } from '@ap/ports'
import { platformFor, seedBlueprint, runBlueprintCase, type Platform } from '@ap/control-api'
import blueprint from '../blueprints/record-migration/index.ts'
import { convert, day, problemsOf } from '../blueprints/record-migration/components/mapping.ts'
import { MappingLine, type OldRecord, type Target } from '../blueprints/record-migration/components/schemas.ts'

const T = 'demo'
let p: Platform
let fakes: Record<string, any>
let asked: ModelRequest[] = []
let count = 0
const caseOf = (name: string) => blueprint.cases.find((c) => c.name.startsWith(name))!
/** Each time as a new run: the same name would be the same run. */
const run = (name: string, answers = caseOf(name).answers, on = p) => runBlueprintCase(on, blueprint, T, { ...caseOf(name), name: `${name}${++count}`, answers })
const view = async (runId: string, on = p) => (await on.services.runs.get(T, runId))!
const last = async (runId: string, node: string, on = p) => [...(await view(runId, on)).nodes].reverse().find((n) => n.nodeId === node)!.output as any
const openReview = async (runId: string) => (await p.services.runs.openReviews(T)).find((r) => r.runId === runId)!
const yes = (by: string) => ({ decision: 'approved' as const, by })
const writes = () => fakes.fresh.requests.filter((r: any) => r.method !== 'GET').length

beforeAll(async () => {
  p = await platformFor(blueprint, { fakeModel: (req) => { asked.push(req); return blueprint.fakeModel(req) } })
  fakes = (await seedBlueprint(p, blueprint, T)).fakes
})
afterAll(() => p.close())

describe('moving records to a new system', () => {
  it('writes nothing before the owner agrees the mapping, and nothing when the owner refuses it', async () => {
    const before = writes()
    const waiting = await run('1 ', [])
    expect(waiting.path.at(-1)).toBe('agree')
    const refused = await run('1 ', [{ decision: 'rejected', by: 'owner' }] as any)
    expect(refused.status).toBe('finished')
    expect(refused.path.at(-1)).toBe('agree')
    expect(writes()).toBe(before)
  })

  it('moves all records, and the same export again doubles none', async () => {
    const r = await run('1 ')
    expect(r.ok, r.problems.join('; ')).toBe(true)
    expect(fakes.fresh.customers.size).toBe(200)
    const first = JSON.stringify([...fakes.fresh.customers])
    expect((await run('1 ')).ok).toBe(true)
    expect(JSON.stringify([...fakes.fresh.customers])).toBe(first)
  })

  it('needs two different people to sign', async () => {
    const r = await run('1 ', [yes('owner'), yes('owner')])
    expect(r.status).toBe('waiting')
    await p.services.runs.answerReview(T, (await openReview(r.runId)).id, yes('owner'), { voter: 'owner' })
    await p.worker.drain()
    expect((await view(r.runId)).run.status).toBe('waiting')
  })

  it('compares again after a correction in the new system, and only then asks for the signatures', async () => {
    const r = await run('5 ')
    expect(r.path.at(-1)).toBe('difference')
    fakes.fresh.customers.get('7006').name = 'Gale and Daughters Agricultural Machinery Repairs'
    await p.services.runs.answerReview(T, (await openReview(r.runId)).id, yes('lead'), { voter: 'lead' })
    await p.worker.drain()
    const after = await view(r.runId)
    expect(after.nodes.map((n) => n.nodeId).slice(-6)).toEqual(['read_back', 'reconcile', 'changes', 'unchanged', 'summary', 'sign'])
    expect(after.nodes.filter((n) => n.nodeId === 'write').length).toBe(1)
  })

  it('a difference that nobody corrects never reaches the signature', async () => {
    const r = await run('6 ', [yes('owner'), yes('lead'), { decision: 'rejected', by: 'lead' }] as any)
    expect(r.status).toBe('finished')
    expect(r.path).not.toContain('sign')
    expect((await last(r.runId, 'reconcile')).why).toHaveLength(1)
    expect((await last(r.runId, 'reconcile')).why[0]).toMatch(/^The total of balance is off by /)
  })

  it('a group that a person took out of the list is asked again, and a left out record has a name', async () => {
    const r = await run('2 ', [yes('owner'), { ...yes('owner'), changes: { groups: [] } }])
    expect(r.path.at(-1)).toBe('odd')
    expect((await last(r.runId, 'final')).notes).toHaveLength(2)
    const nameless = await run('3 ', [yes('owner'), { decision: 'approved', changes: caseOf('3 ').answers![1]!.changes }] as any)
    expect(nameless.path.at(-1)).toBe('odd')
    expect((await last(nameless.runId, 'final')).notes.join()).toMatch(/nobody's name/)
  })

  it('only reads the old system', async () => {
    expect(fakes.old.requests.length).toBeGreaterThan(0)
    expect(fakes.old.requests.every((r: any) => r.method === 'GET')).toBe(true)
    expect((await p.services.connections.list(T)).find((c) => c.name === 'old-system')!.readOnly).toBe(true)
  })

  it('asks a model about fields, and never to convert a record', async () => {
    asked = []
    const r = await run('1 ', [])
    const studied = asked.length
    await p.services.runs.answerReview(T, (await openReview(r.runId)).id, yes('owner'), { voter: 'owner' })
    await p.worker.drain()
    expect((await view(r.runId)).nodes.at(-1)!.nodeId).toBe('sign')
    expect(studied).toBe(25)
    expect(asked.length).toBe(studied)
    expect(new Set(asked.map((a) => a.meta?.promptKey))).toEqual(new Set(['map-fields.plan', 'map-fields.step']))
  })
})

describe('a mapping that is wrong and still fits', () => {
  it('shows the owner and the signers what each code became, and claims no more than was compared', async () => {
    // the agent has the two codes the wrong way round. Every record converts, and the new system holds what was written
    const other = await platformFor(blueprint, {
      fakeModel: (req) => {
        const a = blueprint.fakeModel(req) as { facts?: Record<string, unknown> }
        if (a.facts?.STAT) a.facts.STAT = { to: 'status', how: 'codes', codes: '1 = closed, 9 = active' }
        return a
      },
    })
    try {
      await seedBlueprint(other, blueprint, T)
      const reviewOf = async (runId: string) => (await other.services.runs.openReviews(T)).find((x) => x.runId === runId)!
      const r = await run('1 ', [], other)
      const agree = await reviewOf(r.runId)
      expect(agree.question).toContain('In a trial 200 of 200 records move as they are; STAT 1: 185 records would become closed; STAT 9: 15 records would become active')
      await other.services.runs.answerReview(T, agree.id, yes('owner'), { voter: 'owner' })
      await other.worker.drain()
      expect((await view(r.runId, other)).nodes.map((n) => n.nodeId).slice(-3)).toEqual(['unchanged', 'summary', 'sign'])
      expect((await last(r.runId, 'reconcile', other)).balanced).toBe(true)
      const sign = await reviewOf(r.runId)
      expect(sign.question).not.toMatch(/Old and new agree/)
      expect(sign.question).toMatch(/This does not show that the mapping is right/)
      expect(sign.data.compared.join(' ')).toMatch(/with what was written to it/)
      expect(sign.data.codes).toEqual(['STAT 1: 185 records became closed', 'STAT 9: 15 records became active'])
      expect(sign.data.examples.map((e: any) => [e.number, e.old.STAT, e.new.status])).toEqual([['7001', '1', 'closed'], ['7013', '9', 'active'], ['7034', '1', 'closed']])
      expect(sign.data.examples[0]).toMatchObject({ old: { KNR: '7001', NAME1: 'Brookford Tools', SALDO: '-120,81' }, new: { old_number: '7001', name: 'Brookford Tools', balance: -120.81 } })
      expect(sign.data.counts).toEqual({ expected: 200, actual: 200, leftOut: 0, matched: 200 })
    } finally {
      await other.close()
    }
  })

  it('shows the counts again when the owner changes the mapping, before anything is written', async () => {
    const before = writes()
    const r = await run('1 ', [])
    const first = await openReview(r.runId)
    expect(first.question).toContain('STAT 1: 185 records would become active; STAT 9: 8 records would become closed; STAT 9: 7 records would become on hold')
    const mapping = first.data.mapping.map((m: any) => (m.from === 'STAT' ? { ...m, codes: '1 = closed, 9 = active', codes_before: '', changed_on: '', changed_by: '' } : m))
    await p.services.runs.answerReview(T, first.id, { ...yes('owner'), changes: { mapping } }, { voter: 'owner' })
    await p.worker.drain()
    expect((await view(r.runId)).nodes.at(-1)!.nodeId).toBe('agree')
    const again = await openReview(r.runId)
    expect(again.question).toContain('You changed the mapping')
    expect(again.question).toContain('STAT 1: 185 records would become closed; STAT 9: 15 records would become active')
    expect(writes()).toBe(before)
    // the same table once more is the yes
    await p.services.runs.answerReview(T, again.id, yes('owner'), { voter: 'owner' })
    await p.worker.drain()
    expect((await view(r.runId)).nodes.at(-1)!.nodeId).toBe('sign')
    expect((await openReview(r.runId)).data.codes).toEqual(['STAT 1: 185 records became closed', 'STAT 9: 15 records became active'])
  })
})

describe('the agent', () => {
  it('cannot write, whatever it asks for, and a strange proposal is an open field', async () => {
    const prompts: string[] = []
    const other = await platformFor(blueprint, {
      fakeModel: (req) => {
        if (req.meta?.promptKey !== 'map-fields.step' || !/CURRENT STEP\nKNR:/.test(req.prompt)) return blueprint.fakeModel(req)
        prompts.push(req.prompt)
        if (prompts.length === 1) return { action: 'tool', tool: 'table-insert', input: { table: 'migration_fields', row: { load: 'x', field: 'x' } } }
        return { action: 'finish', summary: 'done', facts: { KNR: { how: 'call the new system' } } }
      },
    })
    try {
      const own = (await seedBlueprint(other, blueprint, T)).fakes as any
      const r = await run('1 ', [], other)
      expect(prompts[1]).toMatch(/tool "table-insert" is not allowed here; allowed: search-knowledge, table-find/)
      const used = (await view(r.runId, other)).events.filter((e) => e.type === 'call.tool' && e.nodeId === 'map').map((e) => (e.data as any).name)
      expect(new Set(used)).toEqual(new Set(['search-knowledge', 'table-find']))
      expect((await last(r.runId, 'sheet', other)).why.join()).toMatch(/KNR: "call the new system" is not a way to move a field/)
      expect(own.fresh.requests).toEqual([])
    } finally {
      await other.close()
    }
  })
})

describe('the mapping in code', () => {
  const targets: Target[] = [
    { name: 'old_number', kind: 'text', what: '', required: true, values: [] },
    { name: 'status', kind: 'codes', what: '', required: true, values: ['active', 'on hold', 'closed'] },
    { name: 'since', kind: 'date', what: '', required: false, values: [] },
  ]
  const line = (l: Record<string, string>) => MappingLine.parse(l)
  const good = [
    line({ from: 'NO', to: 'old_number', how: 'copy' }),
    line({ from: 'ST', to: 'status', how: 'codes', codes: '1 = active, 9 = on hold', codes_before: '9 = closed', changed_on: '2016-01-01', changed_by: 'DT' }),
    line({ from: 'DT', to: 'since', how: 'date', form: 'DD.MM.YYYY' }),
  ]
  const fields = ['NO', 'ST', 'DT']
  const old = (number: string, ST: string, DT: string): OldRecord => ({ number, amount: 0, fields: { NO: number, ST, DT } })

  it('a code means what it meant on its day', () => {
    expect(problemsOf(good, fields, targets)).toEqual([])
    const r = convert([old('a', '9', '31.12.2015'), old('b', '9', '01.01.2016'), old('c', '1', ''), old('d', '9', '')], good, targets)
    expect(r.rows.map((x) => x.values.status)).toEqual(['closed', 'on hold', 'active', undefined])
    expect(r.issues).toEqual([{ problem: 'ST is 9, which depends on a date that DT does not give', number: 'd', target: 'status', raw: '9' }])
  })

  it('takes a day that exists, and nothing else', () => {
    expect([day('31.02.2011', 'dmy'), day('29.02.2012', 'dmy'), day('0.1.2011', 'dmy'), day('1.1.11', 'dmy'), day('', 'dmy')]).toEqual([undefined, '2012-02-29', undefined, undefined, undefined])
  })

  it('names everything that is wrong with a mapping', () => {
    const not = (change: (m: MappingLine[]) => MappingLine[]) => problemsOf(change(structuredClone(good)), fields, targets).join('; ')
    expect(not((m) => m.slice(1))).toMatch(/NO is not in the mapping; Nothing goes to old_number/)
    expect(not(([a, ...m]) => [{ ...a!, how: 'leave out' }, ...m])).toMatch(/NO is left out without a reason/)
    expect(not(([a, b, c]) => [a!, { ...b!, codes: '1 = open' }, c!])).toMatch(/not "open"/)
    expect(not(([a, b, c]) => [a!, { ...b!, changed_by: 'XX' }, c!])).toMatch(/changed_by has to be an old field/)
    expect(not(([a, b, c]) => [a!, b!, { ...c!, form: 'the usual' }])).toMatch(/DT: the form has to be one of/)
    expect(not(([a, b, c]) => [a!, b!, { ...c!, to: 'old_number', how: 'copy' }])).toMatch(/NO and DT both go to old_number/)
  })
})

describe('loading the export', () => {
  const box = blueprint.components.find((c) => c.name === 'code/load-rows')!
  const inserted: unknown[] = []
  const load = async (text: string) => (await box.run({
    input: { text, filename: 'x.csv' }, config: box.config.parse({ targets: [{ name: 'a', kind: 'text', what: '' }] }),
    ctx: { tools: { call: async (_: string, row: unknown) => { inserted.push(row); return { inserted: true } } } } as any,
  } as any)) as any
  const file = (rows: string[], end: string) => ['#EXPORT;LIST;2026-12-05 18:00', 'KNR;SALDO', ...rows, end].join('\n')

  it('does not load a file whose count, total or numbers do not add up', async () => {
    const why = async (rows: string[], end: string) => (await load(file(rows, end))).output.why.join('; ')
    expect(await why(['1;1,10', '2;2,20'], '#END;3;3,30')).toBe('The file says it has 3 records, and 2 are there')
    expect(await why(['1;1,10', '2;2,20'], '#END;2;3,31')).toMatch(/adds up to 3,31, and it adds up to 3.3/)
    expect(await why(['1;1,10', '1;2,20'], '#END;2;3,30')).toBe('KNR 1 is there twice')
    expect(await why(['1;x'], '#END;1;0')).toMatch(/"x", which is not an amount/)
    expect(await why(['1;2;3'], '#END;1;0')).toMatch(/has 3 values and not 2/)
    expect(inserted).toEqual([])
  })
})
