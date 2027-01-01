import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import { platformFor, seedBlueprint, runBlueprintCase, type Platform } from '@ap/control-api'
import blueprint from '../blueprints/business-customer-file/index.ts'
import { addressKey, companyKey, personKey } from '../blueprints/business-customer-file/components/schemas.ts'

let p: Platform
let fakes: Record<string, any>
const T = 'demo'
const caseOf = (name: string) => blueprint.cases.find((c) => c.name.startsWith(name))!
let asked = 0
/** Each time as a new application: the same name would be the same run. */
const run = (name: string, answers = caseOf(name).answers) => runBlueprintCase(p, blueprint, T, { ...caseOf(name), name: `${name}${++asked}`, answers })
const stored = () => fakes.customers.at('/business-customer-files')
const openReview = async (runId: string) => (await p.services.runs.openReviews(T)).find((r) => r.runId === runId)!

beforeAll(async () => {
  p = await platformFor(blueprint)
  fakes = (await seedBlueprint(p, blueprint, T)).fakes
})
afterAll(() => p.close())

describe('the file of a new business customer', () => {
  it('stores exactly what was approved, once, and says what it does not cover', async () => {
    const before = stored().length
    const r = await run('1 ')
    expect(r.ok, r.problems.join('; ')).toBe(true)
    expect(stored().length).toBe(before + 1)
    const file = stored().at(-1)
    const shown = (await p.services.runs.get(T, r.runId))!.nodes.find((n) => n.nodeId === 'open_points')!.output as any
    expect(file.body).toEqual(shown.file)
    expect(file.body).toMatchObject({ company: 'Quillmere Trading Ltd', register: { number: '40718862' }, open: [], owners: [{ name: 'Mara Ostrel', percent: 60 }, { name: 'Jonas Verrin', percent: 40 }] })
    expect(file.body.not_covered).toMatch(/sanctions/)
    expect(Object.keys(file.body).join(' ')).not.toMatch(/score|risk|account/)
    // the step tried again with the same key
    await fakes.customers.request({ method: 'POST', url: '/business-customer-files', idempotencyKey: file.key, body: file.body })
    expect(stored().length).toBe(before + 1)
  })

  it('one person is not enough for an unusual file, and the same person twice is still one', async () => {
    const before = stored().length
    const yes = { decision: 'approved' as const, by: 'analyst' }
    const r = await run('2 ', [yes])
    expect(r.status).toBe('waiting')
    const open = await openReview(r.runId)
    await p.services.runs.answerReview(T, open.id, yes, { voter: 'analyst' })
    await p.worker.drain()
    expect((await p.services.runs.get(T, r.runId))!.run.status).toBe('waiting')
    expect(stored().length).toBe(before)
  })

  it('a no ends it and nothing is stored', async () => {
    const before = stored().length
    for (const [name, answers] of [['1 ', [{ decision: 'rejected', by: 'analyst' }]], ['3 ', [{ decision: 'rejected', by: 'analyst' }]], ['2 ', [{ decision: 'approved', by: 'analyst' }, { decision: 'rejected', by: 'second person' }]]] as const) {
      const r = await run(name, answers as any)
      expect(r.status, name).toBe('finished')
      expect(r.path.at(-1), name).not.toBe('store')
    }
    expect(stored().length).toBe(before)
  })

  it('after the analyst cleared up a point, the analyst alone cannot approve it', async () => {
    const before = stored().length
    const r = await run('6 ', caseOf('6 ').answers!.slice(0, 2))
    expect(r.status).toBe('waiting')
    expect((await openReview(r.runId)).data).toMatchObject({ register: { number: '40718862' } })
    expect(stored().length).toBe(before)
  })

  it('a point that a correction made go away, or that somebody took out of the list, still needs its note', async () => {
    const before = stored().length
    for (const changes of [{ register: { number: '40718862' } }, { register: { number: '40718862' }, open: [] }]) {
      const r = await run('6 ', [{ decision: 'approved', by: 'analyst', changes }] as any)
      expect(r.path.at(-1)).toBe('analyst')
      expect((await openReview(r.runId)).data.open.map((o: any) => o.point).sort()).toEqual(['differs: address', 'differs: company', 'differs: directors'])
    }
    expect(stored().length).toBe(before)
  })

  it('only reads the register, and has no way to write to it or to a customer', async () => {
    expect(fakes.register.requests.length).toBeGreaterThan(0)
    expect(fakes.register.requests.every((r: any) => r.method === 'GET')).toBe(true)
    const connections = await p.services.connections.list(T)
    expect(connections.find((c) => c.name === 'company-register')!.readOnly).toBe(true)
    expect(connections.map((c) => c.name).sort()).toEqual(['company-register', 'customer-file-store'])
    expect(blueprint.workflowYaml).not.toMatch(/send-email/)
  })
})

