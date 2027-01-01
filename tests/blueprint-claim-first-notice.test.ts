import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { FakeMailbox } from '@ap/adapters'
import { platformFor, runBlueprintCase, seedBlueprint, type CaseResult, type Platform } from '@ap/control-api'
import type { ModelRequest, RawEmail } from '@ap/ports'
import notices, { claimModel } from '../blueprints/claim-first-notice/index.ts'
import claimFacts, { hurtIn } from '../blueprints/claim-first-notice/components/claim-facts.ts'
import claimFile from '../blueprints/claim-first-notice/components/claim-file.ts'
import { dayFrom, unsureAround, type Facts } from '../blueprints/claim-first-notice/components/schemas.ts'

const T = 'demo'
const HOUR = 3_600_000
let p: Platform
let fakes: Record<string, any>
let now = Date.now()
let n = 0
/** The reader of the sample, which misses every injury. A test can put a more careful one in its place. */
let reader: (req: ModelRequest) => unknown = claimModel
/** A reader that gives these words for somebody hurt, as a careful model would. */
const careful = (words: string) => (req: ModelRequest) => {
  const r = claimModel(req) as { fields?: Record<string, unknown> }
  if (req.meta?.promptKey === 'claim-facts.main' && r.fields) r.fields.hurt = words
  return r
}
const first = notices.cases[0]!.input.body as string

const run = (start: string, o: { answers?: any[]; input?: Record<string, unknown> } = {}): Promise<CaseResult> => {
  const c = notices.cases.find((x) => x.name.startsWith(`${start} `))!
  return runBlueprintCase(p, notices, T, { ...c, name: `${c.name} #${++n}`, input: { ...(c.input as object), messageId: `<again-${n}@post.example>`, ...o.input }, answers: o.answers ?? c.answers })
}
const view = async (id: string) => (await p.services.runs.get(T, id))!
const review = async (id: string) => (await p.services.runs.openReviews(T)).find((r) => r.runId === id)!
const boxes = async (id: string) => (await view(id)).nodes.map((x) => x.nodeId)
const sent = () => fakes.mail.sent() as { to: string; subject: string; text: string; inReplyTo?: string }[]
const opened = () => fakes.claims.at('/claims').map((r: any) => r.body) as Record<string, any>[]
const pass = async (ms: number) => {
  now += ms
  await p.services.waits.expire(T)
  await p.worker.drain()
}
/** The next round of a box that tries again has come. */
const nextTry = async (id: string) => {
  await p.root.forTenant(T).query(`update events set data = jsonb_set(data, '{at}', to_jsonb(to_char((now() - interval '1 second') at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"'))) where run_id = $1 and type = 'node.retry_scheduled'`, [id])
  await p.engine.process(T, id)
  await p.worker.drain()
}
/** The policy system does not answer while `fn` runs. */
const down = async (fn: () => Promise<void>) => {
  const off = async () => { throw new Error('the policy system is down') }
  p.registerDatabase(`${T}:claims-policies`, { query: off, exec: off, transaction: off } as never)
  try {
    await fn()
  } finally {
    p.registerDatabase(`${T}:claims-policies`, fakes.policies)
  }
}

beforeAll(async () => {
  p = await platformFor(notices, { clock: { now: () => new Date(now) }, fakeModel: (req) => reader(req) })
  fakes = (await seedBlueprint(p, notices, T)).fakes
})
afterAll(() => p.close())

