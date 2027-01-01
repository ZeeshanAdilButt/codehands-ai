import { describe, it, expect, beforeAll, beforeEach, afterAll } from 'vitest'
import { z } from 'zod'
import type { ModelRequest } from '@ap/ports'
import { defineComponent, library } from '@ap/components'
import { COMPARE_SYSTEM, CLAIMS_SYSTEM, migrateQuality } from '@ap/quality'
import type { Platform } from '@ap/control-api'
import { deploy, miniPlatform, T } from './helpers.ts'
import { review, runMsg, triagePlatform } from './quality-helpers.ts'

/**
 * Judges for texts with no single right answer. The model is scripted, so these tests show what the service does with an
 * answer, and nothing about how well a real model judges.
 */

const Article = z.object({ id: z.string(), text: z.string() })
const Mail = z.object({ question: z.string(), body: z.string(), articles: z.array(Article).default([]) })
const mail = defineComponent({ kind: 'trigger', name: 'triggers/mail', config: z.object({}), input: Mail, output: Mail, async run({ input }) { return input } })
/** Stands for the step that writes the reply: it gives the text it was told to. */
const write = defineComponent({ kind: 'code', name: 'code/write', config: z.object({}), input: Mail, output: z.object({ body: z.string() }), async run({ input }) { return { body: input.body } } })
const YAML = `
workflow: reply
nodes:
  start: { use: triggers/mail }
  write: { use: code/write, in: { question: $.trigger.question, body: $.trigger.body, articles: $.trigger.articles } }
edges:
  - start -> write
`

let p: Platform
let script: (req: ModelRequest, n: number) => unknown
let asked: ModelRequest[]
const judges = () => p.quality.judges

beforeAll(async () => {
  p = await miniPlatform([mail, write, library.find((c) => c.name === 'reviews/person')!], { fakeModel: (req) => { asked.push(req); return script(req, asked.length) } })
  await deploy(p, YAML)
}, 60_000)
// one platform for the file, and nothing of the test before
beforeEach(async () => {
  asked = []
  script = byWords
  await p.root.exec('truncate runs, node_runs, reviews, test_cases, test_results, test_rules, audit_log, judges, judge_versions, judge_verdicts, judge_calibrations, judge_comparisons, human_labels, human_marks cascade')
})
afterAll(() => p.close())

const run = async (body: string, o: { question?: string; articles?: { id: string; text: string }[] } = {}) => {
  const { runId } = await p.engine.createRun({ tenantId: T, workflow: 'reply', input: { question: o.question ?? 'Can I return it?', body, articles: o.articles ?? [] }, triggerKind: 'api' })
  await p.engine.process(T, runId)
  return runId
}
const row = async (sql: string, values: unknown[] = []) => p.root.forTenant(T).query(sql, values)

const ANSWERS = { id: 'answers', question: 'Does it answer the question?' }
const POLITE = { id: 'polite', question: 'Is it polite?' }
const SHORT = { id: 'short', question: 'Is it short?', must: false }
const textOf = (req: ModelRequest) => /<text>\n([\s\S]*)\n<\/text>/.exec(req.prompt)?.[1] ?? ''
const idsOf = (req: ModelRequest) => [...req.prompt.matchAll(/^- (\w+): /gm)].map((m) => m[1]!)
/** Says no to a question when the text holds `no-<id>`, and cannot tell with `hm-<id>`. */
function byWords(req: ModelRequest): unknown {
  const text = textOf(req)
  return { answers: idsOf(req).map((id) => ({ id, answer: text.includes(`no-${id}`) ? 'no' : text.includes(`hm-${id}`) ? 'cannot tell' : 'yes', quote: '', reason: `looked at ${id}` })) }
}
const say = (answers: Record<string, string>, quote = '') => (req: ModelRequest) => ({ answers: idsOf(req).map((id) => ({ id, answer: answers[id] ?? 'yes', quote, reason: '' })) })

const checklist = (o: object = {}) => judges().create(T, { workflow: 'reply', nodeId: 'write', name: 'good reply', model: 'fake-judge', checks: [ANSWERS, POLITE, SHORT], text: 'output.body', about: 'input.question', ...o })

