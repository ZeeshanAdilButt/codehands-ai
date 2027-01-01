import { readFileSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import { combinedFakeModel, platformFor, seedBlueprint, runBlueprintCase, type Platform } from '@ap/control-api'
import type { ModelRequest } from '@ap/ports'
import { blueprints } from '../blueprints/index.ts'
import bp, { playbookModel } from '../blueprints/contract-playbook/index.ts'
import { clausesOf, partsOf } from '../blueprints/contract-playbook/components/split-clauses.ts'

const T = 'demo'
const fixture = (name: string) => readFileSync(join(bp.dir, 'fixtures', name), 'utf8').replace(/\r\n/g, '\n')
const caseOf = (name: string) => bp.cases.find((c) => c.name.startsWith(name))!
const viewOf = async (p: Platform, runId: string) => (await p.services.runs.get(T, runId))!
type View = Awaited<ReturnType<typeof viewOf>>
const outputOf = (view: View, box: string) => view.nodes.find((n) => n.nodeId === box)!.output as any

describe('contract playbook blueprint', () => {
  let p: Platform
  let fakes: Record<string, any>
  const run = async (name: string) => {
    const r = await runBlueprintCase(p, bp, T, caseOf(name))
    return { ...r, view: await viewOf(p, r.runId) }
  }
  beforeAll(async () => {
    p = await platformFor(bp)
    fakes = (await seedBlueprint(p, bp, T)).fakes
  })
  afterAll(() => p.close())

  it('files nothing while the lawyer has not decided, and one review after that', async () => {
    const waiting = await runBlueprintCase(p, bp, T, { ...caseOf('1 '), name: 'undecided', answers: [] })
    expect(waiting.status).toBe('waiting')
    expect(fakes.contracts.requests).toEqual([])
    await run('1 ')
    expect(fakes.contracts.records).toHaveLength(1)
    const { body, method, path } = fakes.contracts.records[0]
    expect([method, path, body.contract]).toEqual(['POST', '/contract-reviews', 'dpa-standard.txt'])
    expect(body.notice).toMatch(/not legal advice/)
  })

  it('does not file the same text twice without asking, and files nothing when the lawyer says no', async () => {
    const before = fakes.contracts.records.length
    expect((await run('11 ')).path.at(-1)).toBe('again')
    expect((await run('12 ')).status).toBe('finished')
    expect(fakes.contracts.records).toHaveLength(before)
  })

  it('files a second review when the lawyer wants one, and none when they do not', async () => {
    const yes = { decision: 'approved' as const, by: 'Ada' }
    const before = fakes.contracts.records.length
    const again = (name: string, last: 'approved' | 'rejected') => runBlueprintCase(p, bp, T, { ...caseOf('1 '), name, answers: [yes, { ...yes, decision: last }] })
    const no = await again('a repeat', 'rejected')
    expect([no.status, no.path.at(-1)]).toEqual(['finished', 'again'])
    expect(fakes.contracts.records).toHaveLength(before)
    expect((await again('a second one', 'approved')).path.slice(-3)).toEqual(['seen', 'again', 'file'])
    expect(fakes.contracts.records).toHaveLength(before + 1)
    expect(fakes.contracts.records.at(-1).body).toEqual(fakes.contracts.records[0].body)
  })

  it('shows every part of the contract with words from it, and a rule beside each rating', async () => {
    const { view } = await run('7 ')
    const { findings } = view.reviews[0]!.data as any
    const text = fixture('dpa-publicity.txt')
    expect(new Set(findings.map((f: any) => f.clause))).toEqual(new Set(['Opening', '1', '2', '3', '4', '5', '6', '7', '8', '9', 'Annex A']))
    for (const f of findings) {
      expect(text).toContain(f.quote)
      expect(f.rules.length > 0).toBe(f.rating !== 'not covered')
    }
    expect(findings.find((f: any) => f.title === 'Publicity')).toMatchObject({ rating: 'not covered', rules: [] })
  })

  it('tells the lawyer which topic is missing and which rule asks for it', async () => {
    const { view } = await run('3 ')
    expect(view.reviews[0]!.question).toContain('No clause is about "Audit"')
    expect((view.reviews[0]!.data as any).missingTopics).toEqual([{ topic: 'Audit', rules: [expect.objectContaining({ id: 'audit', text: expect.stringContaining('audit the processor once a year') })] }])
  })

  it('asks for every required topic by the title of a rule that exists and is found', async () => {
    const expected = (bp.ir.nodes.gather!.config as any).expected as string[]
    const dir = join(bp.dir, 'knowledge', 'contract-playbook')
    const titles = readdirSync(dir).map((f) => readFileSync(join(dir, f), 'utf8')).filter((t) => /^tags: required$/m.test(t)).map((t) => /^title: (.*)$/m.exec(t)![1])
    expect([...expected].sort()).toEqual(titles.sort())
    for (const topic of expected) expect((await p.knowledge.search(T, 'contract-playbook', topic, { take: 20 })).passages.map((x: any) => x.title)).toContain(topic)
  })

  it('leaves prompts of other workflows to their own stand-in', () => {
    expect(playbookModel({ prompt: '', meta: { promptKey: 'judge.checklist' } } as ModelRequest)).toHaveProperty('error')
  })
})

describe('a workflow that somebody changed', () => {
  async function withYaml(yaml: string, name: string, check: (view: View, requests: any[]) => void) {
    expect(yaml).not.toBe(bp.workflowYaml)
    const p = await platformFor(bp)
    try {
      const { fakes } = await seedBlueprint(p, { ...bp, workflowYaml: yaml }, T) as any
      const r = await runBlueprintCase(p, bp, T, { ...caseOf(name), answers: [] })
      check(await viewOf(p, r.runId), fakes.contracts.requests)
    } finally { await p.close() }
  }

  it('still files nothing when the lawyer was taken out of it', () => withYaml(
    bp.workflowYaml.replace('findings -> lawyer', 'findings -> seen').replace('  - lawyer.approved -> seen\n', '').replaceAll('$.nodes.lawyer.data', '$.nodes.findings.review')
      .replace(/  lawyer:\n(?:    .*\n)+/, ''),
    '1 ',
    (view, requests) => {
      expect(view.nodes.some((n) => n.nodeId === 'lawyer')).toBe(false)
      expect(view.events.find((e) => e.type === 'policy.blocked')?.data.message).toBe('No review of a contract is filed without a lawyer')
      expect(requests).toEqual([])
    },
  ))

  it('finds the same with four clauses at a time', () => withYaml(
    bp.workflowYaml.replace('over: $.nodes.clauses.clauses\n', 'over: $.nodes.clauses.clauses\n    config: { parallel: 4 }\n'),
    '2 ',
    (view) => {
      const { list, missing } = outputOf(view, 'gather')
      expect(list).toHaveLength(12)
      expect(list[0]).toMatchObject({ topic: 'Liability', rating: 'not accepted', quoteFrom: 'clause 1.3' })
      expect(missing).toEqual([])
    },
  ))
})

it('gets its own stand-in also where all blueprints run together, as in the console', async () => {
  const p = await platformFor({ ...bp, fakeModel: combinedFakeModel(blueprints.map((b) => b.fakeModel)) })
  try {
    await seedBlueprint(p, bp, T)
    expect((await runBlueprintCase(p, bp, T, caseOf('2 '))).problems).toEqual([])
  } finally { await p.close() }
})

describe('a model that does not keep to the rules', () => {
  /** One of the sample contracts, read by a model that answers what we want it to. */
  async function withModel(answer: (req: ModelRequest) => unknown, check: (view: View) => void) {
    const p = await platformFor({ ...bp, fakeModel: answer })
    try {
      const { fakes } = await seedBlueprint(p, bp, T) as any
      const r = await runBlueprintCase(p, bp, T, { ...caseOf('1 '), answers: [] })
      check(await viewOf(p, r.runId))
      expect(fakes.contracts.requests).toEqual([])
    } finally { await p.close() }
  }
  const onClause = (n: string, change: (answer: any, req: ModelRequest) => unknown) => (req: ModelRequest) => {
    const answer = playbookModel(req)
    return req.prompt.includes(`\nClause ${n}:\n`) ? change(answer, req) : answer
  }

  it('is asked again after a quote that is not in the contract', () => withModel(
    onClause('8', (a, req) => (/Your earlier answer was rejected/.test(req.prompt) ? a : { findings: [{ ...a.findings[0], quote: 'The liability of the Provider has no limit' }] })),
    (view) => {
      expect(view.events.filter((e) => e.type === 'node.retried').map((e) => String(e.data.error))).toEqual([expect.stringContaining('the quote is not in the contract')])
      expect(outputOf(view, 'gather').missing).toEqual([])
    },
  ))

  it('makes the lawyer read the clause when no try can be proven, and the topic does not count as covered', () => withModel(
    onClause('8', (a) => ({ findings: [{ ...a.findings[0], quote: 'The liability of the Provider has no limit' }] })),
    (view) => {
      const { review, attention } = outputOf(view, 'findings')
      expect(review.readYourself).toEqual([expect.objectContaining({ clause: '8', clauseText: expect.stringContaining('100% of the Fees') })])
      expect(review.missingTopics.map((m: any) => m.topic)).toEqual(['Liability'])
      expect(attention.join('\n')).toMatch(/Clause 8: please read it yourself/)
      expect(view.reviews).toHaveLength(1)
    },
  ))

  it('cannot name a rule that was not found, or call a clause standard without one', () => withModel(
    onClause('6', (a, req) => (/needs the rule that says so/.test(req.prompt) ? a : /there is no rule house-rule/.test(req.prompt) ? { findings: [{ ...a.findings[0], rules: [] }] } : { findings: [{ ...a.findings[0], rules: ['house-rule'] }] })),
    (view) => {
      expect(view.events.filter((e) => e.type === 'node.retried')).toHaveLength(2)
      expect(outputOf(view, 'gather').list.find((f: any) => f.clause === '6')).toMatchObject({ topic: 'Audit', rating: 'standard' })
    },
  ))
})

describe('cutting a contract into clauses', () => {
  const numbers = (text: string) => partsOf(text).parts.map((x) => x.number)

  it('loses no character', () => {
    for (const f of readdirSync(join(bp.dir, 'fixtures')).filter((x) => x.startsWith('dpa-') && x.endsWith('.txt'))) {
      const text = fixture(f)
      expect(partsOf(text).parts.map((x) => x.text).join('')).toBe(text)
    }
  })

  it('takes the clauses and not the table of contents or a list inside a clause', () => {
    const text = `Agreement\n\n1. Scope\n2. Fees\n3. End\n\n1. Scope\nThe work has steps:\n1. plan\n2. build\n\n2. Fees\nThe fee is fixed and is paid once.\n\n3. End\nEither side can end it.\n`
    const { parts } = partsOf(text)
    expect(parts.map((x) => x.text).join('')).toBe(text)
    expect(parts.map((x) => [x.number, x.text])).toEqual([
      ['Opening', 'Agreement\n\n1. Scope\n2. Fees\n3. End\n\n'],
      ['1', '1. Scope\nThe work has steps:\n1. plan\n2. build\n\n'],
      ['2', '2. Fees\nThe fee is fixed and is paid once.\n\n'],
      ['3', '3. End\nEither side can end it.\n'],
    ])
  })

  it('does not take a page number for a clause', () => {
    const { parts } = partsOf('Agreement\n1\n\n1. Scope\nText that goes on\n2\non the next page.\n\n2. Fees\nText.\n')
    expect(parts.map((x) => [x.number, x.title])).toEqual([['Opening', 'Before clause 1'], ['1', 'Scope'], ['2', 'Fees']])
  })

  it('says so when a number is left out, and finds nothing in a text without clauses', () => {
    expect(partsOf('1. Scope\nText.\n\n2. Fees\nText.\n\n4. End\nText.\n').warnings).toEqual(['The numbers go from clause 2 to clause 4'])
    expect(numbers('Dear all,\nwe agreed on 3 things.\n')).toEqual([])
  })

  it('brings along what changes a clause, also from the other end of the contract', () => {
    const of = (f: string, n: string) => clausesOf(partsOf(fixture(f)).parts).find((c) => c.number === n)!.attached
    expect(of('dpa-fees-of-one-month.txt', '8')).toEqual([{ from: 'clause 1.3', why: 'says what "Fees" means', text: expect.stringContaining('last full month') }])
    expect(of('dpa-annex-exception.txt', '3').map((a) => a.from)).toContain('Annex B')
    expect(of('dpa-standard.txt', '3').map((a) => a.from)).not.toContain('Annex B')
  })
})
