import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { parseWorkflowYaml, type ComponentDef } from '@ap/core'
import { createRegistry, defineComponent } from '@ap/components'
import { createPlatform, type Platform } from '@ap/control-api'
import { analyzeWorkflow } from '@ap/runtime'
import type { ModelRequest } from '@ap/ports'
import { z } from 'zod'
import { deploy, runOnce, T } from './helpers.ts'

/**
 * The parts that are made for any trade: each runs in a real workflow. The model is scripted, so this shows what the
 * parts do with an answer, and nothing about how well a model reads or judges.
 */
const start = defineComponent({ kind: 'trigger', name: 'triggers/any', config: z.object({}), input: z.any(), output: z.any(), async run({ input }) { return input } })
const pass = defineComponent({ kind: 'code', name: 'code/end', config: z.object({}), input: z.object({}).catchall(z.any()), output: z.any(), async run({ input }) { return input } })
const parts: ComponentDef[] = [start, pass]
const registry = createRegistry(parts)
const problems = (yaml: string) => analyzeWorkflow(parseWorkflowYaml(yaml), registry).errors

let p: Platform
let asked: ModelRequest[] = []
let script: unknown[] = []
const answer = (...a: unknown[]) => { asked = []; script = a }
beforeAll(async () => {
  p = await createPlatform({ components: parts, worker: { retryInMs: 0 }, fakeModel: (req) => { asked.push(req); return script[Math.min(asked.length, script.length) - 1] } })
  await p.services.admin.ensureTenant(T)
  await p.services.prompts.addVersion(T, 'extract-fields.main', 'Fields:\n{{fields}}\n\n{{text}}', { label: 'live' })
}, 60_000)
afterAll(() => p.close())

const yamlOf = (name: string, box: string, more = '') => `
workflow: ${name}
nodes:
  start: { use: triggers/any }
  box: ${box}
${more || 'edges:\n  - start -> box\n'}`
async function one(name: string, box: string, input: unknown) {
  await deploy(p, yamlOf(name, box))
  const v = await runOnce(p, name, input)
  const n = [...v.nodes].reverse().find((x) => x.nodeId === 'box')!
  return { status: v.run.status, port: n.port, output: n.output as any, error: n.error }
}