describe('a judge with a list of questions', () => {
  it('works out the result in code and keeps each answer', async () => {
    const id = await checklist()
    const good = await judges().grade(T, id, await run('Yes, within 30 days.'))
    expect(good).toMatchObject({ verdict: 'pass', reason: null, confidence: null, warnings: [], cached: false, version: 1 })
    expect(asked[0]!.system).toContain('You check a text against a list of questions')
    expect(asked[0]!.prompt).toContain('<about>\nCan I return it?\n</about>')
    expect(textOf(asked[0]!)).toBe('Yes, within 30 days.')

    const soft = await judges().grade(T, id, await run('no-short'))
    expect(soft).toMatchObject({ verdict: 'pass', warnings: ['short'], reason: 'Passed, with a warning: Is it short? no. looked at short' })
    const failed = await run('no-polite')
    expect(await judges().grade(T, id, failed)).toMatchObject({ verdict: 'fail', decidedBy: ['polite'], reason: 'Is it polite? no. looked at polite' })
    const calls = asked.length
    const again = await judges().grade(T, id, failed)
    expect(again).toMatchObject({ cached: true, verdict: 'fail', decidedBy: ['polite'] })
    expect(again.answers).toMatchObject([{ id: 'answers', answer: 'yes' }, { id: 'polite', answer: 'no' }, { id: 'short', answer: 'yes' }])
    expect(asked).toHaveLength(calls)
    expect((await judges().verdicts(T, id, { runId: failed }))[0]).toMatchObject({ runId: failed, verdict: 'fail' })
  })

  it('does not count an answer whose quote is not in the text, and refuses one that leaves a question out', async () => {
    const id = await checklist()
    const r = await run('Yes, within 30 days.')
    script = say({}, 'within 60 days')
    expect(await judges().grade(T, id, r)).toMatchObject({ verdict: 'unsure', decidedBy: ['answers', 'polite'], answers: [{ proof: 'not in the text', answer: 'cannot tell' }, {}, {}] })
    script = () => ({ answers: [{ id: 'answers', answer: 'yes', quote: '', reason: '' }] })
    await expect(judges().grade(T, id, r, { force: true })).rejects.toThrow(/"polite" was not answered/)
    script = () => ({ verdict: 'pass' })
    await expect(judges().grade(T, id, r, { force: true })).rejects.toThrow(/no list "answers"/)
  })

  it('reads a whole output as text, so that a quote with its own quotation marks is found', async () => {
    const id = await checklist({ text: undefined, about: null })
    script = say({}, 'the "green" one\nand')
    expect((await judges().grade(T, id, await run('Take the "green" one\nand smile.'))).verdict).toBe('pass')
    expect(textOf(asked[0]!)).toBe('body: Take the "green" one\nand smile.')
    expect(asked[0]!.prompt).not.toContain('<about>')
  })

  it('asks no model about an empty text, and says when the place is wrong', async () => {
    expect(await judges().grade(T, await checklist(), await run(' '))).toMatchObject({ verdict: 'unsure', reason: 'There is no text to read.' })
    await expect(judges().grade(T, await checklist({ text: 'output.boddy' }), await run('x'))).rejects.toThrow(/nothing at "output.boddy"/)
    expect(asked).toEqual([])
  })
})