describe('a file without an owner', () => {
  // the reader of case 1, with fields taken away: it is the shareholder list that gives no shareholder
  const without: [string, string[], string[]][] = [
    ['an empty list of shareholders', [], ['alone: owners from 25 percent', 'owners', 'shares: shareholders-two.pdf']],
    ['no shareholders at all', ['owners'], ['alone: owners from 25 percent', 'owners', 'shares: shareholders-two.pdf']],
    ['no shareholders, and nobody named on the application', ['owners', 'declared'], ['owners', 'shares: shareholders-two.pdf']],
  ]
  let taken: string[] | undefined
  let other: Platform
  let own: Record<string, any>

  beforeAll(async () => {
    other = await platformFor(blueprint, {
      fakeModel: (req) => {
        const a = blueprint.fakeModel(req) as { fields?: Record<string, unknown>; quotes?: Record<string, unknown> }
        if (!taken || !a.fields || !a.quotes) return a
        for (const part of [a.fields, a.quotes]) {
          if ('owners' in part) part.owners = []
          for (const name of taken) delete part[name]
        }
        return a
      },
    })
    own = (await seedBlueprint(other, blueprint, T)).fakes
  })
  afterAll(() => other.close())

  for (const [name, fields, points] of without) {
    it(`is not stored after one yes when the reader gave ${name}`, async () => {
      taken = fields
      const r = await runBlueprintCase(other, blueprint, T, { ...caseOf('1 '), name: `no owner: ${name}` })
      expect(r.path).not.toContain('store')
      expect(r.path.at(-1)).toBe('analyst')
      expect(own.customers.at('/business-customer-files')).toEqual([])
      const open = (await other.services.runs.openReviews(T)).find((x) => x.runId === r.runId)!
      expect(open.data.owners).toEqual([])
      expect(open.data.open.map((o: any) => o.point).sort()).toEqual(points)
    })
  }
})

describe('what counts as the same', () => {
  it('two ways to write one thing are one, and two things are two', () => {
    expect(addressKey('14 Quay St., Tarnwick')).toBe(addressKey('14 Quay Street, Tarnwick'))
    expect(addressKey('14 Quay Street, Tarnwick')).not.toBe(addressKey('41 Quay Street, Tarnwick'))
    expect(companyKey('HALDEN TRADING LIMITED')).toBe(companyKey('Halden Trading Ltd'))
    expect(companyKey('Halden Trading (North) Ltd')).not.toBe(companyKey('Halden Trading Ltd'))
    expect(personKey('Lundh, Petra')).toBe(personKey('Petra Lundh'))
  })
})

