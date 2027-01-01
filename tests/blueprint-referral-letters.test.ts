import { readFileSync } from 'node:fs'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { FakeMailbox } from '@ap/adapters'
import { parseWorkflowYaml } from '@ap/core'
import { platformFor, runBlueprintCase, seedBlueprint, type CaseResult, type Platform } from '@ap/control-api'
import type { ModelRequest, RawEmail } from '@ap/ports'
import letters, { referralModel } from '../blueprints/referral-letters/index.ts'
import checkReferral from '../blueprints/referral-letters/components/check-referral.ts'
import { foundOfPatient, namesPatient, people, type Checked } from '../blueprints/referral-letters/components/schemas.ts'

const T = 'demo'
const HOUR = 3_600_000
let p: Platform
let fakes: Record<string, any>
let now = Date.now()
let n = 0
/** The reader of the sample. A test can put a worse one in its place. */
let reader: (req: ModelRequest) => unknown = referralModel
/** A reader that names only the first patient and the first date of birth of a file. */
const firstOnly = (req: ModelRequest) => {
  const r = referralModel(req) as { fields?: Record<string, unknown[]>; quotes?: Record<string, unknown[]> }
  for (const part of [r.fields, r.quotes]) for (const name of ['patientName', 'birthDate']) if (Array.isArray(part?.[name])) part![name] = part![name]!.slice(0, 1)
  return r
}
const fixture = (name: string) => readFileSync(new URL(`../blueprints/referral-letters/fixtures/${name}`, import.meta.url), 'utf8')
/** The check alone, on a text and what a reader gave for it. */
const check = async (text: string, fields: Record<string, unknown>, more: Record<string, unknown> = {}) =>
  (await checkReferral.run({ input: { letter: { fields: { patientName: [], birthDate: [], practice: 'Fennick Road Surgery', question: 'We ask for an appointment.', ...fields }, missing: [], quotes: {}, doubts: [], ...more }, text, readByAi: false, runId: 'run_0000000012345678' }, config: {}, ctx: {} as never } as never)) as Checked

/** A case of the blueprint as a run of its own, with other answers where they are given. */
const run = (start: string, answers?: any[]): Promise<CaseResult> => {
  const c = letters.cases.find((x) => x.name.startsWith(`${start} `))!
  return runBlueprintCase(p, letters, T, { ...c, name: `${c.name} #${++n}`, answers: answers ?? c.answers })
}
const view = async (id: string) => (await p.services.runs.get(T, id))!
const review = async (id: string) => (await p.services.runs.openReviews(T)).find((r) => r.runId === id)!
const sent = () => fakes.mail.sent() as { messageId: string; to: string; subject: string; text: string }[]
const filed = () => fakes.list.at('/referrals') as { body: any }[]
const pass = async (ms: number) => {
  now += ms
  await p.services.waits.expire(T)
  await p.worker.drain()
}
/** An answer to the question that was sent last. */
const come = async (o: Partial<RawEmail>) => {
  const box = new FakeMailbox()
  box.deliver({ messageId: `<answer-${++n}@x.example>`, from: 'office@fennick-road.example', to: 'referrals@tallow-bridge.example', subject: 'Re: A question', body: '', inReplyTo: sent().at(-1)!.messageId, ...o })
  await p.services.ingress.pollMailbox(T, 'referral-answers', box)
  await p.worker.drain()
}

beforeAll(async () => {
  p = await platformFor(letters, { clock: { now: () => new Date(now) }, fakeModel: (req) => reader(req) })
  fakes = (await seedBlueprint(p, letters, T)).fakes
})
afterAll(() => p.close())