describe('a judge that is not sure', () => {
  it('asks several times in another order and passes nothing that the votes do not settle', async () => {
    const id = await checklist({ votes: 3 })
    const r = await run('a reply')
    expect(await judges().grade(T, id, r)).toMatchObject({ verdict: 'pass', confidence: 1, votes: ['pass', 'pass', 'pass'] })
    expect(asked.map((c) => idsOf(c)[0])).toEqual(['answers', 'polite', 'short'])
    expect(asked.every((c) => c.temperature === 1)).toBe(true)

    script = (req, n) => say(n % 3 === 0 ? { polite: 'no' } : {})(req)
    const two = await judges().grade(T, id, r, { force: true })
    expect(two.verdict).toBe('pass')
    expect(two.confidence).toBeCloseTo(2 / 3)
    // three answers, three results
    script = (req, n) => say([{}, { polite: 'no' }, { polite: 'cannot tell' }][n % 3]!)(req)
    expect(await judges().grade(T, id, r, { force: true })).toMatchObject({ verdict: 'unsure', reason: expect.stringContaining('The votes differ') })
  })

  it('can be told how many votes have to agree, and can ask more than one model', async () => {
    const id = await checklist({ votes: 3, otherModels: ['fake-second'], minConfidence: 1 })
    script = (req) => say(req.model === 'fake-second' ? { polite: 'no' } : {})(req)
    expect(await judges().grade(T, id, await run('a reply'))).toMatchObject({ verdict: 'unsure', reason: 'Only 2 of 3 votes said pass.' })
    expect(asked.map((c) => c.model)).toEqual(['fake-judge', 'fake-second', 'fake-judge'])
  })

  it('a plain judge can vote too', async () => {
    const id = await judges().create(T, { workflow: 'reply', nodeId: 'write', name: 'plain', model: 'fake-judge', prompt: '{{output}}', votes: 2 })
    script = (_, n) => ({ verdict: n % 2 ? 'pass' : 'fail', reason: 'x' })
    expect(await judges().grade(T, id, await run('a reply'))).toMatchObject({ verdict: 'unsure', confidence: 0.5, reason: 'The votes differ: 1 pass, 1 fail.', answers: null })
  })

  it('calibration says how many cases it decided, and hides neither the unsure nor the unread ones', async () => {
    const id = await checklist({ minSamples: 1 })
    const [good, bad, open, strict, gone] = [await run('fine'), await run('no-polite'), await run('hm-polite'), await run('no-answers'), await run('BROKEN')]
    for (const [r, label] of [[good, 'pass'], [bad, 'fail'], [open, 'fail'], [strict, 'pass'], [gone, 'pass']] as const) await judges().setHumanLabel(T, r!, label, { by: 'dana' })
    script = (req) => (textOf(req) === 'BROKEN' ? { answers: [] } : byWords(req))
    const c = await judges().calibrate(T, id)
    expect(c).toMatchObject({ samples: 3, unsure: 1, unread: 1, coverage: 0.75, confusion: { pass_pass: 1, pass_fail: 1, fail_pass: 0, fail_fail: 1 }, olderCriteria: false })
    expect(c.agreement).toBeCloseTo(2 / 3)
    expect(c.details).toMatchObject({ unsureRuns: [{ runId: open, human: 'fail' }], unreadRuns: [{ runId: gone, why: expect.stringContaining('was not answered') }], trust: null })
    expect(c.details!.questions).toMatchObject([{ id: 'answers', noOnPassed: [strict], onlyCatch: [] }, { id: 'polite', onlyCatch: [bad] }, { id: 'short' }])
    expect((await judges().get(T, id)).latest).toEqual(c)
  })

  it('says from which share of the votes it can be trusted, when there are enough marks', async () => {
    const id = await checklist({ votes: 2, minAgreement: 0.8 })
    const r = await run('fine')
    await judges().setHumanLabel(T, r, 'pass')
    expect((await judges().calibrate(T, id)).details!.trust).toMatchObject({ from: null, note: expect.stringContaining('not enough marks') })
    // ten more runs with the same words: 11 without a miss are enough for 80%
    for (let i = 0; i < 10; i++) await judges().setHumanLabel(T, await run('fine'), 'pass')
    expect((await judges().calibrate(T, id)).details!.trust).toMatchObject({ from: 1, runs: 11, wrong: 0 })
  })

  it('a model that does not answer stops a calibration and does not clear a warning', async () => {
    const id = await checklist({ minSamples: 1 })
    await judges().setHumanLabel(T, await run('no-polite'), 'pass')
    expect((await judges().calibrate(T, id)).warning).toBe(true)
    await judges().setHumanLabel(T, await run('another'), 'pass')
    script = () => { throw new Error('the provider is down') }
    await expect(judges().calibrate(T, id)).rejects.toThrow(/the provider is down/)
    expect(await judges().warnings(T)).toMatchObject([{ judgeId: id }])
    script = byWords
    expect((await judges().calibrate(T, id)).samples).toBe(2)
  })

  it('a field of a test that the judge is not sure about does not pass and is named for a person', async () => {
    const id = await checklist()
    await p.services.tests.setRules(T, 'reply', [{ path: 'nodes.write.body', type: 'judge', judgeId: id }])
    const source = await run('hm-polite')
    await p.services.tests.createCaseFromRun(T, source, { name: 'open', expected: { nodes: { write: { body: 'another good reply' } } } })
    const live = (await p.services.deployments.labels(T, 'reply')).live!.bundleId
    const r = await p.services.tests.scoreBundle(T, 'reply', live)
    expect(r.results[0]).toMatchObject({ score: 0, misses: ['nodes.write.body'], needsPerson: ['nodes.write.body'] })
    expect(r.results[0]!.reasons!['nodes.write.body']).toMatch(/^needs a person, the judge is not sure: Is it polite\?/)
  })
})

