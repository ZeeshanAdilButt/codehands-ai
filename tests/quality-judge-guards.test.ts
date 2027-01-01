import { describe, it, expect, beforeAll, beforeEach, afterAll } from 'vitest'
import { z } from 'zod'
import type { ModelRequest } from '@ap/ports'
import { defineComponent } from '@ap/components'
import { CLAIMS_SYSTEM } from '@ap/quality'
import type { Platform } from '@ap/control-api'
import { deploy, miniPlatform, T } from './helpers.ts'

/**
 * The places where a judge could say more than it knows: a number nobody held against the sources, a question of a person
 * that goes away, and an example that comes back as the text to judge. The model is scripted, so these tests show what the
 * service does with an answer, and nothing about how well a real model judges.
 */

const Article = z.object({ id: z.string(), text: z.string() })
const Mail = z.object({ question: z.string(), body: z.string(), articles: z.array(Article).default([]) })
const mail = defineComponent({ kind: 'trigger', name: 'triggers/mail', config: z.object({}), input: Mail, output: Mail, async run({ input }) { return input } })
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
  p = await miniPlatform([mail, write], { fakeModel: (req) => { asked.push(req); return script(req, asked.length) } })
  await deploy(p, YAML)
}, 60_000)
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

const textOf = (req: ModelRequest) => /<text>\n([\s\S]*)\n<\/text>/.exec(req.prompt)?.[1] ?? ''
const idsOf = (req: ModelRequest) => [...req.prompt.matchAll(/^- (\w+): /gm)].map((m) => m[1]!)
/** Says no to a question when the text holds `no-<id>`, and yes otherwise. */
function byWords(req: ModelRequest): unknown {
  const text = textOf(req)
  return { answers: idsOf(req).map((id) => ({ id, answer: text.includes(`no-${id}`) ? 'no' : 'yes', quote: '', reason: `looked at ${id}` })) }
}
const AA = { id: 'aa', question: 'Does it answer the question?' }
const BB = { id: 'bb', question: 'Is it polite?' }
const CC = { id: 'cc', question: 'Is it short?' }
const same = { text: 'output.body', about: 'input.question' }
const checklist = (o: object = {}) => judges().create(T, { workflow: 'reply', nodeId: 'write', name: 'good reply', model: 'fake-judge', checks: [AA, BB], ...same, ...o })

describe('a number that the sources do not have', () => {
  const articles = [{ id: 'KB-1', text: 'Refunds are possible within 14 days.' }]
  const sources = () => judges().create(T, { workflow: 'reply', nodeId: 'write', name: 'from our articles', model: 'fake-judge', passages: 'input.articles', text: 'output.body' })

  it('is not passed because the claim was worded without it', async () => {
    const id = await sources()
    const r = await run('We refund you within 90 days.', { articles })
    script = (req) => (req.system === CLAIMS_SYSTEM
      ? { claims: [{ from: 'We refund you within 90 days.', claim: 'The company gives refunds.' }] }
      : { answers: [{ id: 'c1', answer: 'supported', passage: 'KB-1', quote: 'Refunds are possible within 14 days', reason: '' }] })
    const g = await judges().grade(T, id, r)
    // the second call reads the claim only, so the 90 was never held against a passage
    expect(asked[1]!.prompt).toContain('- c1: The company gives refunds.')
    expect(asked[1]!.prompt).not.toContain('90')
    expect(g).toMatchObject({ verdict: 'unsure', reason: '1 sentence with a number was not checked.' })
    expect(g.warnings).toEqual(['1 of its sentences holds a number that no claim repeats, so nobody held it against the passages'])
  })

  it('passes when the claim says the number and a passage has it', async () => {
    const id = await sources()
    const r = await run('We refund you within 14 days.', { articles })
    script = (req) => (req.system === CLAIMS_SYSTEM
      ? { claims: [{ from: 'We refund you within 14 days.', claim: 'Refunds are given within 14 days.' }] }
      : { answers: [{ id: 'c1', answer: 'supported', passage: 'KB-1', quote: 'within 14 days', reason: '' }] })
    expect(await judges().grade(T, id, r)).toMatchObject({ verdict: 'pass', warnings: [] })
  })
})

describe('a question of a person that caught a bad run', () => {
  it('cannot go together with the other question that caught the same run', async () => {
    const id = await checklist({ checks: [AA, BB, CC] })
    const bad = await run('no-aa no-bb')
    await judges().setHumanLabel(T, bad, 'fail')
    await judges().calibrate(T, id)
    await judges().addVersion(T, id, { checks: [CC], ...same })
    await expect(judges().useVersion(T, id, 2)).rejects.toThrow(new RegExp(`questions "aa" and "bb", the only ones that caught ${bad}`))
    expect((await judges().get(T, id)).currentVersion).toBe(1)
    // one of the two is enough to keep the run caught
    await judges().addVersion(T, id, { checks: [BB, CC], ...same })
    expect((await judges().useVersion(T, id, 3)).version).toBe(3)
  })

  it('stays protected after a change to a version that was not tried', async () => {
    const id = await checklist()
    const bad = await run('no-bb')
    await judges().setHumanLabel(T, bad, 'fail')
    await judges().calibrate(T, id)
    // the same questions with another model: nothing is lost, and nothing was tried
    await judges().addVersion(T, id, { checks: [AA, BB], ...same, model: 'fake-other' })
    expect(await judges().useVersion(T, id, 2)).toMatchObject({ version: 2, previous: 1, warnings: ['This version was not tried on any marked run yet.'] })
    await judges().addVersion(T, id, { checks: [AA], ...same })
    await expect(judges().useVersion(T, id, 3)).rejects.toThrow(new RegExp(`question "bb", the only one that caught ${bad}`))
    expect((await judges().get(T, id)).currentVersion).toBe(2)
    await judges().useVersion(T, id, 3, { reason: 'tone is checked by a person' })
    expect((await row(`select detail from audit_log where action = 'judge.version.used' order by id desc limit 1`))[0]!.detail).toMatchObject({ reason: 'tone is checked by a person', lost: [{ id: 'bb', runs: [bad] }] })
  })

  it('needs a reason when no version with it has read a marked bad run', async () => {
    const id = await checklist()
    const bad = await run('no-bb')
    await judges().setHumanLabel(T, bad, 'fail')
    await judges().addVersion(T, id, { checks: [AA], ...same })
    await expect(judges().useVersion(T, id, 2)).rejects.toThrow(/question "bb", which no version was tried with on the one marked bad run.*Check the judge against the marks/)
    // a version that was seen to fail the run loses nothing
    await judges().addVersion(T, id, { checks: [AA, { id: 'tone', question: 'Is the tone friendly?' }], ...same })
    script = (req) => ({ answers: idsOf(req).map((q) => ({ id: q, answer: q === 'tone' ? 'no' : 'yes', quote: '', reason: '' })) })
    await judges().grade(T, id, bad, { version: 3 })
    expect((await judges().useVersion(T, id, 3)).version).toBe(3)
  })

  it('without a marked bad run there is nothing to lose', async () => {
    const id = await checklist()
    await judges().setHumanLabel(T, await run('fine'), 'pass')
    await judges().addVersion(T, id, { checks: [AA], ...same })
    expect((await judges().useVersion(T, id, 2)).version).toBe(2)
  })
})