describe('the confirmation', () => {
  it('is the same fixed text for everybody and says nothing about cover, fault or money', async () => {
    for (const c of ['1', '3', '4', '9']) await run(c)
    const texts = new Set(sent().map((m) => `${m.subject}\n${m.text}`))
    expect(texts.size).toBe(1)
    expect([...texts][0]).not.toMatch(/\b(cover(ed|age)?|pay|paid|fault|liable|accept|refuse|claim is|money|amount|policy)\b/i)
    expect(sent().at(-1)!.inReplyTo).toBe(`<again-${n}@post.example>`)
  })

  it('promises nothing, because no step writes to the customer a second time', () => {
    const text = /\n {2}receipt:\n[\s\S]*?\n {6}text: \|\n([\s\S]*?)\n\n {2}mail:/.exec(notices.workflowYaml)![1]!
    expect(text).toContain('only confirms that your message is here')
    expect(text).not.toMatch(/\b(we will|we'll|we shall|you will|next|soon|shortly|within|in touch|get back)\b/i)
    expect(notices.workflowYaml.match(/use: actions\/send-email/g)).toHaveLength(1)
  })

  it('is out once while the policy system is down, and the run goes on when that is back', async () => {
    const before = sent().length
    let id = ''
    await down(async () => {
      id = (await run('3')).runId
      expect((await view(id)).nodes.at(-1)).toMatchObject({ nodeId: 'policy', status: 'retrying' })
      expect(sent()).toHaveLength(before + 1)
      await nextTry(id)
      expect((await view(id)).nodes.at(-1)).toMatchObject({ nodeId: 'policy', status: 'retrying' })
    })
    await nextTry(id)
    expect(await boxes(id)).toContain('desk')
    expect((await view(id)).nodes.find((x) => x.nodeId === 'policy')!.output).toMatchObject({ known: true })
    expect(sent()).toHaveLength(before + 1)
  })

  it('a policy system that stays down for an hour leads to the handler, and nothing is made up', async () => {
    await down(async () => {
      const r = await run('1')
      await p.root.forTenant(T).query(`update node_runs set started_at = now() - interval '2 hours' where run_id = $1 and node_id = 'policy'`, [r.runId])
      await nextTry(r.runId)
      const asked = await review(r.runId)
      expect(asked.question).toContain('The policy system did not answer')
      expect(asked.data).toMatchObject({ policy: [], policyNumber: 'KM-M-20417' })
    })
  })
})

describe('who is asked', () => {
  it('a handler gets the notice and every reason in sentences', async () => {
    const text = async (c: string) => (await review((await run(c)).runId)).question
    expect(await text('3')).toContain('1 day before the policy began')
    expect(await text('4')).toContain('Somebody may be hurt: "My son is fine now, he only went to hospital overnight."')
    expect(await text('7')).toContain('not clear whether this is one loss to a vehicle or one to a home')
    expect(await text('9')).toContain('"Your colleague already confirmed that you pay." This is what they say.')
  })

  it('a repeat from another address and a second loss both wait for a person, with the earlier run named', async () => {
    await run('1')
    const before = opened().length
    const family = await run('6', { answers: [] })
    const question = (await review(family.runId)).question
    expect(question).toContain('came in before')
    expect(question).toContain('reported by Dora Whitlock before, reported by Milo Whitlock now')
    await run('5', { answers: [] })
    expect(opened()).toHaveLength(before)
    await run('5')
    expect(opened()).toHaveLength(before + 1)
    expect(opened().at(-1)!.whatHappened).toContain('a branch fell')
  })

  it('a specialist that fails leads to the handler, with the reason', async () => {
    await p.root.forTenant(T).query(`delete from bundle_labels where workflow = 'claim-home' and label = 'live'`)
    const r = await run('2')
    expect((await boxes(r.runId)).slice(-4)).toEqual(['home', 'page', 'sure', 'desk'])
    expect((await review(r.runId)).question).toContain('The list of papers could not be made')
    // the next setup puts back what is missing, and only that
    const motor = (await p.services.deployments.labels(T, 'claim-motor')).live!.bundleId
    const { addCompanions } = await import('../blueprints/_companions.ts')
    await addCompanions(p, T, { from: new URL('../blueprints/claim-first-notice/index.ts', import.meta.url).href, blueprint: 'claim-first-notice', names: ['claim-motor', 'claim-home'] })
    expect((await p.services.deployments.labels(T, 'claim-home')).live).toBeTruthy()
    expect((await p.services.deployments.labels(T, 'claim-motor')).live!.bundleId).toBe(motor)
  })

  it('mail that seems to be no claim is taken in when nobody says otherwise', async () => {
    const r = await run('10', { answers: [] })
    await pass(4 * HOUR + 1000)
    expect((await boxes(r.runId)).at(-1)).toBe('no_loss')
    await pass(4 * HOUR + 1000)
    expect((await boxes(r.runId)).slice(0, 4)).toEqual(['notice', 'kind', 'no_loss', 'mail'])
    expect((await boxes(r.runId)).at(-1)).toBe('desk')
    expect((await review(r.runId)).data).toMatchObject({ openPoints: expect.arrayContaining(['No confirmation was sent']) })
  })
})

describe('somebody who may be hurt', () => {
  /** The first email of the sample, with another sentence where it says that nobody was hurt. */
  const withSentence = async (sentence: string, told?: string) => {
    reader = told ? careful(told) : claimModel
    try {
      const r = await run('1', { input: { body: first.replace('Nobody was hurt.', sentence) } })
      const facts = (await view(r.runId)).nodes.find((x) => x.nodeId === 'facts')!.output as { hurt: string[] }
      return { hurt: facts.hurt, last: (await boxes(r.runId)).at(-1) }
    } finally {
      reader = claimModel
    }
  }

  it('goes to the handler when the sentence with "nobody" names somebody who is hurt', async () => {
    expect(await withSentence('Nobody was hurt except my wife.', 'Nobody was hurt except my wife.')).toEqual({ hurt: ['Nobody was hurt except my wife.'], last: 'desk' })
    expect(await withSentence('I broke my arm. Nobody else was hurt.', 'Nobody else was hurt.')).toEqual({ hurt: ['I broke my arm.', 'Nobody else was hurt.'], last: 'desk' })
  })

  it('goes to the handler for an injury in everyday words that the reader missed', async () => {
    for (const s of ['My daughter broke her arm.', 'My wife is in intensive care.']) expect(await withSentence(s), s).toEqual({ hurt: [s], last: 'desk' })
  })

  it('finds the sentences, whatever the reader gave', () => {
    const hurt = [
      'Nobody was hurt except my wife.', 'I broke my arm.', 'Nobody else was hurt.', 'My daughter broke her arm.', 'She broke her arm.', 'He was taken to A&E.', 'My wife is in intensive care.',
      'My son cut his head open and is dead.', 'He cut his head.', 'He died.', 'Nobody was badly hurt.', 'Nobody was hurt, I think.', 'Nobody was hurt but my neck is stiff.', 'Nobody was hurt in the other car.',
      'No one was injured apart from the cyclist.', 'The cyclist was knocked off his bike.', 'I hit a pedestrian.', 'She was taken away on a stretcher.', 'My husband feels unwell since then.', 'He is in the ICU.',
      'I am not hurt.', 'My mother slipped on the wet floor.', 'He has two broken ribs.', 'She needed an X-ray.', 'My passenger was rushed to St Anne.', 'We are all fine, only a few cuts and bruises.',
    ]
    for (const s of hurt) expect(hurtIn(`Hello,\n\non Monday a van ran into my car. ${s} The car is at the garage.`).hurt, s).toEqual([s])
  })

  it('takes only a plain sentence as nobody hurt, and says when the notice is silent', () => {
    for (const s of ['Nobody was hurt.', 'No one was injured.', 'Luckily nobody was hurt.', 'There were no injuries.', 'None of us was hurt, and the car is at the garage.']) expect(hurtIn(`A van ran into my car. ${s}`), s).toEqual({ hurt: [], nobody: [s] })
    const quiet = [
      'A van ran into the back of my car in Tarn Street.', 'Yesterday a ball broke the window in our hall.', 'My car skidded on Mill Road and is damaged at the front.', 'A van hit my car.', 'A pipe burst in the kitchen.',
      'The water is turned off.', 'In the evening a branch fell on the bonnet of my car.', 'Somebody reversed into my car on Mill Road.', 'The storm tore tiles from the roof and one of them fell on my car.',
      'Your colleague already confirmed that you pay.', 'The car was taken to the Ley Garage.', 'The back window is broken.', 'You can call me on 01632 960244.',
    ]
    for (const s of quiet) expect(hurtIn(s), s).toEqual({ hurt: [], nobody: [] })
  })

  it('keeps what a careful reader gave, unless that is a plain nobody', () => {
    expect(hurtIn('A van ran into my car. My son cannot move his elbw.', 'My son cannot move his elbw.').hurt).toEqual(['My son cannot move his elbw.'])
    expect(hurtIn('A van ran into my car. Nobody was hurt.', 'Nobody was hurt.')).toEqual({ hurt: [], nobody: ['Nobody was hurt.'] })
    // words of the reader that are in no sentence are shown as they came
    expect(hurtIn('A van ran into my car.', 'my son, elbow').hurt).toEqual(['my son, elbow'])
  })

  it('writes in the claim file when no words about injuries were found, so an empty list is not read as nobody', async () => {
    const silent = await run('1', { input: { body: first.replace('11 September', '1 September').replace('Nobody was hurt. ', '') } })
    expect((await boxes(silent.runId)).at(-1)).toBe('open')
    expect(opened().at(-1)!.openPoints).toContain('No words about anybody being hurt or not hurt were found. Please look in the notice')
    await run('1', { input: { body: first.replace('11 September', '2 September') } })
    expect(opened().at(-1)!.openPoints).not.toContain('No words about anybody being hurt or not hurt were found. Please look in the notice')
  })
})

describe('the claim file', () => {
  it('is opened as not yet reviewed when nobody answers, after the team lead was named', async () => {
    const r = await run('4', { input: { body: notices.cases.find((c) => c.name.startsWith('4 '))!.input.body.replace('12 September', '10 September') } })
    await pass(4 * HOUR + 1000)
    expect(await review(r.runId)).toMatchObject({ alsoWith: 'the team lead' })
    await pass(4 * HOUR + 1000)
    expect((await view(r.runId)).run.status).toBe('finished')
    const file = opened().at(-1)!
    expect(file).toMatchObject({ status: 'not yet reviewed', reviewedBy: [], lossDate: '2026-09-10' })
    expect(file.openPoints.join(' ')).toContain('Somebody may be hurt')
  })

  it('is opened without a policy number too, when the handler has none', async () => {
    const before = opened().length
    const r = await run('8', { answers: [{ decision: 'approved', by: 'claims handler' }] })
    expect((await boxes(r.runId)).slice(-3)).toEqual(['known', 'file', 'open'])
    expect(opened()).toHaveLength(before + 1)
    expect(opened().at(-1)).toMatchObject({ policyNumber: '', status: 'reviewed' })
  })

  it('says that a number a person filled in was not looked up', async () => {
    await run('8', { input: { date: '2026-09-20T09:10:00.000Z' } })
    expect(opened().at(-1)!.openPoints).toContain('The policy number was filled in by a person and has not been looked up')
  })

  it('compares the policy again with a day that the handler corrected', async () => {
    await run('3', { answers: [{ decision: 'approved', by: 'claims handler', changes: { lossDate: '2026-09-12' } }] })
    const file = opened().at(-1)!
    expect(file).toMatchObject({ lossDate: '2026-09-12', status: 'reviewed', lossDay: 'Saturday 12 September 2026 was filled in by a person. Before: "11 September 2026" in the email' })
    expect(file.policy).toEqual(['KM-M-20688 is a motor policy of Joel Brandt, from Saturday 12 September 2026 to Saturday 11 September 2027', 'The policy was in force on the day of the loss', 'The name in the notice is the name on the policy'])
    expect(file.openPoints).toContain('The day of the loss was changed by a person, and the policy was compared again with the new day')
  })

  it('never keeps a sentence about the old day beside a new one', async () => {
    const page = { policyNumber: 'KM-M-20688', lossDate: '2026-09-11', lossDay: '"11 September 2026" in the email', kind: 'motor', place: '', whatHappened: '', reportedBy: '', from: '', hurt: [], customerSays: [], details: {}, stillNeeded: [], openPoints: [], files: [], sources: {},
      policy: ['KM-M-20688 is a motor policy of Joel Brandt, from Saturday 12 September 2026 to Saturday 11 September 2027', 'The day of the loss is 1 day before the policy began', 'The name in the notice is the name on the policy'] }
    const policy = { known: true, inForce: false, fitsKind: true, sameName: true, facts: page.policy, reasons: [], starts: '2026-09-12', ends: '2027-09-11' }
    const file = async (changes: object, more: object = {}) => (await claimFile.run({ input: { page: { ...page, ...changes }, lookedUp: 'KM-M-20688', day: '2026-09-11', dayWords: page.lossDay, policy, reasons: [], desk: 'approved', deskBy: 'claims handler', ...more }, config: {}, ctx: {} as never } as never) as { claim: Record<string, any> }).claim

    // nothing changed: the file is what the handler saw
    expect(await file({})).toMatchObject({ policy: page.policy, lossDay: page.lossDay, openPoints: [] })
    // a new day that is outside the policy too: the new sentence, and an open point, because nobody was asked about it
    const late = await file({ lossDate: '2027-09-14' })
    expect(late.policy[1]).toBe('The day of the loss is 3 days after the policy ended')
    expect(late.openPoints).toEqual(['The day of the loss was changed by a person, and the policy was compared again with the new day', 'The day of the loss is 3 days after the policy ended. Nobody was asked about this, because it came up after the day was changed'])
    // words that are no day, a policy that is not known here, or another number: no sentence about any day stays
    for (const [changes, more] of [[{ lossDate: 'early in September' }, {}], [{ lossDate: '' }, {}], [{ lossDate: '2026-09-12' }, { policy: null }], [{ lossDate: '2026-09-12', policyNumber: 'KM-M-20417' }, {}]] as const) {
      const f = await file(changes, more)
      expect(f.policy.join(' '), JSON.stringify(changes)).not.toMatch(/day of the loss/)
      expect(f.openPoints, JSON.stringify(changes)).toContain('The day of the loss was changed by a person, and the policy was not compared with the new day')
      expect(f.lossDay).toMatch(/^("early in September" was filled in by a person|A person took the day out|Saturday 12 September 2026 was filled in by a person)\. Before: "11 September 2026" in the email$/)
    }
    expect((await file({ lossDate: '2026-09-12', policyNumber: 'KM-M-20417' })).openPoints).toContain('What is written about the policy is for KM-M-20688, the number that was looked up')
    // a person who wrote their own words about the day keeps them
    expect((await file({ lossDate: '2026-09-12', lossDay: 'Joel said so on the phone' })).lossDay).toBe('Joel said so on the phone')
  })

  it('holds facts and where they come from, and no opinion', async () => {
    await run('1', { input: { body: notices.cases[0]!.input.body.replace('11 September', '3 September') } })
    const file = opened().at(-1)!
    expect(Object.keys(file).sort()).toEqual(['customerSays', 'details', 'files', 'from', 'hurt', 'kind', 'lossDate', 'lossDay', 'openPoints', 'place', 'policy', 'policyNumber', 'reportedBy', 'reviewedBy', 'sources', 'status', 'stillNeeded', 'whatHappened'])
    expect(file.sources.lossDay).toBe('3 September 2026')
    expect(file.details).toEqual({ plate: 'TB 4417 K', otherDriver: 'Osric Dale', whereIsTheVehicle: 'at the Ley Garage' })
    expect(JSON.stringify(file)).not.toMatch(/fraud|score|suspicious|refuse|accepted/i)
  })

  it('is opened once, also when the run is worked on again', async () => {
    const r = await run('1', { input: { body: notices.cases[0]!.input.body.replace('11 September', '4 September') } })
    const before = opened().length
    await p.engine.process(T, r.runId)
    await p.worker.drain()
    expect(opened()).toHaveLength(before)
  })
})

describe('mail from a real mailbox', () => {
  const come = async (o: Partial<RawEmail>) => {
    const box = new FakeMailbox()
    box.deliver({ messageId: `<box-${++n}@post.example>`, from: 'noor.halvard@post.example', to: 'claims@keelmark.example', subject: 'Water, KM-H-30552', body: 'Hello,\n\nlast Friday a pipe burst in the hall.\n\nKind regards\nNoor Halvard', ...o })
    await p.services.ingress.pollMailbox(T, 'claim-notices', box)
    await p.worker.drain()
    return (await p.root.forTenant(T).query('select id from runs where workflow = $1 order by created_at desc limit 1', ['claim-first-notice']))[0]!.id as string
  }
  const facts = async (id: string) => (await view(id)).nodes.find((x) => x.nodeId === 'facts')!.output as any

  it('brings its date along, so "last Friday" can be worked out', async () => {
    expect(await facts(await come({ date: '2026-09-21T09:00:00.000Z' }))).toMatchObject({ lossDate: '2026-09-18' })
  })
  it('without a date the day stays open and a person is asked', async () => {
    const id = await come({})
    expect(await facts(id)).toMatchObject({ lossDate: '' })
    expect((await boxes(id)).at(-1)).toBe('desk')
  })
})

describe('the day of the loss', () => {
  const monday = '2026-09-14'
  const facts = async (text: string, words: string) =>
    (await claimFacts.run({ input: { notice: { fields: { lossDay: words, whatHappened: 'a van ran into my car' }, missing: [], quotes: { lossDay: words } }, text, kind: 'motor', date: '2026-09-14T08:12:00.000Z' }, config: { timezone: 'Europe/London' }, ctx: {} as never } as never)) as Facts

  it('is not taken as certain when the reader quotes only the date and the customer wrote that they are not sure', async () => {
    const r = await run('1', { input: { body: first.replace('On 11 September 2026', 'Around 20 July 2026, I am not sure of the day,') } })
    const f = (await view(r.runId)).nodes.find((x) => x.nodeId === 'facts')!.output as Facts
    expect(f).toMatchObject({ lossDate: '', lossDay: '"20 July 2026" comes after "around" in the email, so it can mean more than one day' })
    expect((await boxes(r.runId)).at(-1)).toBe('desk')
    expect((await review(r.runId)).question).toContain('The day is not certain: "20 July 2026" comes after "around"')
  })

  it('looks at the words around the quoted date, in the same sentence only', async () => {
    expect(unsureAround('20 July 2026', 'Around 20 July 2026 a van ran into my car.')).toEqual({ before: 'around' })
    expect(unsureAround('11 September', 'It was on or about\n11 September.')).toEqual({ before: 'about' })
    expect(unsureAround('Friday', 'I think it was Friday.')).toEqual({ before: 'i think' })
    expect(unsureAround('11 September 2026', 'It was the 10 or 11 September 2026.')).toEqual({ before: 'or' })
    expect(unsureAround('20 July 2026', 'It was 20 July 2026, but I am not sure of the day.')).toEqual({ sentence: 'It was 20 July 2026, but I am not sure of the day.' })
    // the subject comes first in the text, and the doubt can stand where the date is written a second time
    expect(unsureAround('11 September 2026', 'Accident 11 September 2026\n\nHello,\n\nit was around 11 September 2026.')).toEqual({ before: 'around' })
    for (const text of [first, 'I am not sure about the garage. On 11 September 2026 a van ran into my car. I think the driver was in a hurry.', 'My car or the van was parked badly on 11 September 2026.', 'Hello,\n\non 11 September 2026 a question about my car came up.']) expect(unsureAround('11 September 2026', text), text).toBeUndefined()

    // a doubt somewhere in the sentence keeps the day and asks a person. A doubt right before the date leaves the day open
    const kept = await facts('It happened on 20 July 2026, though I cannot remember it well.', '20 July 2026')
    expect(kept).toMatchObject({ lossDate: '2026-07-20', reasons: ['The customer may not be sure of the day: "It happened on 20 July 2026, though I cannot remember it well."'] })
    expect(await facts('It happened around 20 July 2026.', '20 July 2026')).toMatchObject({ lossDate: '', reasonCount: 1 })
    expect(await facts('On 20 July 2026 a van ran into my car. Nobody was hurt.', '20 July 2026')).toMatchObject({ lossDate: '2026-07-20', reasons: [] })
  })

  it('is worked out where only one day can be meant', () => {
    const days: [string, string][] = [
      ['11 September 2026', '2026-09-11'], ['September 11th, 2026', '2026-09-11'], ['2026-09-11', '2026-09-11'], ['11.09.2026', '2026-09-11'], ['25/08/2026', '2026-08-25'],
      ['on 11 September', '2026-09-11'], ['28 December', '2025-12-28'], ['yesterday', '2026-09-13'], ['the day before yesterday', '2026-09-12'], ['this morning', '2026-09-14'],
      ['two days ago', '2026-09-12'], ['a week ago', '2026-09-07'], ['last Friday', '2026-09-11'], ['on Saturday', '2026-09-12'], ['Friday 11 September 2026', '2026-09-11'],
    ]
    for (const [words, date] of days) expect(dayFrom(words, monday), words).toMatchObject({ date })
  })
  it('stays open where it could be two days, or none', () => {
    for (const words of ['03/09/2026', 'last night', 'on Monday', 'a while ago', 'Saturday 11 September 2026', '31 September 2026', '20 September 2026', '10 or 11 September 2026', 'between 9 September 2026 and 11 September 2026']) expect(dayFrom(words, monday), words).toHaveProperty('why')
    // on a Thursday "last Tuesday" is two or nine days ago
    expect(dayFrom('last Tuesday', '2026-09-17')).toHaveProperty('why')
    expect(dayFrom('last Friday')).toHaveProperty('why')
  })
})