describe('claims against the passages the run kept', () => {
  const articles = [{ id: 'KB-1', text: 'You can return a product within 30 days.' }]
  const body = 'You can return it within 30 days. We pay the postage.'
  const sources = (o: object = {}) => judges().create(T, { workflow: 'reply', nodeId: 'write', name: 'from our articles', model: 'fake-judge', passages: 'input.articles', text: 'output.body', ...o })
  const claims = [{ claim: 'Returns are possible for 30 days', from: 'You can return it within 30 days.' }, { claim: 'The shop pays the postage', from: 'We pay the postage.' }]
  const answer = (second: object) => (req: ModelRequest) => req.system === CLAIMS_SYSTEM ? { claims } : { answers: [{ id: 'c1', answer: 'supported', passage: 'KB-1', quote: 'within 30 days', reason: '' }, { id: 'c2', reason: '', passage: '', quote: '', ...second }] }

  it('finds the invented promise, and searches nothing again', async () => {
    const id = await sources()
    const r = await run(body, { articles })
    script = answer({ answer: 'not mentioned' })
    const g = await judges().grade(T, id, r)
    expect(g).toMatchObject({ verdict: 'fail', decidedBy: ['c2'], reason: '1 of 2 claims are not in the passages: 1 not mentioned.', answers: [{ supported: true, passage: 'KB-1' }, { supported: false, claim: 'The shop pays the postage' }] })
    expect(asked).toHaveLength(2)
    expect(asked[1]!.prompt).toContain('<passage id="KB-1">\nYou can return a product within 30 days.')
    // called supported, with words the passage does not have
    script = answer({ answer: 'supported', passage: 'KB-1', quote: 'we pay the postage' })
    expect(await judges().grade(T, id, r, { force: true })).toMatchObject({ verdict: 'unsure', answers: [{}, { supported: false, proof: 'not in the passage' }] })
    script = answer({ answer: 'supported', passage: 'KB-2', quote: 'x' })
    await expect(judges().grade(T, id, r, { force: true })).rejects.toThrow(/no passage "KB-2"/)
  })

  it('has nothing to check in a greeting, and supports nothing without passages', async () => {
    script = (req) => (req.system === CLAIMS_SYSTEM ? { claims: textOf(req).startsWith('Hello') ? [] : claims } : {})
    const id = await sources({ passages: 'nodes.write.articles' })
    await expect(judges().grade(T, id, await run('Hello', { articles }))).rejects.toThrow(/nothing at "nodes.write.articles"/)
    const ok = await sources()
    expect(await judges().grade(T, ok, await run('Hello and thank you', { articles }))).toMatchObject({ verdict: 'unsure', reason: 'There was no claim to check.' })
    expect(await judges().grade(T, ok, await run(body))).toMatchObject({ verdict: 'fail' })
    expect(asked.every((c) => c.system === CLAIMS_SYSTEM)).toBe(true)
  })
})

describe('two texts in both orders', () => {
  const pair = (req: ModelRequest) => ({ first: /<first>\n([\s\S]*?)\n<\/first>/.exec(req.prompt)![1]!, second: /<second>\n([\s\S]*?)\n<\/second>/.exec(req.prompt)![1]! })
  const choose = (pick: (t: { first: string; second: string }) => 'first' | 'second') => (req: ModelRequest) => { expect(req.system).toBe(COMPARE_SYSTEM); return { reason: 'r', better: pick(pair(req)) } }

  it('a judge that always picks the first gives ties only', async () => {
    const id = await checklist()
    script = choose(() => 'first')
    expect(await judges().compare(T, id, await run('one'), await run('two'))).toMatchObject({ result: 'tie', warnings: [expect.stringContaining('the order decided')] })
    expect(asked).toHaveLength(2)
  })

  it('the winner by a word is the same both ways round, and is kept', async () => {
    const id = await checklist()
    const [a, b] = [await run('a fine reply'), await run('a poor reply')]
    script = choose((t) => (t.first.includes('fine') ? 'first' : 'second'))
    const ab = await judges().compare(T, id, a, b)
    expect(ab).toMatchObject({ result: 'a', lengthA: 12, lengthB: 12, warnings: [], cached: false })
    expect(await judges().compare(T, id, b, a)).toMatchObject({ result: 'b', answers: ab.answers, cached: true })
    expect(asked).toHaveLength(2)
  })

  it('warns when the longer one wins, and asks nothing about equal texts', async () => {
    const id = await checklist()
    const [short, long] = [await run('a reply'), await run('a reply that goes on and on')]
    script = choose((t) => (t.first.length > t.second.length ? 'first' : 'second'))
    expect(await judges().compare(T, id, short, long)).toMatchObject({ result: 'b', lengthA: 7, lengthB: 27, warnings: [expect.stringContaining('longer')] })
    const calls = asked.length
    expect(await judges().compare(T, id, short, await run('a reply'))).toMatchObject({ result: 'tie', answers: [] })
    expect(asked).toHaveLength(calls)
  })

  it('says when it judges a text that its own model wrote', async () => {
    const t = await triagePlatform({ fakeModel: (req) => (req.meta?.promptKey === 'sort.main' ? { label: /refund/.test(req.prompt.split('Message:')[1]!) ? 'refund' : 'other' } : { reason: 'r', better: 'same' }) })
    const judge = (model: string) => t.quality.judges.create(T, { workflow: 'triage', nodeId: 'sort', name: model, model, checks: [ANSWERS], text: 'output.label', about: null })
    const [a, b] = [await runMsg(t, 'refund me'), await runMsg(t, 'hello')]
    // this judge has no place for what a text is about, and the two messages differ
    const apart = 'the two runs did not get the same input, and this judge has no place that says what a text is about, so the two texts may answer different things'
    expect((await t.quality.judges.compare(T, await judge('fake-sort'), a, b)).warnings).toEqual(['fake-sort judges a text it wrote itself', apart])
    expect((await t.quality.judges.compare(T, await judge('fake-other'), a, b)).warnings).toEqual([apart])
    await t.close()
  })

  it('does not warn about the input when both runs got the same one', async () => {
    // scripted: the label changes from call to call, so the same message gets two texts
    let n = 0
    const t = await triagePlatform({ fakeModel: (req) => (req.meta?.promptKey === 'sort.main' ? { label: n++ % 2 ? 'other' : 'refund' } : { reason: 'r', better: 'same' }) })
    const id = await t.quality.judges.create(T, { workflow: 'triage', nodeId: 'sort', name: 'no about', model: 'fake-other', checks: [ANSWERS], text: 'output.label', about: null })
    const [a, b] = [await runMsg(t, 'hello'), await runMsg(t, 'hello')]
    expect(await t.quality.judges.compare(T, id, a, b)).toMatchObject({ result: 'tie', answers: [{ better: 'same' }, { better: 'same' }], warnings: [] })
    await t.close()
  })

  it('refuses answers to different questions, one run twice, and a judge without questions', async () => {
    const id = await checklist()
    const a = await run('one')
    await expect(judges().compare(T, id, a, await run('two', { question: 'Where is it?' }))).rejects.toThrow(/do not answer the same thing/)
    await expect(judges().compare(T, id, a, a)).rejects.toThrow(/two different runs/)
    const plain = await judges().create(T, { workflow: 'reply', nodeId: 'write', name: 'plain', model: 'fake-judge', prompt: '{{output}}' })
    await expect(judges().compare(T, plain, a, await run('two'))).rejects.toThrow(/list of questions/)
  })
})