describe('agents/extract-fields', () => {
  const fields = '[{ name: company }, { name: owners, list: true }, { name: founded, type: date, required: false }]'
  const box = (more = '') => `{ use: agents/extract-fields, config: { model: fake-reader, docType: letter, fields: ${fields}${more} }, in: { text: $.trigger.text } }`
  const text = 'Brightwave Studio Ltd\nOwners: Mara Venn and\nTomas Hale.\nFounded on 3 May 2019.'
  const good = { fields: { company: 'Brightwave Studio Ltd', owners: ['Mara Venn', 'Tomas Hale'], founded: '2019-05-03' }, quotes: { company: 'Brightwave Studio Ltd', owners: ['Mara Venn', 'Tomas Hale'], founded: 'Founded on 3 May 2019' }, confidence: 0.9 }

  it('gives each value with the words it came from, a list too', async () => {
    answer(good)
    const r = await one('quotes', box(', quotes: true'), { text })
    expect(r.output).toEqual({ docType: 'letter', ...good, missing: [], missingCount: 0, doubts: [], doubtCount: 0 })
    expect(asked[0].system).toContain('copied exactly')
    expect(asked[0].prompt).toContain('"list": true')
  })

  it('asks again when the words are not in the text, and leaves the value out when they never are', async () => {
    const made = { ...good, fields: { ...good.fields, company: 'Brightwave Holding', owners: ['Mara Venn', 'Ida Roth'] }, quotes: { ...good.quotes, company: 'Brightwave Holding', owners: ['Mara Venn', 'Ida Roth'] } }
    answer(made, good)
    expect((await one('quotes', box(', quotes: true'), { text })).output.missingCount).toBe(0)
    expect(asked[1].prompt).toContain('"Brightwave Holding" was not taken, the words it was read from are not in the text')
    answer(made)
    const r = await one('quotes', box(', quotes: true'), { text })
    expect(r.output.fields).toEqual({ company: null, owners: ['Mara Venn'], founded: '2019-05-03' })
    // a required list that lost an entry is not complete
    expect(r.output).toMatchObject({ missing: ['company', 'owners'], missingCount: 2, doubtCount: 2, quotes: { company: null, owners: ['Mara Venn'] } })
    expect(r.output.doubts[1]).toEqual({ field: 'owners', value: 'Ida Roth', quote: 'Ida Roth', why: 'the words it was read from are not in the text' })
  })

  it('does not take a value that came without words, or one of another type', async () => {
    answer({ fields: { ...good.fields, founded: 'May 2019' }, quotes: { ...good.quotes, company: '' } })
    const r = await one('quotes', box(', quotes: true'), { text })
    expect(r.output.doubts.map((d: any) => [d.field, d.why])).toEqual([['company', 'it came without the words it was read from'], ['founded', 'this is not a date']])
    // not required, so nothing is missing, but the doubt is there
    expect(r.output.missing).toEqual(['company'])
  })

  it('with quotes, does not take a date that is another day than the words it was read from', async () => {
    const founded = async (value: string, quote: string, more = ', quotes: true') => {
      answer({ ...good, fields: { ...good.fields, founded: value }, quotes: { ...good.quotes, founded: quote } })
      return (await one('quotes', box(more), { text: `${text}\nEntered 03/05/2019, 13.05.2019 and May 3rd, 2019. In the spring of 2019.` })).output
    }
    // the model turned the day round or mistyped it, with the right words behind it
    const wrong = await founded('2019-05-13', 'Founded on 3 May 2019')
    expect(wrong.fields.founded).toBeNull()
    expect(wrong.doubts).toEqual([{ field: 'founded', value: '2019-05-13', quote: 'Founded on 3 May 2019', why: 'the words it was read from give another day: 2019-05-03' }])
    expect(asked[1].prompt).toContain('founded: "2019-05-13" was not taken, the words it was read from give another day: 2019-05-03')
    expect((await founded('2019-03-05', '13.05.2019')).doubts.map((d: any) => d.why)).toEqual(['the words it was read from give another day: 2019-05-13'])
    // every way the words can be read counts, and words that code cannot work out are not judged
    for (const [value, quote] of [['2019-05-03', 'Founded on 3 May 2019'], ['2019-05-03', '03/05/2019'], ['2019-03-05', '03/05/2019'], ['2019-05-13', '13.05.2019'], ['2019-05-03', 'May 3rd, 2019'], ['2019-04-01', 'In the spring of 2019']] as const) {
      expect((await founded(value, quote)).fields.founded, `${value} from ${quote}`).toBe(value)
    }
    expect((await founded('2019-07-04', '03/05/2019')).doubts.map((d: any) => d.why)).toEqual(['the words it was read from give another day: 2019-05-03 or 2019-03-05'])
  })

  it('takes one value or none for a list, without quotes too', async () => {
    answer({ fields: { company: 'X', owners: 'Mara Venn' } })
    expect((await one('lists', box(), { text })).output).toMatchObject({ fields: { owners: ['Mara Venn'] }, missing: [], doubts: [] })
    answer({ fields: { company: 'X', owners: [] } })
    expect((await one('lists', box(), { text })).output).toMatchObject({ fields: { owners: [] }, missing: ['owners'] })
  })

  it('asks and answers as before when neither is used', async () => {
    answer({ fields: { total: '12' }, confidence: 2 })
    const r = await one('plain', '{ use: agents/extract-fields, config: { model: fake-reader, docType: bill, fields: [{ name: total, type: number }] }, in: { text: $.trigger.text } }', { text })
    expect(r.output).toEqual({ docType: 'bill', fields: { total: 12 }, missing: [], missingCount: 0, confidence: 1 })
    expect(asked[0].system).toBeUndefined()
    expect(asked[0].schema).toEqual({ type: 'object', properties: { fields: { type: 'object' }, confidence: { type: 'number' } }, required: ['fields'] })
    expect(asked[0].prompt).not.toContain('"list"')
  })

  it('with quotes, reads a number that was written with its currency, and does not guess at 12,50 or n/a', async () => {
    const bill = (v: unknown, more = '') => { answer({ fields: { total: v }, quotes: { total: 'Owners' } }); return one('plain', '{ use: agents/extract-fields, config: { model: fake-reader, docType: bill, fields: [{ name: total, type: number }]' + more + ' }, in: { text: $.trigger.text } }', { text }).then((r) => r.output.fields.total) }
    for (const [given, want] of [['EUR 24,000.50', 24000.5], ['-3', -3], ['12,50', null], ['n/a', null]] as const) expect(await bill(given, ', quotes: true'), given).toBe(want)
    // as it always was for a workflow that asks for neither quotes nor lists
    expect(await bill('12,50')).toBe(1250)
  })

  it('lets a later step count on `doubtCount` only where it is always given', () => {
    const flow = (more: string) => yamlOf('later', box(more), '  ok: { use: decisions/rules, config: { rules: [data == 0] }, in: { data: $.nodes.box.doubtCount } }\n  say: { use: code/fill-letter, config: { text: hi }, in: { re: x, data: $.nodes.box.quotes } }\nedges:\n  - start -> box\n  - box -> ok\n  - ok.yes -> say\n')
    expect(problems(flow(', quotes: true'))).toEqual([])
    expect(problems(flow('').replace(', list: true', ''))[0]).toContain('may be missing')
  })
})