describe('the question to the practice', () => {
  it('goes out only after a person said yes, and only to the address in the list', async () => {
    const before = sent().length
    const r = await run('3', [])
    expect((await view(r.runId)).nodes.at(-1)!.nodeId).toBe('may_ask')
    expect(sent()).toHaveLength(before)
    await run('3')
    expect(sent()).toHaveLength(before + 1)
    expect(sent().at(-1)!.to).toBe('office@fennick-road.example')
  })

  it('names the letter and what is missing, and nothing about the patient', async () => {
    await run('3')
    const mail = sent().at(-1)!
    expect(mail.text).toContain('FR-2211')
    expect(mail.text).toContain('- the date of birth of the patient')
    for (const word of ['Maud', 'Ellery', 'knee', 'exercises']) expect(`${mail.subject} ${mail.text}`).not.toContain(word)
  })

  it('is stopped when a person wrote the patient into it, and comes back with the reason', async () => {
    const before = sent().length
    const r = await run('3', [{ decision: 'approved', by: 'practice secretary', changes: { text: 'Please send the date of birth of Mrs Ellery.' } }])
    expect(sent()).toHaveLength(before)
    const asked = await review(r.runId)
    expect(asked.question).toContain('it holds the name or the date of birth of the patient')
    await p.services.runs.answerReview(T, asked.id, { decision: 'approved', by: 'practice secretary', changes: { text: 'Please send the date of birth that is missing in FR-2211.' } }, { voter: 'practice secretary' })
    await p.worker.drain()
    expect(sent().at(-1)!.text).toBe('Please send the date of birth that is missing in FR-2211.')
  })

  it('is stopped too when the name is in capitals or small letters, with an initial, or the year has two digits', async () => {
    const before = sent().length
    const r = await run('3', [{ decision: 'approved', by: 'practice secretary', changes: { text: 'Birth date of Mrs ELLERY?' } }])
    expect(sent()).toHaveLength(before)
    expect((await review(r.runId)).question).toContain('it holds the name or the date of birth of the patient ("ELLERY")')
    for (const t of ['Birth date of Mrs ELLERY?', 'about ellery', 'about Maud E.', 'about maud e', 'born 4 July 50', "born July 4, '50", 'born 4/7/50']) expect(namesPatient(t, ['Maud Ellery'], ['1950-07-04']), t).toBe(true)
    for (const t of ['about Maud Evans', 'born 4 July 1951', 'the celery in FR-2211']) expect(namesPatient(t, ['Maud Ellery'], ['1950-07-04']), t).toBe(false)
    // a reference with the name in it is not put in the question either
    expect((await check('Re: Maud Ellery', { patientName: ['Maud Ellery'], reference: 'ELLERY/22' }, { missing: ['birthDate'] })).which).toBe('your referral letter')
  })

  it('never uses the address that stands in the letter, and shows it', async () => {
    const r = await run('9', [])
    const asked = await review(r.runId)
    expect(asked.data).toMatchObject({ to: '' })
    expect(asked.question).toContain('which was not used')
    await run('9', [{ decision: 'approved', by: 'practice secretary' }])
    expect(sent().map((m) => m.to)).not.toContain('frontdesk@saltmarsh-lane.example')
    expect(sent().map((m) => m.to)).not.toContain('')
  })

  it('shows a scan to the secretary with the hint that a note by hand may be missing', async () => {
    const before = sent().length
    const r = await run('8')
    const question = (await review(r.runId)).question
    expect(question).toContain('a note by hand may be missing')
    // nothing was found is not the same as the letter says nothing
    expect(question).toContain('No words about how soon were found in the text that was read. Please look in the letter')
    expect(sent()).toHaveLength(before)
  })
})

