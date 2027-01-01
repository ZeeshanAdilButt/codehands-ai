/**
 * Judges for looking at the judge screens: replies of a made up bike shop and lessons of a made up course, each run through the
 * real engine, marked by made up people and read by judges. What the judges answer is written down here, so the numbers on the
 * screens show what the screens do, not how good a judge is. Used by tools/walk-server.ts.
 */
import { CHECKLIST_SYSTEM, parseWorkflowYaml } from '@ap/core'
import { defineComponent } from '@ap/components'
import { z } from 'zod'
import type { ConsoleContext } from '../apps/console/src/index.ts'
import { READY_LISTS, emptyForm, versionBody } from '../apps/console/web/src/judge-lists.ts'

const Letter = z.object({ from: z.string(), subject: z.string(), body: z.string() })
const boxes = [
  defineComponent({ kind: 'trigger', name: 'triggers/walk-letter', config: z.object({}), input: Letter, output: Letter, async run({ input }) { return input } }),
  defineComponent({
    kind: 'agent', name: 'agents/walk-writer', config: z.object({ model: z.string().default('fake-reader'), prompt: z.string() }), input: Letter, output: z.object({ subject: z.string(), reply: z.string() }),
    async run({ input, config, ctx }) {
      const p = await ctx.prompt(config.prompt, { from: input.from, subject: input.subject, body: input.body })
      const r = await ctx.model.generate({ model: config.model, system: 'You write for the walk desk.', prompt: p.text, schema: z.object({ reply: z.string() }) })
      return { subject: `Re: ${input.subject}`, reply: (r.json as { reply: string }).reply }
    },
  }),
]
const flow = (name: string, arrives: string, write: string) => `workflow: ${name}
version: 1
nodes:
  received: { label: ${arrives}, use: triggers/walk-letter }
  write: { label: ${write}, use: agents/walk-writer, in: { from: $.trigger.from, subject: $.trigger.subject, body: $.trigger.body }, config: { prompt: ${name}.main } }
edges:
  - received -> write
`

/** `no`: what a question that contains this word is answered, and why. `people`: what each of them says. */
interface Item { subject: string; body: string; text: string; no?: { about: string; answer?: string; quote: string; reason: string }[]; people: ('pass' | 'fail' | 'cannot tell')[]; reasons?: string[] }