describe('code/fill-letter', () => {
  const box = (config: string, re = ', re: $.trigger.re') => `{ use: code/fill-letter, config: { ${config} }, in: { data: $.trigger.data${re} } }`
  it('writes money, numbers and lists, and answers under the same subject', async () => {
    const r = await one('letter', box('text: "{{amount}} for {{ count }}:\\n{{items}}"'), { re: 'RE: re: Broken', data: { amount: 1250, count: 1200, items: ['a', 'b'] } })
    expect(r.output).toEqual({ subject: 'Re: Broken', text: '1,250.00 for 1,200:\n- a\n- b' })
  })
  it('can name other money and have a subject of its own', async () => {
    const r = await one('letter', box('text: "{{fee}}", subject: "Your file {{ref}}", money: [fee]', ''), { data: { fee: 5, ref: 'A-1\nBcc: x' } })
    expect(r.output).toEqual({ subject: 'Your file A-1 Bcc: x', text: '5.00' })
  })
  it('stops at a gap or at a value a letter cannot show', async () => {
    expect((await one('letter', box('text: "{{name}}"'), { re: 'x', data: {} })).error).toContain('asks for "name"')
    expect((await one('letter', box('text: "{{name}}"'), { re: 'x', data: { name: { a: 1 } } })).error).toContain('holds several fields')
  })
  it('is refused without any subject', () => expect(problems(yamlOf('letter', box('text: hi', '')))[0]).toContain('needs a subject'))
})

