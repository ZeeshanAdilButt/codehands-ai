import { readFileSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import { combinedFakeModel, platformFor, seedBlueprint, runBlueprintCase, type Platform } from '@ap/control-api'
import type { ModelRequest } from '@ap/ports'
import { blueprints } from '../blueprints/index.ts'
import bp, { playbookModel } from '../blueprints/contract-playbook/index.ts'
import { clausesOf, partsOf, untiedNumbers } from '../blueprints/contract-playbook/components/split-clauses.ts'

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

  it('rates a clause by the exception an annex makes to it, also when the annex says "Section 3.1"', async () => {
    const text = fixture('dpa-annex-exception.txt').replace('Clause 3.1 does not', 'Section 3.1 does not')
    const [filename, contentType] = ['dpa-annex-section.txt', 'text/plain']
    const ref = `${T}/blueprints/${bp.meta.name}/${filename}`
    await p.documents.put(ref, Buffer.from(text), { contentType })
    await p.root.forTenant(T).query('insert into documents (tenant_id, key, filename, content_type, size) values ($1,$2,$3,$4,$5) on conflict do nothing', [T, ref, filename, contentType, Buffer.byteLength(text)])
    // the same as case 4 expects of the contract that says "Clause 3.1"
    const r = await runBlueprintCase(p, bp, T, { ...caseOf('4 '), name: 'the exception names a section', input: { filename, contentType, ref } })
    expect(r.problems).toEqual([])
    const view = await viewOf(p, r.runId)
    expect(outputOf(view, 'gather').list[0]).toMatchObject({ clause: '3', topic: 'Security', rating: 'not accepted', quoteFrom: 'Annex B', quote: expect.stringContaining('Section 3.1 does not') })
    expect(view.reviews[0]!.question).toContain('Clause 3, Security: not accepted, because of Annex B')
  })

  it('tells the lawyer about a number it could not tie to a clause, and rates the clause without it', async () => {
    const text = fixture('dpa-annex-exception.txt').replace('Clause 3.1 does not', 'Item 3.1 does not')
    const [filename, contentType] = ['dpa-annex-item.txt', 'text/plain']
    const ref = `${T}/blueprints/${bp.meta.name}/${filename}`
    await p.documents.put(ref, Buffer.from(text), { contentType })
    await p.root.forTenant(T).query('insert into documents (tenant_id, key, filename, content_type, size) values ($1,$2,$3,$4,$5) on conflict do nothing', [T, ref, filename, contentType, Buffer.byteLength(text)])
    const r = await runBlueprintCase(p, bp, T, { ...caseOf('4 '), name: 'the exception names an item', input: { filename, contentType, ref }, expect: { status: 'waiting', outputs: {} } })
    const view = await viewOf(p, r.runId)
    // "Item" is no word this step knows, so the exception is not beside clause 3. The lawyer has to hear of it
    expect(outputOf(view, 'gather').list.find((f: any) => f.topic === 'Security')).toMatchObject({ clause: '3', rating: 'standard' })
    expect(outputOf(view, 'clauses').warnings).toEqual([expect.stringMatching(/^Annex B names 3\.1 /)])
    expect(view.reviews[0]!.question).toMatch(/Annex B names 3\.1 without a word such as "clause" before it: ".*Item 3\.1 does not apply to the test systems\.".*Please check whether it is one/)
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

describe('what another part of the contract says about a clause', () => {
  const exception = fixture('dpa-annex-exception.txt')
  const read = (text: string) => {
    const { parts, warnings } = partsOf(text)
    return { clauses: clausesOf(parts), warnings: [...warnings, ...untiedNumbers(parts)] }
  }
  const named = (words: string) => read(exception.replace('Clause 3.1 does not', `${words} does not`))
  const clause = (r: ReturnType<typeof read>, n: string) => r.clauses.find((c) => c.number === n)!

  it.each([
    'Clause 3.1', 'clause 3.1', 'CLAUSE 3.1', 'Sub-clause 3.1', 'Subclause 3.1', 'Section 3.1', 'SECTION 3.1', 'Sub-section 3.1', 'Subsection 3.1',
    'Article 3.1', 'ARTICLE 3.1', 'Paragraph 3.1', 'PARAGRAPH 3.1', 'cl. 3.1', 'Cl. 3.1', '\u00A7 3.1', '\u00A73.1', '\u00A7\u00A7 2.1 and 3.1',
    'Clause\n3.1', 'Section\n3.1', 'Article\n3.1', 'Clauses 2.1 and 3.1', 'Sections 2.1, 2.2 and 3.1', 'Section 2.1 or Section 3.1', 'Articles 2.1 to\n3.1',
  ])('is found when it is written as "%s"', (words) => {
    const r = named(words)
    expect(clause(r, '3').attached).toContainEqual({ from: 'Annex B', why: 'refers to clause 3', text: expect.stringContaining('apply to the test systems') })
    expect(clause(r, 'Annex B').attached).toContainEqual({ from: 'clause 3.1', why: 'this clause refers to it', text: expect.stringContaining('keeps the security measures') })
    expect(r.warnings).toEqual([])
  })

  it('is found when the line breaks after the word inside a clause, and the number does not become a piece of that clause', () => {
    const r = read(exception.replace('6.1 The Customer may audit', '6.1 The test systems are not audited, because of Section\n3.1 and of Annex B.\n6.2 The Customer may audit'))
    expect(clause(r, '3').attached).toContainEqual({ from: 'clause 6.1', why: 'refers to clause 3', text: expect.stringContaining('because of Section\n3.1 and of Annex B.') })
    expect(r.clauses.flatMap((c) => c.attached).filter((a) => a.from === 'clause 3.1').every((a) => a.text.startsWith('3.1 The Provider keeps'))).toBe(true)
    expect(r.warnings).toEqual([])
  })

  it('leaves a law or another contract alone, and takes "of this agreement" as its own', () => {
    const law = read(exception.replace('Clause 3.1 does not', 'Article 3 of the GDPR and Section 3.1 of the Data Protection Act do not'))
    expect(clause(law, '3').attached.map((a) => a.from)).not.toContain('Annex B')
    expect(law.warnings).toEqual([])
    const short = named('Article 3(1) GDPR and Article 3.1 UK GDPR')
    expect(clause(short, '3').attached.map((a) => a.from)).not.toContain('Annex B')
    expect(short.warnings).toEqual([])
    // every agreement counts as this one, because a contract often calls itself by a name
    for (const own of ['Section 3.1 of this agreement', 'Article 3.1 of the Agreement', 'Clause 3.1 of the Data Processing Agreement', 'Clause 3.1 of the Main Agreement']) {
      expect(clause(named(own), '3').attached.map((a) => a.from)).toContain('Annex B')
    }
  })

  it('warns the lawyer about a number that it could not tie to a clause', () => {
    expect(named('Clause 3.7').warnings).toEqual([expect.stringMatching(/^Annex B refers to clause 3\.7, and clause 3 has no part with that number/)])
    expect(named('Section 12.4').warnings).toEqual([expect.stringMatching(/^Annex B refers to clause 12\.4, and this text has no clause 12/)])
    // a way of writing it that is not known: nothing is attached, and that is said
    for (const words of ['Item 3.1', 'No. 3.1', 'The duty in 3.1']) {
      const r = named(words)
      expect(clause(r, '3').attached.map((a) => a.from)).not.toContain('Annex B')
      expect(r.warnings).toEqual([expect.stringMatching(/^Annex B names 3\.1 .*Clause 3\.1 is in this text.*not read as a reference/)])
    }
  })

  it('does not warn about a share, an amount or a number that no clause has', () => {
    for (const words of ['A fee of 3.1% of the Fees', 'A fee of EUR 3.1 million', 'Version 9.4 of the payroll system']) expect(named(words).warnings).toEqual([])
  })

  it('has nothing to warn about in the sample contracts', () => {
    for (const f of readdirSync(join(bp.dir, 'fixtures')).filter((x) => x.endsWith('.txt'))) expect([f, read(fixture(f)).warnings]).toEqual([f, []])
  })
})

describe('a contract whose numbers start again', () => {
  const main = '1. Scope\nThe Provider hosts the payroll system.\n\n2. Liability\nThe liability is limited as clause 4 says.\n\n3. Term\nThis agreement runs for one year.\n\n'

  it('tells the lawyer that the cut is not sure when a part without "Annex" or "Schedule" counts from 1 again', () => {
    const terms = 'Terms of service\n\n1. Hours\nThe service runs on working days.\n\n2. Help\nHelp comes by email.\n\n3. Changes\nChanges come with 30 days of notice.\n\n4. Fees\nThe fees are paid each month.\n\n5. Data\nData stays in one country.\n\n6. End\nEither side can end the service.\n'
    const { parts, warnings } = partsOf(main + terms)
    expect(parts.map((x) => x.text).join('')).toBe(main + terms)
    expect(warnings).toEqual([expect.stringMatching(/^The numbers start again at 1 in clause 3, at "1\. Hours".*clauses 4 to 6 may belong to it/)])
    // a shorter one ends up in the last clause as a whole
    const short = partsOf(main + 'Terms of service\n\n1. Hours\nThe service runs on working days.\n\n2. Help\nHelp comes by email.\n')
    expect(short.parts.map((x) => x.number)).toEqual(['1', '2', '3'])
    expect(short.warnings).toEqual([expect.stringMatching(/^The numbers start again at 1 in clause 3, at "1\. Hours"/)])
  })

  it('says nothing about a table of contents or a list that cannot be taken for clauses', () => {
    expect(partsOf(`Agreement\n\n1. Scope\n2. Liability\n3. Term\n\n${main}`).warnings).toEqual([])
    expect(partsOf(main.replace('runs for one year.', 'has two parts:\n1. The first year;\n2. Each year after it.') + '4. End\nEither side can end it.\n').warnings).toEqual([])
    expect(partsOf(main.replace('hosts the payroll system.', 'does two things:\n1. it hosts the system\n2. it helps by email')).warnings).toEqual([])
  })

  it('says it too when a list could be taken for the clauses that follow, because the numbers alone do not tell', () => {
    const { warnings } = partsOf(main.replace('hosts the payroll system.', 'does two things:\n1. Hosting;\n2. Help by email.'))
    expect(warnings).toEqual([expect.stringMatching(/^The numbers start again at 1 in clause 1, at "1\. Hosting;".*clauses 2 to 3 may belong to it/)])
  })
})