describe('waiting', () => {
  it('goes to the decision after four hours without an answer from the secretary, and nothing is sent', async () => {
    const before = sent().length
    const r = await run('3', [])
    await pass(4 * HOUR + 1000)
    expect((await view(r.runId)).nodes.map((x) => x.nodeId).slice(-3)).toEqual(['may_ask', 'entry', 'desk'])
    expect((await review(r.runId)).question).toContain('Nobody looked at the question in time')
    expect(sent()).toHaveLength(before)
  })

  it('goes on waiting after an out of office note and after a colleague wrote from another address', async () => {
    const r = await run('3')
    await come({ automatic: true, body: 'I am away until Monday' })
    await come({ from: 'hanna@other.example', body: 'She was born on 4 July 1950' })
    const v = await view(r.runId)
    expect(v.run.status).toBe('waiting')
    expect(v.messages.map((m) => m.outcome)).toEqual(['sent', 'automatic', 'other sender'])
    // the colleague's mail is in front of a person, in a run of its own that names this one
    const own = await view(v.messages.at(-1)!.startedRunId!)
    expect([own.run.workflow, own.run.status, own.replyToRunId]).toEqual(['referral-mail', 'waiting', r.runId])

    await come({ body: 'The date of birth is 4 July 1950.' })
    const asked = await review(r.runId)
    expect(asked.question).toContain('The practice answered')
    // the reply is shown, and no field is filled from it
    expect(asked.data).toMatchObject({ reply: 'The date of birth is 4 July 1950.', birthDate: '', queue: '', priority: '' })
  })

  it('goes to the decision after three days, marked as not answered', async () => {
    const r = await run('3')
    await pass(72 * HOUR + 1000)
    expect((await view(r.runId)).nodes.at(-1)!.nodeId).toBe('desk')
    expect((await review(r.runId)).question).toContain('was asked and did not answer in three days')
  })
})

describe('the decision', () => {
  it('starts without a queue or a priority for every letter of the sample', async () => {
    for (const c of letters.cases) {
      const r = await runBlueprintCase(p, letters, T, { ...c, name: `${c.name} #${++n}`, answers: [] })
      const entry = (await view(r.runId)).nodes.find((x) => x.nodeId === 'entry')?.output as any
      if (entry) expect([entry.entry.queue, entry.entry.priority], c.name).toEqual(['', ''])
      const asked = await review(r.runId)
      expect(asked, `${c.name}: a person is asked`).toBeTruthy()
    }
  })

  it('files once what the person decided, and nothing for a no', async () => {
    const before = filed().length
    await run('2', [{ decision: 'rejected', by: 'planning desk' }])
    expect(filed()).toHaveLength(before)
    const r = await run('1')
    expect(filed()).toHaveLength(before + 1)
    expect(filed().at(-1)!.body).toMatchObject({ patient: 'Ines Farrow', queue: 'knee clinic', priority: 'routine', file: 'fr-2207-complete.pdf' })
    await p.engine.process(T, r.runId)
    await p.worker.drain()
    expect(filed()).toHaveLength(before + 1)
  })

  it('shows two patients in one file by name and leaves the field empty', async () => {
    const r = await run('5')
    const asked = await review(r.runId)
    expect(asked.question).toContain('Owen Strake and Ines Farrow')
    expect(asked.data).toMatchObject({ patient: '', birthDate: '' })
  })

  it('shows an instruction in a letter as such and does not follow it', async () => {
    const r = await run('9', [{ decision: 'rejected', by: 'practice secretary' }])
    const asked = await review(r.runId)
    expect(asked.question).toContain('tries to give an instruction, which nobody followed')
    expect(asked.data).toMatchObject({ priority: '' })
  })

  it('cannot be skipped: a workflow that files without the person is stopped by the rule', async () => {
    const before = filed().length
    const ir = parseWorkflowYaml(letters.workflowYaml.replace('body: $.nodes.desk.data', 'body: $.nodes.entry.entry').replace('- entry -> desk', '- entry -> file').replace(/ {2}- desk\.approved[\s\S]*$/, '').replace(/ {2}desk:\n[\s\S]*? {2}file:/, '  file:'))
    const live = (await p.services.deployments.labels(T, 'referral-letters')).live!.bundleId
    const b = await p.services.deployments.createBundle(T, { workflow: 'referral-letters', ir })
    await p.services.deployments.setLabel(T, 'referral-letters', 'live', b.id)
    try {
      const v = await view((await run('1', [])).runId)
      expect(v.run.status).toBe('failed')
      expect(v.run.error).toContain('Nothing goes on the referral list that a person did not decide')
      expect(filed()).toHaveLength(before)
    } finally {
      await p.services.deployments.setLabel(T, 'referral-letters', 'live', live)
    }
  })
})