describe('code/gather', () => {
  const loop = (config: string, inputs = '', check = '') => `
workflow: loop
nodes:
  start: { use: triggers/any }
  turns: { use: flow/for-each, over: $.trigger.items${check} }
  check: { use: decisions/rules, config: { rules: [data.ok == true] }, in: { data: $.item } }
  find: { use: code/end, in: { findings: $.item.findings, number: $.index } }
  box: { use: code/gather, config: { ${config} }, in: { results: $.nodes.turns.items${inputs} } }
edges:
  - start -> turns
  - turns -> check
  - check.yes -> find
  - turns.done -> box
`
  const items = [
    { ok: true, findings: [{ topic: 'Term', rating: 'fine' }, { topic: 'Fee', rating: 'bad' }] },
    { ok: false }, { ok: true }, { ok: true, findings: { topic: 'Law', rating: 'open' } },
  ]
  const run = async (yaml: string, input: unknown) => { await deploy(p, yaml); const v = await runOnce(p, 'loop', input); const n = v.nodes.find((x) => x.nodeId === 'box')!; return { output: n.output as any, error: n.error } }

  it.each([['one after another', ''], ['four at once', ', config: { parallel: 4 }']])('makes one list, in order, and names what is not in it (%s)', async (_n, parallel) => {
    const { output } = await run(loop('from: [find], path: findings, apart: [check.no], name: topic, expected: [fee, Liability], sort: rating, order: [bad, open]', ', more: $.trigger.more, expected: $.trigger.expected', parallel), { items, more: [{ topic: 'Audit', rating: 'bad' }], expected: ['Annex', 'law'] })
    expect(output.list.map((x: any) => x.topic)).toEqual(['Fee', 'Audit', 'Law', 'Term'])
    expect(output).toMatchObject({ count: 4, apartCount: 1, apart: [{ number: 2, step: 'check', exit: 'no', value: { passed: false } }], empty: [3], emptyCount: 1, missing: ['Liability', 'Annex'], missingCount: 2 })
  })

  it('takes the first step that gave something, and a plain list', async () => {
    expect((await run(loop('from: [find, check]'), { items })).output).toMatchObject({ count: 4, empty: [] })
    const r = await one('list', '{ use: code/gather, config: { path: a, name: a, expected: [x, y] }, in: { results: $.trigger.rows } }', { rows: [{ a: { a: 'X' } }, { b: 1 }] })
    expect(r.output).toMatchObject({ list: [{ a: 'X' }], empty: [2], missing: ['y'] })
  })

  it('refuses a step that is not there, and says when `from` is needed', async () => {
    expect(problems(loop('from: [findd], apart: [chek.no]'))).toEqual(['box "box": there is no step "findd"', 'box "box": there is no step "chek"'])
    expect((await run(loop(''), { items })).error).toContain('`from` has to name the step')
  })
})

describe('code/compare-answers', () => {
  const box = (config: string, given: string) => `{ use: code/compare-answers, config: { ${config} }, in: { ${given} } }`
  it('shows where sources agree, differ, stand alone or say nothing', async () => {
    const input = { form: { name: 'Halden  Trading', shares: 30, seat: 'Oslo', note: null }, register: { name: 'halden trading', shares: 25, seat: '' } }
    const { output } = await one('cmp', box('questions: [name, shares, seat, note]', 'form: $.trigger.form, register: $.trigger.register'), input)
    expect(output.rows.map((r: any) => [r.question, r.status, r.silent])).toEqual([['name', 'agree', []], ['shares', 'differ', []], ['seat', 'alone', ['register']], ['note', 'silent', ['form', 'register']]])
    expect(output).toMatchObject({ agreeCount: 1, differCount: 1, aloneCount: 1, silentCount: 1, why: ['shares: form says 30, register says 25'] })
    expect((await one('cmp', box('within: 5', 'form: $.trigger.form, register: $.trigger.register'), input)).output.differCount).toBe(0)
  })
  it('counts a source that gave nothing at all as silent, not as gone', async () => {
    const { output } = await one('cmp', box('', 'form: $.trigger.form, register: $.trigger.register'), { form: { name: 'A' } })
    expect(output).toMatchObject({ sources: ['form', 'register'], aloneCount: 1, agreeCount: 0 })
  })
  it('takes the sources as a list, and keeps two of the same name apart', async () => {
    const sources = [{ file: 'a.pdf', fields: { owners: ['Mara', 'Tom'] } }, { file: 'a.pdf', fields: { owners: ['tom', 'Mara'] } }, { file: 'b.pdf', fields: { owners: ['Mara'] } }]
    const { output } = await one('cmp', box('path: fields, name: file', 'sources: $.trigger.sources'), { sources })
    expect(output.why).toEqual(['owners: a.pdf says Mara, Tom, a.pdf (2) says tom, Mara, b.pdf says Mara'])
  })
  it('reads the answers of judges, where "cannot tell" is no answer', async () => {
    const say = (answer: string) => [{ id: 'q1', question: 'Is it clear?', answer }]
    const { output } = await one('cmp', box('', 'teacher: $.trigger.a, learner: $.trigger.b, expert: $.trigger.c'), { a: say('yes'), b: say('no'), c: say('cannot tell') })
    expect(output).toMatchObject({ why: ['Is it clear?: learner says no, teacher says yes'], rows: [{ silent: ['expert'] }] })
  })
  it('is refused without a source, and stops at what is no set of answers', async () => {
    expect(problems(yamlOf('cmp', '{ use: code/compare-answers }'))[0]).toContain('no source')
    expect((await one('cmp', box('', 'a: $.trigger.a'), { a: 'hello' })).error).toContain('not a set of answers')
  })
})