describe('marks from people', () => {
  it('keeps one mark for each person, with reasons, and decides by more than half', async () => {
    const r = await run('a reply')
    await judges().setHumanLabel(T, r, 'fail', { by: 'ana', reasons: ['wrong fact'], note: 'the price' })
    await judges().setHumanLabel(T, r, 'pass', { by: 'ben', reasons: ['tone'] })
    expect(await judges().getHumanLabel(T, r, { by: 'ana' })).toMatchObject({ label: 'pass', people: 2, mine: { label: 'fail', reasons: ['wrong fact'], note: 'the price' }, others: [{ label: 'pass', reasons: ['tone'] }] })
    // somebody who has not marked it yet hears that there are marks, and not what they say
    expect(await judges().getHumanLabel(T, r, { by: 'cem' })).toMatchObject({ mine: null, people: 2, others: null })
    await judges().setHumanLabel(T, r, 'fail', { by: 'cem' })
    await judges().setHumanLabel(T, r, 'pass', { by: 'ben', note: 'still' })
    expect(await judges().getHumanLabel(T, r)).toMatchObject({ label: 'fail', people: 3 })
    await expect(judges().setHumanLabel(T, r, 'fail', { reasons: ['ugly' as never] })).rejects.toThrow(/a reason is one of/)
  })

  it('"cannot tell" is a mark and no label', async () => {
    const r = await run('a reply')
    await judges().setHumanLabel(T, r, 'cannot tell', { by: 'ana' })
    expect(await judges().getHumanLabel(T, r, { by: 'ana' })).toMatchObject({ label: null, people: 1, mine: { label: 'cannot tell' } })
    expect(await judges().calibrate(T, await checklist())).toMatchObject({ samples: 0, unsure: 0, coverage: null, details: { people: { people: 1, cannotTell: 1 } } })
  })

  it('says how far people agree, and nothing with one person', async () => {
    const id = await checklist()
    const runs = [await run('1'), await run('2'), await run('3'), await run('4')]
    for (const [i, r] of runs.entries()) await judges().setHumanLabel(T, r, i % 2 ? 'fail' : 'pass', { by: 'ana' })
    expect(await judges().peopleAgreement(T, id)).toMatchObject({ alpha: null, people: 1, sharedRuns: 0, note: expect.stringContaining("One person's view") })
    for (const [i, r] of runs.entries()) await judges().setHumanLabel(T, r, i % 2 || i === 2 ? 'fail' : 'pass', { by: 'ben', nodeId: 'write' })
    const got = await judges().peopleAgreement(T, id)
    expect(got).toMatchObject({ people: 2, sharedRuns: 4, sameMark: 3 })
    // by hand: 8 values, 3 pass and 5 fail, 6 of them matched: (7 * 6 - 26) / (56 - 26)
    expect(got.alpha).toBeCloseTo(16 / 30)
  })

  it('an open text that a reviewer changed is asked about, and is a fail only for a plain judge', async () => {
    const r = await run('a reply')
    await review(p, r, { decision: 'approved', changes: { body: 'a warmer reply' } }, { node: 'write' })
    const id = await checklist()
    expect(await judges().calibrate(T, id)).toMatchObject({ samples: 0, details: { askWhy: 1 } })
    await judges().setHumanLabel(T, r, 'pass', { by: 'ana', reasons: ['tone'] })
    expect(await judges().calibrate(T, id)).toMatchObject({ confusion: { pass_pass: 1 }, details: { askWhy: 0 } })
    const other = await run('b reply')
    await review(p, other, { decision: 'approved', changes: { body: 'x' } }, { node: 'write' })
    script = () => ({ verdict: 'pass' })
    const plain = await judges().create(T, { workflow: 'reply', nodeId: 'write', name: 'plain', model: 'fake-judge', prompt: '{{output}}' })
    expect((await judges().calibrate(T, plain)).confusion).toMatchObject({ pass_pass: 1, fail_pass: 1 })
  })
})