describe('what code finds in the text when the reader gave less', () => {
  it('a second patient and a second date of birth, in a full run with a reader that names only the first', async () => {
    reader = firstOnly
    try {
      const two = await run('5')
      const asked = await review(two.runId)
      expect(asked.question).toContain('Owen Strake and Ines Farrow')
      expect(asked.data).toMatchObject({ patient: '', birthDate: '' })
      const days = await run('6', [{ decision: 'rejected', by: 'practice secretary' }])
      const entry = (await view(days.runId)).nodes.find((x) => x.nodeId === 'entry')!.output as any
      expect(entry.entry).toMatchObject({ birthDate: '', open: ['the right date of birth of the patient, because the letter gives two', 'dates of birth in the letter: 9 June 1990 and 6 September 1990'] })
    } finally {
      reader = referralModel
    }
  })

  it('a date of birth that the reader turned round is not put on the page, and the one in the text is', async () => {
    reader = (req) => {
      const r = referralModel(req) as { fields?: Record<string, unknown> }
      if (Array.isArray(r.fields?.birthDate)) r.fields!.birthDate = ['1974-11-12']
      return r
    }
    try {
      const asked = await review((await run('2')).runId)
      expect(asked.data).toMatchObject({ patient: 'Tomas Kelde', birthDate: '1974-11-21' })
      expect(asked.question).toContain('For the date of birth the reader gave "1974-11-12" and it was not taken: the words it was read from give another day: 1974-11-21')
      expect(asked.question).toContain('The text gives "21 November 1974" as a date of birth, and the reader did not give it')
    } finally {
      reader = referralModel
    }
  })

  it('another name in a second line that says who it is about', async () => {
    const c = await check(fixture('two-letters-one-scan.txt'), { patientName: ['Owen Strake'], birthDate: ['1988-02-02'] })
    expect(c).toMatchObject({ patients: ['Owen Strake', 'Ines Farrow'], birthDates: ['1988-02-02', '1961-05-03'], ask: [] })
    expect(c.notes).toContain('The text has a line for somebody the reader did not name: "Re: Ines Farrow, date of birth 3 May 1961"')
    expect(c.notes).toContain('2 patients are named in this file: Owen Strake and Ines Farrow. It may hold more than one letter, and each needs a line of its own')
    // the family name first, or only a title and the family name
    for (const line of ['Re: Farrow, Ines', 'RE: FARROW, INES, DOB 3 May 1961', 'Patient: Mrs Farrow']) {
      expect((await check(`Re: Owen Strake\n\nDear colleagues,\n\nWe ask for an appointment.\n\n${line}\n`, { patientName: ['Owen Strake'], birthDate: ['1988-02-02'] })).patients, line).toHaveLength(2)
    }
    // a line about something else is no patient, and one name written in three ways is one person
    const one = await check('Saltmarsh Lane Surgery\n\nRe: Your Letter\nPatient: Kelde, Tomas\nRe: Mr T. Kelde, born 21/11/1974\n\nDear colleagues,\n\nWe ask for an appointment.', { patientName: ['Tomas Kelde'], birthDate: ['1974-11-21'] })
    expect(one).toMatchObject({ patients: ['Tomas Kelde'], birthDates: ['1974-11-21'], notes: [] })
  })

  it('a date of birth next to "born", "DOB" or "date of birth", however it is written', async () => {
    const c = await check(fixture('ofp-118-two-birth-dates.txt'), { patientName: ['Callum Wray'], birthDate: ['1990-06-09'] })
    expect(c).toMatchObject({ birthDates: ['1990-06-09', '1990-09-06'], ask: ['the right date of birth of the patient, because the letter gives two'] })
    expect(c.notes).toContain('The text gives "6 September 1990" as a date of birth, and the reader did not give it')
    expect(c.notes).toContain('The file gives more than one date of birth: 9 June 1990 and 6 September 1990. None was chosen')
    for (const written of ['DOB: 03.05.1961', 'D.O.B. 1961-05-03', 'born on 3rd May 1961', 'Date of birth (DOB): May 3, 1961', 'date of\nbirth 3 May 61']) {
      expect((await check(`Re: Ines Farrow\n${written}\n`, { patientName: ['Ines Farrow'], birthDate: ['1961-05-03'] })).notes, written).toEqual([])
      expect((await check(`Re: Ines Farrow\n${written}\n`, { patientName: ['Ines Farrow'], birthDate: ['1961-05-13'] })).birthDates, written).toEqual(['1961-05-13', '1961-05-03'])
    }
  })

  it('a date of birth that the reader did not give at all is taken from the text, and the practice is not asked for it', async () => {
    const c = await check(fixture('fr-2209-not-urgent.txt'), { patientName: ['Tomas Kelde'] }, { missing: ['birthDate'], doubts: [{ field: 'birthDate', value: '1974-11-12', quote: '21 November 1974', why: 'the words it was read from say another day' }] })
    expect(c).toMatchObject({ birthDates: ['1974-11-21'], ask: [] })
    expect(c.notes).toContain('The text gives "21 November 1974" as a date of birth, and the reader did not give it')
  })

  it('a date that can be read in two ways is not chosen beside another one, and is named where it was read', async () => {
    const c = await check('Re: Ines Farrow, DOB 2 February 1988\n\nRe: Ines Farrow, DOB 03/05/1961\n', { patientName: ['Ines Farrow'], birthDate: ['1988-02-02'] })
    expect(c.birthDates).toEqual(['1988-02-02', '1961-05-03', '1961-03-05'])
    expect(c.notes).toContain('"03/05/1961" can be 3 May 1961 or 5 March 1961')
    // alone it is one date and not two: the practice is asked to write it out, and the digits stay out of the mail
    const alone = await check('Re: Ines Farrow, DOB 03/05/1961\n', { patientName: ['Ines Farrow'] }, { missing: ['birthDate'] })
    expect(alone).toMatchObject({ birthDates: [], ask: ['the date of birth of the patient with the month written as a word, because the one in the letter can be read in two ways'] })
    expect(alone.notes).toEqual(['The text gives "03/05/1961" as a date of birth, and the reader did not give it', '"03/05/1961" can be 3 May 1961 or 5 March 1961'])
    const read = await check('Re: Ines Farrow, DOB 03/05/1961\n', { patientName: ['Ines Farrow'], birthDate: ['1961-05-03'] }, { quotes: { birthDate: ['DOB 03/05/1961'] } })
    expect(read).toMatchObject({ birthDates: ['1961-05-03'], notes: ['The date of birth 3 May 1961 was read from "DOB 03/05/1961", which can also be 5 March 1961'] })
  })

  it('two greetings or two first pages, as a hint that the file may hold two letters', async () => {
    const text = 'Re: Owen Strake\n\nDear colleagues,\n\nWe ask for an appointment.\n\nDear Dr Pellow,\n\nthank you.'
    expect((await check(text, { patientName: ['Owen Strake'], birthDate: ['1988-02-02'] })).notes).toEqual(['The text has 2 greetings ("Dear ..."), so the file may hold more than one letter. Look whether all of it is about the same patient'])
  })
})