describe('code/reconcile', () => {
  const box = (config = 'key: [number], totals: [amount]') => `{ use: code/reconcile, config: { ${config} }, in: { expected: $.trigger.old, actual: $.trigger.new, left_out: $.trigger.out } }`
  const row = (number: string | number | null, amount: unknown, name = 'x') => ({ number, amount, name })
  const go = (old: unknown[], now: unknown[], out?: unknown[], config?: string) => one('rec', box(config), { old, new: now, out })

  it('is balanced when all is there once and adds up, with what was left out on purpose', async () => {
    const r = await go([row(1, 0.1), row('2', 0.2), row(3, '5.50')], [row(2, 0.2), row('1', '0.10')], [row(3, 5.5)])
    expect(r).toMatchObject({ port: 'balanced', output: { balanced: true, why: [], counts: { expected: 3, actual: 2, leftOut: 1, matched: 2 } } })
    expect(r.output.totals).toEqual([{ field: 'amount', expected: 5.8, leftOut: 5.5, actual: 0.3, difference: 0 }])
  })
  it('is off when one is there twice and another is missing, though counts and totals match', async () => {
    const r = await go([row(1, 5), row(2, 5)], [row(1, 5), row(1, 5)])
    expect(r).toMatchObject({ port: 'off', output: { missing: ['2'], repeated: [{ key: '1', list: 'actual', times: 2 }], totals: [{ difference: 0 }] } })
    expect(r.output.why).toEqual(['2 is missing', '1 is 2 times in the actual ones'])
  })
  it('names each field that differs, a cut name and a total that is a cent off', async () => {
    const r = await go([row(1, 10, 'Brightwave Studio')], [row(1, 10.01, 'Brightwave St')])
    expect(r.output.why).toEqual(['1: name should be "Brightwave Studio" and is "Brightwave St"', '1: amount should be 10 and is 10.01', 'The total of amount is off by 0.01: 10 expected, 10.01 there'])
    expect((await go([row(1, 10)], [row(1, 10.01)], undefined, 'key: [number], within: 0.01')).port).toBe('balanced')
    expect((await go([row(1, 10)], [row(1, 10.01)], undefined, 'key: [number], totals: [amount], within: 0.01')).port).toBe('off')
  })
  it('is off for an extra record, one without a key, an amount that is no number and one left out that is there', async () => {
    const r = await go([row(1, 1), row(null, 1), row(3, 1)], [row(1, 1), row(3, '1,00'), row(9, 1)], [row(1, 1), row(7, 0)])
    expect(r.port).toBe('off')
    for (const s of ['Record 2 of the expected ones has no number', '9 was not expected', '1 was left out, and it is there', '7 was left out, and nobody expected it']) expect(r.output.why).toContain(s)
    expect(r.output.why.join()).toContain('"1,00", which is not a plain number')
  })
  it('does not call two empty lists balanced', async () => expect(await go([], [])).toMatchObject({ port: 'off', output: { why: ['Both lists are empty, so there is nothing to compare'] } }))
})