describe('examples from marks', () => {
  it('shows a few balanced ones and never measures the version on them', async () => {
    await expect(checklist({ examples: 2 })).rejects.toThrow(/marks of both kinds/)
    const [good, bad, free] = [await run('a fine reply'), await run('no-polite rude reply'), await run('another reply')]
    await judges().setHumanLabel(T, good, 'pass', { by: 'ana' })
    await judges().setHumanLabel(T, bad, 'fail', { by: 'ana', note: 'this is rude' })
    const id = await checklist({ examples: 2 })
    await judges().setHumanLabel(T, free, 'pass', { by: 'ana' })
    expect((await judges().get(T, id)).versions[0]!.examples).toEqual([{ runId: good, label: 'pass', reason: null }, { runId: bad, label: 'fail', reason: 'this is rude' }])

    const c = await judges().calibrate(T, id)
    expect(c).toMatchObject({ samples: 1, details: { examplesLeftOut: 2 } })
    expect(asked).toHaveLength(1)
    expect(asked[0]!.prompt).toContain('Text: no-polite rude reply\nThe person said: bad, because: this is rude')
    expect(textOf(asked[0]!)).toBe('another reply')
    await expect(judges().grade(T, id, bad)).rejects.toThrow(/is an example of version 1/)

    // the same runs are left out for both versions, also for the one without examples
    await judges().addVersion(T, id, { checks: [ANSWERS, POLITE, SHORT], text: 'output.body', about: 'input.question' })
    expect(await judges().compareVersions(T, id)).toMatchObject({ runs: 1, examplesLeftOut: 2, a: { version: 1 }, b: { version: 2 } })
  })

  it('does not show a run that people are split on', async () => {
    const [good, bad] = [await run('a fine reply'), await run('no-polite')]
    await judges().setHumanLabel(T, good, 'pass', { by: 'ana' })
    await judges().setHumanLabel(T, bad, 'pass', { by: 'ana' })
    await judges().setHumanLabel(T, bad, 'fail', { by: 'ben' })
    await expect(checklist({ examples: 2 })).rejects.toThrow(/marks of both kinds/)
    await judges().setHumanLabel(T, bad, 'fail', { by: 'cem' })
    expect((await judges().get(T, await checklist({ examples: 2 }))).versions[0]!.examples.map((e) => e.runId)).toEqual([good, bad])
  })

  it('never shows a run whose data is gone, and does not go on without it', async () => {
    const [good, bad] = [await run('a fine reply'), await run('no-polite')]
    await judges().setHumanLabel(T, good, 'pass')
    await judges().setHumanLabel(T, bad, 'fail')
    const id = await checklist({ examples: 2 })
    const last = await run('another reply')
    expect((await judges().grade(T, id, last)).answers).not.toBeNull()
    await row(`update runs set finished_at = now() - interval '400 days'`)
    await p.services.retention.purge(T)
    const fresh = await run('a new reply')
    const calls = asked.length
    await expect(judges().grade(T, id, fresh)).rejects.toThrow(/its data is gone/)
    await expect(checklist({ examples: 2 })).rejects.toThrow(/marks of both kinds/)
    // the verdict stays, the words it quoted do not, and a run that is gone is not judged at all
    expect(await judges().grade(T, id, last)).toMatchObject({ verdict: 'pass', cached: true, answers: null })
    await expect(judges().grade(T, await checklist(), last)).rejects.toThrow(/removed by the retention policy/)
    expect(asked).toHaveLength(calls)
  })
})