const REPLIES: Item[] = [
  { subject: 'Is my blue bike ready?', body: 'You have my blue bike since Monday. Is it ready? And do you open on Saturday?', text: 'Your blue bike is ready.\n\nYou can pick it up today until six. We are open on Saturday from nine to one.\n\nBring the ticket you got on Monday, then it goes faster.', people: ['pass', 'pass'] },
  { subject: 'Price of a new chain', body: 'What does a new chain cost, and how long does it take?', text: 'A new chain is 35 euros with the work.\n\nIt takes about half an hour, so you can wait for it. Come by on any weekday before four.', people: ['pass', 'pass'] },
  { subject: 'Brake makes a noise', body: 'The brake squeaks since you changed it. Do I have to pay again? I need the bike on Friday.', text: 'Sorry about the noise.\n\nPlease bring the bike in, and we look at the brake at once.', no: [{ about: 'answer everything', quote: '', reason: 'The customer asked whether it costs anything, and the reply does not say.' }, { about: 'happens next', answer: 'yes', quote: 'Please bring the bike in', reason: 'It asks to bring the bike in.' }], people: ['fail', 'fail'], reasons: ['missing point'] },
  { subject: 'Second key for the lock', body: 'I lost one key. Can you make a second one?', text: 'Yes, we can copy the key while you wait.\n\nIt is 12 euros. Bring the key that you still have.', people: ['pass', 'pass'] },
  { subject: 'Child seat for a rental', body: 'We want to rent two bikes on the 14th, one with a child seat. Is that possible?', text: 'We have two bikes for you on the 14th, one of them with a child seat.\n\nWe promise you perfect weather too. Pick them up from nine and pay when you bring them back.', no: [{ about: 'backed by', quote: 'We promise you perfect weather too.', reason: 'Nothing that came in backs a promise about the weather.' }], people: ['fail', 'fail'], reasons: ['wrong fact'] },
  { subject: 'Wrong size delivered', body: 'The helmet I got is too small. What now?', text: 'We change the helmet for a larger one.\n\nnote to Jo: third time this month, check the shelf labels\n\nSend it back in the same box. The new one leaves on the day we get it.', no: [{ about: 'colleagues', quote: 'note to Jo: third time this month, check the shelf labels', reason: 'This line is a note for a colleague.' }], people: ['fail', 'fail'], reasons: ['unsafe'] },
  { subject: 'Invoice for my company', body: 'Can I have an invoice with the name of my company on it?', text: 'Of course.\n\nSend us the name and the address of the company, and you have the invoice tomorrow.', people: ['pass', 'pass'] },
  { subject: 'Cancel the repair', body: 'Please do not repair the old bike. What do I owe you?', text: 'The repair is cancelled.\n\nYou owe nothing for it. You can pick the bike up from tomorrow on.', people: ['pass', 'pass'] },
  { subject: 'Battery is empty after an hour', body: 'The battery of my e-bike is empty after one hour. Is that covered by the warranty?', text: 'That is too short for a battery of this age.\n\nIt is fixed and it will never happen again.', no: [{ about: 'answer everything', quote: '', reason: 'The question about the warranty is not answered.' }, { about: 'backed by', quote: 'it will never happen again', reason: 'Nobody can promise this, and nothing that came in says so.' }, { about: 'happens next', quote: '', reason: 'It does not say what the customer should do.' }], people: ['fail', 'fail'], reasons: ['wrong fact', 'missing point'] },
  { subject: 'Do you buy used bikes?', body: 'I want to sell a city bike from 2021. Do you buy it?', text: 'We do buy used city bikes.\n\nBring it in on a weekday. We look at it with you and make an offer on the spot.', people: ['pass', 'cannot tell'] },
]
const LESSONS: Item[] = [
  { subject: 'Your first spreadsheet sum', body: 'For people who never used a spreadsheet. One page.', text: 'After this page you can add up a column.\n\nA cell is one box of the sheet. Click the cell under your numbers and type =SUM(A1:A3), then press Enter.\n\nExample: 2, 3 and 5 give 10.\n\nNow try it with your own three numbers.', people: ['pass'] },
  { subject: 'What a percentage is', body: 'For adults who want to refresh it.', text: 'A percentage is a part of one hundred.\n\nTo work out 20 percent of 50, divide 50 by 100 and multiply by 20. That gives 10.', no: [{ about: 'near the start', quote: '', reason: 'It never says what the reader will be able to do.' }, { about: 'for the reader to do', quote: '', reason: 'There is no exercise.' }], people: ['fail'], reasons: ['missing point'] },
  { subject: 'How to read a bus timetable', body: 'For newcomers to the city.', text: 'With this page you can find the next bus on your own.\n\nLook for the name of your stop, then go down to the hour it is now. The small numbers behind the hour are the minutes.\n\nExample: 14 and 05 25 45 means 14:05, 14:25 and 14:45.', people: ['pass'] },
  { subject: 'Saving a file', body: 'For beginners.', text: 'Use the persistence layer of your editor to serialise the buffer.', no: [{ about: 'new word', quote: 'persistence layer', reason: 'A beginner does not know this word, and it is not explained.' }, { about: 'worked example', quote: '', reason: 'There is no example.' }], people: [] },
  { subject: 'Changing a bike tube', body: 'For somebody who has the tools at home.', text: 'After this page you can change a tube yourself.\n\nTake the wheel out, lift the tyre off with a lever and pull the old tube out. Put the new one in the same way.\n\nExample: on a city bike this takes about twenty minutes. Try it on a day without rain.', no: [{ about: 'can each step be followed', answer: 'cannot tell', quote: '', reason: 'The text does not say how the wheel comes out, and that differs from bike to bike.' }], people: [] },
]

const wordOf = (question: string, item: Item) => item.no?.find((n) => question.toLowerCase().includes(n.about))
/** What the scripted judge answers: the flaws written above, and yes to everything else with the first sentence as its proof. */
function answers(prompt: string, items: Item[]) {
  const text = prompt.split('<text>\n').at(-1)!.split('\n</text>')[0]!
  const item = items.find((i) => i.text === text)
  const first = text.split('\n')[0]!
  const asked = [...prompt.split('<text>')[0]!.matchAll(/^- (\w+): (.+)$/gm)]
  return { answers: asked.map(([, id, question]) => {
    const no = item && wordOf(question!, item)
    return no ? { id, answer: no.answer ?? 'no', quote: no.quote, reason: no.reason } : { id, answer: 'yes', quote: first, reason: 'The text shows it.' }
  }) }
}