describe('agents/judge', () => {
  const checks = '[{ id: q1, question: "Does it answer the question?" }, { id: q2, question: "Does it say what comes next?" }, { id: q3, question: "Is it short?", must: false }]'
  const flow = (more = '') => `
workflow: judged
nodes:
  start: { use: triggers/any }
  box: { use: agents/judge, config: { model: fake-judge, checks: ${checks}${more} }, in: { text: $.trigger.text, about: $.trigger.about } }
  good: { use: code/end, in: { way: good } }
  bad: { use: code/end, in: { way: $.nodes.box.why } }
  desk: { use: reviews/person, in: { data: $.trigger, why: $.nodes.box.why } }
edges:
  - start -> box
  - box.pass -> good
  - box.fail -> bad
  - box.unsure -> desk
`
  const text = 'Your parcel left on Monday. You will get a mail when it is there.'
  const says = (a: string, b: string, c = 'yes', quote = 'left on Monday') => ({ answers: [{ id: 'q1', answer: a, quote, reason: 'It names the day.' }, { id: 'q2', answer: b, quote: '', reason: 'r2' }, { id: 'q3', answer: c, quote: '', reason: 'It goes on and on.' }] })
  const run = async (more: string, input: object = { text, about: { subject: 'Where is it?' } }) => {
    await deploy(p, flow(more))
    const v = await runOnce(p, 'judged', input)
    return { status: v.run.status, ran: v.nodes.map((n) => n.nodeId), output: [...v.nodes].reverse().find((n) => n.nodeId === 'box')!.output as any, error: v.nodes.find((n) => n.nodeId === 'box')!.error }
  }

  it('leaves through pass, fail and unsure, and unsure waits for a person', async () => {
    answer(says('yes', 'yes', 'no'))
    // q2 said yes and quoted nothing: it counts, and a person is told that nothing shows it
    expect(await run('')).toMatchObject({ status: 'finished', ran: ['start', 'box', 'good'], output: { result: 'pass', why: [], warnings: ['Is it short? No. It goes on and on.', 'Does it say what comes next? Yes, but it quoted no words of the text that show it.'] } })
    expect(asked[0].prompt).toContain('"subject": "Where is it?"')
    answer(says('no', 'yes'))
    expect(await run('')).toMatchObject({ status: 'finished', ran: ['start', 'box', 'bad'], output: { result: 'fail', why: ['Does it answer the question? No. It names the day.'] } })
    answer(says('yes', 'cannot tell'))
    expect(await run('')).toMatchObject({ status: 'waiting', ran: ['start', 'box', 'desk'], output: { result: 'unsure', why: ['Does it say what comes next? Cannot tell. r2'] } })
  })

  it('asks again for a quote that is not in the text, and is unsure when it never is', async () => {
    answer(says('yes', 'yes', 'yes', 'left on Friday'), says('yes', 'yes'))
    expect((await run('')).output.result).toBe('pass')
    expect(asked[1].prompt).toContain('the quote for "q1" is not in the text')
    answer(says('yes', 'yes', 'yes', 'left on Friday'))
    const r = await run('')
    expect(r).toMatchObject({ status: 'waiting', output: { result: 'unsure', answers: [{ id: 'q1', question: 'Does it answer the question?', must: true, answer: 'cannot tell', proof: 'not in the text' }, {}, {}] } })
    expect(r.output.why[0]).toContain('words that are not in the text: "left on Friday"')
    // what the text is about is no proof
    answer(says('yes', 'yes', 'yes', 'Where is it?'))
    expect((await run('')).output.result).toBe('unsure')
  })

  it('does not let a judge that made up a quote pass on the next try by quoting nothing', async () => {
    const fee = (quote: string) => ({ answers: [{ id: 'q1', answer: 'yes', quote, reason: 'It names it.' }, { id: 'q2', answer: 'yes', quote: 'Hello', reason: '' }, { id: 'q3', answer: 'yes', quote: 'Hello', reason: '' }] })
    answer(fee('The fee is 5'), fee(''))
    const r = await run('', { text: 'Hello there.' })
    expect(asked).toHaveLength(2)
    expect(asked[1].prompt).toContain('- q1: Does it answer the question? (a yes needs words of the text in "quote")')
    expect(r).toMatchObject({ status: 'waiting', output: { result: 'unsure', answers: [{ id: 'q1', answer: 'cannot tell', proof: 'not shown' }, { answer: 'yes' }, { answer: 'yes' }], why: ['Does it answer the question? Cannot tell. It said yes without words of the text that show it.'], warnings: [] } })
    // the same try with words that are in the text is a yes
    answer(fee('The fee is 5'), fee('Hello there'))
    expect((await run('', { text: 'Hello there.' })).output).toMatchObject({ result: 'pass', warnings: [] })
  })

  it('a question can ask for words of the text: a yes without them is asked for again, and then counts as cannot tell', async () => {
    const strict = flow().replace('{ id: q2, question: "Does it say what comes next?" }', '{ id: q2, question: "Does it say what comes next?", needsQuote: true }')
    const go = async () => { await deploy(p, strict); const v = await runOnce(p, 'judged', { text }); return { status: v.run.status, output: [...v.nodes].reverse().find((n) => n.nodeId === 'box')!.output as any } }
    answer(says('yes', 'yes'))
    const r = await go()
    expect(asked).toHaveLength(2)
    expect(asked[0].prompt).toContain('- q2: Does it say what comes next? (a yes needs words of the text in "quote")')
    expect(asked[1].prompt).toContain('the yes to "q2" needs words of the text')
    expect(r).toMatchObject({ status: 'waiting', output: { result: 'unsure', answers: [{}, { id: 'q2', answer: 'cannot tell', proof: 'not shown' }, {}], why: ['Does it say what comes next? Cannot tell. It said yes without words of the text that show it.'] } })
    // with the words it is a yes, and a no needs none
    answer({ answers: [says('yes', 'yes').answers[0], { id: 'q2', answer: 'yes', quote: 'You will get a mail', reason: '' }, says('yes', 'yes').answers[2]] })
    expect((await go()).output.result).toBe('pass')
    answer(says('yes', 'no'))
    expect((await go()).output).toMatchObject({ result: 'fail', why: ['Does it say what comes next? No. r2'] })
    expect(asked).toHaveLength(1)
  })

  it('does not take an answer that leaves a question out', async () => {
    answer({ answers: says('yes', 'yes').answers.slice(1) })
    expect(await run('')).toMatchObject({ status: 'failed', error: expect.stringContaining('question "q1" was not answered') })
  })

  it('asks as often as it is told, each time in another order, and joins the votes', async () => {
    answer(says('yes', 'yes'), says('yes', 'no'), says('yes', 'yes'))
    const r = await run(', votes: 3, as: a new customer')
    expect(r.output).toMatchObject({ result: 'pass', votes: ['pass', 'fail', 'pass'] })
    expect(r.output.agree).toBeCloseTo(2 / 3)
    expect(asked.map((a) => /- (q\d):/.exec(a.prompt)![1])).toEqual(['q1', 'q2', 'q3'])
    expect(asked[0].system).toContain('as a new customer would')
    answer(says('yes', 'yes'), says('no', 'yes'))
    expect(await run(', votes: 2')).toMatchObject({ status: 'waiting', output: { result: 'unsure', why: ['Does it answer the question? Cannot tell. The votes differ: 1 yes, 1 no.'] } })
  })

  it('asks no model about an empty text', async () => {
    answer(says('yes', 'yes'))
    expect(await run('', { text: ' \n' })).toMatchObject({ status: 'waiting', output: { result: 'unsure', why: ['There is no text to read.'] } })
    expect(asked).toEqual([])
  })

  it('refuses a list where nothing can fail, and a vote between models', () => {
    expect(problems(flow().replace(checks, '[{ id: q1, question: "Is it short?", must: false }]'))[0]).toContain('nothing could ever fail')
    expect(problems(flow().replace('fake-judge', '{ strategy: consensus, models: [a, b] }'))[0]).toContain('set `votes`')
  })
})