describe('changing the questions of a judge', () => {
  const same = { text: 'output.body', about: 'input.question' }
  it('a new version is a draft until a person uses it', async () => {
    const id = await checklist()
    const r = await run('no-polite')
    expect(await judges().createVersion(T, id, { checks: [ANSWERS], ...same }, 'ana')).toEqual({ version: 2, draft: true })
    expect(await judges().grade(T, id, r)).toMatchObject({ verdict: 'fail', version: 1 })
    expect(await judges().grade(T, id, r, { version: 2 })).toMatchObject({ verdict: 'pass', version: 2, cached: false })
    // what a draft does says nothing about the judge in use
    await judges().setHumanLabel(T, r, 'pass')
    await judges().calibrate(T, id, { version: 2 })
    expect((await judges().get(T, id)).latest).toBeUndefined()
    expect(await judges().useVersion(T, id, 2, { by: 'ana' })).toEqual({ version: 2, previous: 1, warnings: [] })
    const j = await judges().get(T, id)
    expect(j).toMatchObject({ currentVersion: 2, latest: { version: 2, olderCriteria: false }, versions: [{ version: 2, draft: false, createdBy: 'ana', usedBy: 'ana' }, { version: 1 }] })
    expect((await judges().grade(T, id, r)).version).toBe(2)
    // after the next change, until that version is calibrated, the numbers are of an earlier one, and it is said
    await judges().addVersion(T, id, { checks: [POLITE], ...same })
    await judges().useVersion(T, id, 3)
    expect((await judges().get(T, id)).latest).toMatchObject({ version: 2, olderCriteria: true })
    expect((await row(`select actor, target, detail from audit_log where action = 'judge.version.used'`))[0]).toMatchObject({ actor: 'ana', target: id, detail: { version: 2, previous: 1 } })
  })

  it('a new prompt for a judge that is only a prompt is in use at once, as before, unless it asks to wait', async () => {
    const id = await judges().create(T, { workflow: 'reply', nodeId: 'write', name: 'plain', model: 'fake-judge', prompt: '{{output}}' })
    expect(await judges().createVersion(T, id, { prompt: 'Again {{output}}' })).toEqual({ version: 2, draft: false })
    expect(await judges().createVersion(T, id, { prompt: 'Later {{output}}', draft: true })).toEqual({ version: 3, draft: true })
    expect(await judges().createVersion(T, id, { prompt: 'Votes {{output}}', votes: 3 })).toEqual({ version: 4, draft: true })
    expect((await judges().get(T, id)).currentVersion).toBe(2)
    // another model is another version, and the one in use keeps its own
    await judges().createVersion(T, id, { prompt: '{{output}}', model: 'fake-other' })
    await judges().useVersion(T, id, 5)
    expect(await judges().get(T, id)).toMatchObject({ model: 'fake-other', versions: [{ version: 5, model: 'fake-other' }, {}, {}, { model: 'fake-judge' }, { model: 'fake-judge' }] })
  })

  it('compares two versions on the same marked runs, and asks for no verdict twice', async () => {
    const id = await checklist()
    const [fine, rude, off] = [await run('fine'), await run('no-polite'), await run('no-answers')]
    await judges().setHumanLabel(T, fine, 'pass')
    await judges().setHumanLabel(T, rude, 'pass')
    await judges().setHumanLabel(T, off, 'fail')
    await judges().addVersion(T, id, { checks: [ANSWERS, { ...POLITE, must: false }], ...same })
    const c = await judges().compareVersions(T, id)
    expect(c).toMatchObject({ runs: 3, a: { version: 1, decided: 3, unsure: 0 }, b: { version: 2, agreement: 1 }, flips: [{ runId: rude, human: 'pass', a: 'fail', b: 'pass', right: 'b' }], unreadRuns: [] })
    expect(c.a.agreement).toBeCloseTo(2 / 3)
    expect(c.a.questions.find((q) => q.id === 'polite')).toMatchObject({ noOnPassed: [rude], onlyCatch: [] })
    const calls = asked.length
    expect(await judges().compareVersions(T, id, { a: 1, b: 2 })).toEqual(c)
    expect(asked).toHaveLength(calls)
    await expect(judges().compareVersions(T, id, { a: 1, b: 1 })).rejects.toThrow(/no second version/)
  })

  it('does not drop a question in silence that alone caught a bad run', async () => {
    const id = await checklist()
    const rude = await run('no-polite')
    await judges().setHumanLabel(T, rude, 'fail')
    await judges().calibrate(T, id)
    await judges().addVersion(T, id, { checks: [ANSWERS, SHORT], ...same })
    await expect(judges().useVersion(T, id, 2)).rejects.toThrow(new RegExp(`question "polite", the only one that caught ${rude}`))
    expect((await judges().get(T, id)).currentVersion).toBe(1)
    // in other words, and shown to catch the same run
    await judges().addVersion(T, id, { checks: [ANSWERS, { ...POLITE, question: 'Is the tone friendly?' }], ...same })
    await expect(judges().useVersion(T, id, 3)).rejects.toThrow(/Compare the versions/)
    await judges().compareVersions(T, id, { b: 3 })
    expect((await judges().useVersion(T, id, 3)).version).toBe(3)
    // a person can overrule it, with a reason that is written down
    await judges().useVersion(T, id, 2, { reason: 'politeness is checked elsewhere' })
    expect((await row(`select detail from audit_log where action = 'judge.version.used' order by id desc limit 1`))[0]!.detail).toMatchObject({ reason: 'politeness is checked elsewhere', lost: [{ id: 'polite', runs: [rude] }] })
  })

  it('a question a model wrote is not protected, and test results made with the old version are named', async () => {
    const id = await checklist({ checks: [ANSWERS, { ...POLITE, origin: 'model' }] })
    await p.services.tests.setRules(T, 'reply', [{ path: 'nodes.write.body', type: 'judge', judgeId: id }])
    await judges().setHumanLabel(T, await run('no-polite'), 'fail')
    await judges().calibrate(T, id)
    await judges().addVersion(T, id, { checks: [ANSWERS], ...same })
    expect((await judges().useVersion(T, id, 2)).warnings).toEqual(['This version was not tried on any marked run yet.', expect.stringContaining('Score its deployments again')])
    await expect(judges().useVersion(T, id, 9)).rejects.toThrow(/no version 9/)
  })
})