describe('who owns the company', () => {
  const box = blueprint.components.find((c) => c.name === 'code/company-file')!
  const paper = (filename: string, fields: Record<string, unknown>) => ({
    nodes: { text: { filename, text: '', readByAi: false }, read: { fields, quotes: Object.fromEntries(['owners', 'owner_kinds'].map((f) => [f, ((fields[f] ?? []) as string[]).map((o) => o.replace(':', ''))])), doubts: [] } },
  })
  const list = (company: string, owners: string[], file = `${company}.pdf`, owner_kinds: string[] = []) => paper(file, { kind: 'shareholder list', company, issued: '2026-12-01', owners, owner_kinds })
  const work = async (...documents: unknown[]) => box.run({
    input: { documents: [paper('application.pdf', { kind: 'application', company: 'A Ltd', number: '1', issued: '2026-12-07' }), ...documents] },
    config: box.config.parse({ papers: [{ kind: 'application' }] }), ctx: {} as any,
  } as any) as Promise<any>

  it('multiplies through three companies and adds up what one person holds in two ways', async () => {
    const r = await work(list('A Ltd', ['B Ltd: 50', 'Jo Example: 50']), list('B Ltd', ['C Ltd: 50', 'Jo Example: 50']), list('C Ltd', ['Kim Sample: 100']))
    expect(r.file.owners.map((o: any) => [o.name, o.percent])).toEqual([['Jo Example', 75], ['Kim Sample', 25]])
    expect(r.points).toEqual([])
  })

  it('stops at companies that own each other, and says so', async () => {
    const r = await work(list('A Ltd', ['B Ltd: 100']), list('B Ltd', ['A Ltd: 40', 'Jo Example: 60']))
    expect(r.points.map((x: any) => x.point)).toEqual(['circle: A Ltd'])
  })

  it('a company or a trust that nobody explains is a gap and not an owner', async () => {
    const r = await work(list('A Ltd', ['B Ltd: 40', 'The Example Trust: 60']))
    expect(r.file.owners).toEqual([])
    expect(r.points.map((x: any) => x.point)).toEqual(['owner: B Ltd', 'trust: The Example Trust', 'owners'])
  })

  it('a number the quoted words do not hold is not used', async () => {
    const wrong = list('A Ltd', ['Jo Example: 50'])
    wrong.nodes.read.quotes.owners = ['Jo Example 5']
    const r = await work(wrong)
    expect(r.file.owners).toEqual([])
    expect(r.points[0].what).toMatch(/could not be read with certainty/)
  })

  it('accepts parts that were rounded, and shows two lists that differ', async () => {
    const thirds = ['Jo Example: 33.3', 'Kim Sample: 33.3', 'Lou Muster: 33.3']
    expect((await work(list('A Ltd', thirds))).points).toEqual([])
    expect((await work(list('A Ltd', thirds), list('A Ltd', ['Jo Example: 100'], 'newer.pdf'))).points.map((x: any) => x.point)).toEqual(['lists: A Ltd'])
  })

  it('takes no company for a person who owns, whatever its legal form and however it is written', async () => {
    const names = ['Dunmarrow B.V.', 'Dunmarrow S.A.', 'Dunmarrow S.p.A.', 'Dunmarrow Partners LP', 'Dunmarrow Group', 'Dunmarrow Foundation', 'Stichting Dunmarrow', 'Dunmarrow Corp.', 'Dunmarrow Co', 'Dunmarrow Capital', 'Dunmarrow Pty', 'Dunmarrow UG', 'Dunmarrow GmbH & Co. KG', 'Dunmarrow Holding', 'Dunmarrow, Inc.', 'Dunmarrow Sp. z o.o.']
    for (const name of names) {
      const r = await work(list('A Ltd', ['Mara Ostrel: 60', `${name}: 40`]))
      expect(r.file.owners.map((o: any) => o.name), name).toEqual(['Mara Ostrel'])
      expect(r.points.map((x: any) => x.what), name).toEqual([expect.stringContaining(`${name} holds 40 percent`)])
      expect(r.points[0].point, name).toMatch(/^(owner|kind): /)
    }
  })

  it('goes by what the paper says a holder is, before it looks at the name', async () => {
    const holders = ['Mara Ostrel: 60', 'Dunmarrow Maritime: 40']
    const told = await work(list('A Ltd', holders, 'list.pdf', ['Mara Ostrel: person', 'Dunmarrow Maritime: company']))
    expect(told.file.owners).toEqual([{ name: 'Mara Ostrel', percent: 60, how: '60 percent directly', person: 'the paper says so' }])
    expect(told.points).toEqual([{ point: 'owner: Dunmarrow Maritime', what: 'Dunmarrow Maritime holds 40 percent, and no document shows who owns it' }])
    expect(told.special).toEqual(['Dunmarrow Maritime holds 40 percent'])
    // the limit of a rule that is this simple: a company named like a person, on a paper that says nothing
    const silent = await work(list('A Ltd', holders))
    expect(silent.file.owners.map((o: any) => [o.name, o.person])).toEqual([['Mara Ostrel', 'by the name only'], ['Dunmarrow Maritime', 'by the name only']])
    // "person" ends a question, so the quoted words have to say it
    const claimed = list('A Ltd', holders, 'list.pdf', ['Mara Ostrel: person'])
    claimed.nodes.read.quotes.owner_kinds = ['Mara Ostrel 600 60 %']
    expect((await work(claimed)).file.owners[0].person).toBe('by the name only')
    const legal = list('A Ltd', holders, 'list.pdf', ['Dunmarrow Maritime: person'])
    legal.nodes.read.quotes.owner_kinds = ['Dunmarrow Maritime legal person 40 %']
    expect((await work(legal)).file.owners[1].person).toBe('by the name only')
    // words that do not hold the name are not used, and the analyst sees the line
    const elsewhere = list('A Ltd', holders, 'list.pdf', ['Dunmarrow Maritime: company'])
    elsewhere.nodes.read.quotes.owner_kinds = ['company']
    expect((await work(elsewhere)).points.map((x: any) => x.point)).toEqual(['kind: list.pdf'])
  })

  it('asks a person about every holder that is not clearly a person', async () => {
    const unsure = async (name: string, kinds: string[] = []) => {
      const r = await work(list('A Ltd', ['Mara Ostrel: 60', `${name}: 40`], 'list.pdf', kinds))
      expect(r.file.owners.map((o: any) => o.name), name).toEqual(['Mara Ostrel'])
      return r.points.map((x: any) => `${x.point} | ${x.what}`)
    }
    expect(await unsure('Dunmarrow')).toEqual(['kind: Dunmarrow | Dunmarrow holds 40 percent, and it is not certain whether it is a person or a company: its name is one word. It is not among the owners here'])
    expect(await unsure('Unit 7 Traders')).toEqual([expect.stringMatching(/^kind: Unit 7 Traders \| .*its name has a number or a sign in it/)])
    expect(await unsure('Ostrel & Verrin')).toEqual([expect.stringMatching(/^kind: Ostrel & Verrin \| /)])
    expect(await unsure('Dunmarrow Group')).toEqual([expect.stringMatching(/^kind: Dunmarrow Group \| .*its name has the word "group"/)])
    expect(await unsure('Jo Example Ltd', ['Jo Example Ltd: person'])).toEqual([expect.stringMatching(/^kind: Jo Example Ltd \| .*the paper calls it a person, and its name ends like the name of a company/)])
  })

  it('a paper dated after the application does not pass as fresh', async () => {
    const aged = async (applied: string, ...bills: string[]) => ((await box.run({
      input: { documents: [paper('application.pdf', { kind: 'application', company: 'A Ltd', number: '1', issued: applied }), list('A Ltd', ['Jo Example: 100']), ...bills.map((issued, i) => paper(`bill-${i + 1}.pdf`, { kind: 'proof of address', company: 'A Ltd', issued }))] },
      config: box.config.parse({ papers: [{ kind: 'proof of address', days: 90 }] }), ctx: {} as any,
    } as any)) as any).points.map((x: any) => x.what)
    expect(await aged('2024-01-07', '2026-11-07')).toEqual(['bill-1.pdf is dated 2026-11-07, which is after the application of 2024-01-07, so its age cannot be checked'])
    // one that is in time is enough, and an old one beside a later one is still old
    expect(await aged('2026-12-07', '2026-12-20', '2026-11-18')).toEqual([])
    expect(await aged('2026-12-07', '2026-12-20', '2026-03-02')).toEqual(['The proof of address was 280 days old on the day of the application, and 90 are allowed', 'bill-1.pdf is dated 2026-12-20, which is after the application of 2026-12-07, so its age cannot be checked'])
    expect(await aged('2026-12-07', '2026-12-07')).toEqual([])
  })

  it('a document that could not be read is a point, so nobody thinks it was looked at', async () => {
    const r = await work(list('A Ltd', ['Jo Example: 100']), { nodes: { text: { filename: 'photo.jpg', text: '' }, read: null } })
    expect(r.points.map((x: any) => x.point)).toEqual(['unreadable: photo.jpg'])
  })
})