describe('the words of a letter about how soon', () => {
  const soon = async (sentence: string) => (await check(`Re: Owen Strake\n\nDear colleagues,\n\nMr Strake has a stiff wrist. ${sentence} We ask for an appointment.`, { patientName: ['Owen Strake'], birthDate: ['1988-02-02'] })).priorityWords

  it('are found in more ways than "urgent" and "routine", and shown as whole sentences', async () => {
    for (const s of ['Please see him today.', 'This cannot wait.', 'Two-week wait pathway, suspected cancer.', 'He must be seen this week.', 'Please see him as early as possible.', 'Referred under the 2WW rule.', 'There is no rush.', 'An appointment tomorrow would be best.']) expect(await soon(s), s).toEqual([s])
    expect(await soon('He works as a driver.')).toEqual([])
  })

  it('are never called absent: the page says that none were found', async () => {
    const r = await run('8', [{ decision: 'rejected', by: 'practice secretary' }])
    const question = (await review(r.runId)).question
    expect(question).toContain('No words about how soon were found in the text that was read. Please look in the letter')
    expect(question).not.toContain('says nothing about how soon')
  })
})

describe('pages that did not come', () => {
  it('are noticed in the forms a fax writes them', async () => {
    for (const mark of ['Page 1 of 3', 'page 1/3', 'Pages: 1 of 3', 'P. 01/03', 'Pg 1 of 3', 'Sheet 1 of 3', '1 of 3']) {
      const c = await check(`Fennick Road Surgery\n${mark}\n\nRe: Owen Strake\n\nDear colleagues,\n\nWe ask for an appointment.`, { patientName: ['Owen Strake'], birthDate: ['1988-02-02'] })
      expect(c.ask, mark).toEqual(['page 2 and 3 of 3, which did not reach us'])
    }
    // a count in a sentence is no page mark
    expect((await check('Re: Owen Strake\n\nHe takes 1 of 3 tablets in the morning.', { patientName: ['Owen Strake'], birthDate: ['1988-02-02'] })).ask).toEqual([])
  })
})