describe('what was there before', () => {
  it('a judge, its verdict, its calibration and a label of an older version are read as they were', async () => {
    const r = await run('a reply')
    // the tables as they were before migration 4
    await p.root.exec(`
      drop table human_marks; drop table judge_comparisons; delete from quality_migrations where id = 4;
      alter table judge_versions drop column kind, drop column checks, drop column model, drop column asks, drop column settings, drop column examples, drop column draft, drop column used_by, drop column used_at;
      alter table judge_verdicts drop column confidence, drop column votes, drop column decided_by, drop column warnings, drop column answers;
      alter table judge_calibrations drop column unsure, drop column unread, drop column coverage, drop column details;
      alter table prompt_proposals drop column comparison;`)
    await p.root.query(`insert into judges (tenant_id, id, workflow, node_id, name, model) values ($1, 'j1', 'reply', 'write', 'old', 'fake-judge')`, [T])
    await p.root.query(`insert into judge_versions (tenant_id, judge_id, version, prompt) values ($1, 'j1', 1, 'Right? {{output}}')`, [T])
    await p.root.query(`insert into judge_verdicts (tenant_id, judge_id, version, run_id, verdict, reason) values ($1, 'j1', 1, $2, 'fail', 'old reason')`, [T, r])
    await p.root.query(`insert into judge_calibrations (tenant_id, id, judge_id, version, samples, agreement, confusion, warning, disagreements) values ($1, 'c1', 'j1', 1, 1, 1, '{"pass_pass":0,"pass_fail":0,"fail_pass":0,"fail_fail":1}', false, '[]')`, [T])
    await p.root.query(`insert into human_labels (tenant_id, run_id, label, note) values ($1, $2, 'fail', 'old note')`, [T, r])
    expect(await migrateQuality(p.root)).toEqual([4])

    expect(await judges().get(T, 'j1')).toMatchObject({ kind: 'plain', model: 'fake-judge', versions: [{ version: 1, draft: false, model: 'fake-judge', checks: [] }], latest: { id: 'c1', unsure: 0, coverage: null, details: null } })
    expect(await judges().grade(T, 'j1', r)).toMatchObject({ verdict: 'fail', reason: 'old reason', cached: true, votes: ['fail'], answers: null })
    expect(await judges().getHumanLabel(T, r)).toMatchObject({ label: 'fail', note: 'old note', people: 1 })
    script = () => ({ verdict: 'pass', reason: 'new reason' })
    expect(await judges().grade(T, 'j1', r, { force: true })).toMatchObject({ verdict: 'pass', reason: 'new reason' })
    expect(asked[0]).toMatchObject({ temperature: 0, model: 'fake-judge' })
    expect(asked[0]!.prompt).toMatch(/^Right\? \{/)
    expect(await judges().createVersion(T, 'j1', { prompt: 'Is it right? {{output}}' })).toEqual({ version: 2, draft: false })
  })

  it('marks and comparisons of one workspace are not seen from another', async () => {
    const id = await checklist()
    const [a, b] = [await run('the same'), await run('the same')]
    await judges().setHumanLabel(T, a, 'pass', { by: 'ana' })
    await judges().compare(T, id, a, b)
    for (const table of ['human_marks', 'judge_comparisons']) {
      expect(await row(`select 1 from ${table}`), table).toHaveLength(1)
      expect(await p.root.forTenant('other').query(`select 1 from ${table}`), table).toEqual([])
    }
    await expect(judges().getHumanLabel('other', a)).rejects.toThrow(/not found/)
  })
})