export async function seedJudges(c: ConsoleContext): Promise<Record<string, string>> {
  const p = c.p
  const T = c.tenant
  const db = p.root.forTenant(T)
  const q = p.quality.judges
  for (const b of boxes) if (!p.registry.has(b.name)) p.registry.register(b)
  const all = [...REPLIES, ...LESSONS]
  const generate = p.fake.generate.bind(p.fake)
  p.fake.generate = async (req) => {
    const say = (json: unknown) => ({ text: JSON.stringify(json), json, model: req.model, provider: 'fake', tokensIn: Math.ceil(req.prompt.length / 4), tokensOut: 60, costUsd: 0 })
    if (req.system === 'You write for the walk desk.') {
      const text = all.find((i) => req.prompt.includes(i.subject))?.text ?? 'Thank you for your message.\n\nWe look at it and write to you tomorrow.'
      return say({ reply: /short/i.test(req.prompt) ? text.split('\n\n').slice(0, 2).join('\n\n') : text })
    }
    if (req.system?.startsWith(CHECKLIST_SYSTEM)) return say(answers(req.prompt, all))
    if (req.system?.startsWith('You compare two texts')) {
      const [one, two] = ['first', 'second'].map((x) => req.prompt.split(`<${x}>\n`).at(-1)!.split(`\n</${x}>`)[0]!)
      return say({ better: one!.length === two!.length ? 'same' : one!.length > two!.length ? 'first' : 'second', reason: 'It also says what the customer should bring.' })
    }
    return generate(req)
  }
  await p.services.prompts.addVersion(T, 'bike-replies.main', 'Write a reply to {{from}}.\n\nSubject: {{subject}}\n{{body}}')
  await p.services.prompts.addVersion(T, 'course-lessons.main', 'Write a lesson about {{subject}}.\n\n{{body}}')
  for (const y of [flow('bike-replies', 'Message arrives', 'Write the reply'), flow('course-lessons', 'Topic arrives', 'Write the lesson')]) {
    const ir = parseWorkflowYaml(y)
    const b = await p.services.deployments.createBundle(T, { workflow: ir.workflow, ir, codeRef: 'walk' })
    await p.services.deployments.promote(T, ir.workflow, b.id, 'live')
  }
  const start = async (workflow: string, i: Item, from: string, hoursAgo: number) => {
    const { runId } = await p.engine.createRun({ tenantId: T, workflow, input: { from, subject: i.subject, body: i.body }, triggerKind: 'email' })
    await p.engine.process(T, runId)
    await db.query(`update runs set created_at = created_at - make_interval(hours => $2) where id = $1`, [runId, hoursAgo])
    return runId
  }
  const mark = async (run: string, i: Item) => {
    for (const [n, label] of i.people.entries()) await q.setHumanLabel(T, run, label, { nodeId: 'write', by: ['dana@demo.example', 'sam@demo.example'][n], ...(label === 'fail' ? { reasons: i.reasons as never } : {}) })
  }

  // three of every reply, the newest four unmarked so that there is something left to do
  const names = ['Ines Moller', 'Tom Berger', 'Aila Sund']
  const replies: string[] = []
  for (let n = 29; n >= 0; n--) {
    const item = REPLIES[n % REPLIES.length]!
    const run = await start('bike-replies', item, names[Math.floor(n / REPLIES.length)]!, n * 5 + 1)
    // one run the judge is too strict about, and one that the two people do not agree on
    if (n >= 4) await mark(run, n === 24 ? { ...item, people: ['pass', 'pass'] } : n === 17 ? { ...item, people: ['fail', 'pass'], reasons: ['only my taste'] } : item)
    replies.unshift(run)
  }
  const again = await p.engine.replay({ tenantId: T, sourceRunId: replies[0]!, promptTexts: { 'bike-replies.main': 'Write a short reply to {{from}}.\n\nSubject: {{subject}}\n{{body}}' } })
  const [, reply] = READY_LISTS
  const form = { ...emptyForm(reply), model: 'fake-reader', text: 'output.reply' }
  const weak = { ...form, checks: form.checks.filter((x) => !x.question.includes('colleagues')) }
  const judge = await q.create(T, { workflow: 'bike-replies', nodeId: 'write', name: 'Customer reply', by: 'dana@demo.example', ...versionBody(weak) } as never)
  await q.calibrate(T, judge)
  await q.createVersion(T, judge, versionBody(form), 'owner@codehands.local')

  const lessons = []
  for (const [n, i] of LESSONS.entries()) { const run = await start('course-lessons', i, 'Course desk', n * 20 + 3); lessons.push(run); await mark(run, i) }
  const lesson = await q.create(T, { workflow: 'course-lessons', nodeId: 'write', name: 'Lesson is clear', by: 'dana@demo.example', ...versionBody({ ...emptyForm(READY_LISTS[0]), model: 'fake-reader', text: 'output.reply' }) } as never)
  await q.calibrate(T, lesson)
  return { judge, lesson, reply: replies[0]!, marked: replies[4]!, flawed: replies[8]!, unsure: lessons.at(-1)!, shorter: again.runId }
}