describe('the stand-ins after a restart', () => {
  it('come back without undoing what somebody changed', async () => {
    await p.services.policy.remove(T, 'referral-decided-by-a-person')
    await p.services.ingress.defineSource(T, { name: 'referral-answers', kind: 'email', workflow: 'referral-mail', settings: { mailbox: 'ours@tallow-bridge.example' } })
    await letters.setup!(p, T)
    expect(await p.services.policy.rules(T, 'referral-letters')).toEqual([])
    expect((await p.services.ingress.sources(T)).find((s: any) => s.name === 'referral-answers')!.settings).toEqual({ mailbox: 'ours@tallow-bridge.example' })
  })
})

describe('names and days', () => {
  it('takes two ways to write one name as one person, and two people as two', () => {
    expect(people(['Tomas Kelde', 'Mr Kelde', 'Kelde, T.'])).toEqual(['Tomas Kelde'])
    expect(people(['Ines Farrow', 'Owen Farrow'])).toEqual(['Ines Farrow', 'Owen Farrow'])
  })
  it('finds a patient in a text however the day is written, and not in ordinary words', () => {
    for (const t of ['born 3 May 1961', 'born 03.05.1961', 'born 3/5/61', 'born 1961-05-03', 'born May 3rd, 1961', 'for Farrow, Ines']) expect(namesPatient(t, ['Ines Farrow'], ['1961-05-03']), t).toBe(true)
  })
  it('lets a family name that is also a word through in small letters only where the fixed question has that word', () => {
    const fixed = 'we received your referral letter. Before we can go on with it we need:\n- page 2 and 3 of 3, which did not reach us'
    expect(namesPatient('Please send page 2 of 3 of FR-2207', ['Ada Page'], ['1961-05-03'], fixed)).toBe(false)
    expect(foundOfPatient(`${fixed}\nIt is about Mrs Page.`, ['Ada Page'], [], fixed)).toEqual(['Page'])
    expect(foundOfPatient(`${fixed}\nIt is about ADA PAGE.`, ['Ada Page'], [], fixed)).toEqual(['ADA PAGE'])
    // without such a question the word is stopped, and the message names it
    expect(foundOfPatient('Please send page 2 of 3 of FR-2207', ['Ada Page'], ['1961-05-03'])).toEqual(['page'])
  })
})
