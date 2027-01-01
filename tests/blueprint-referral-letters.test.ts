import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { FakeMailbox } from '@ap/adapters'
import { parseWorkflowYaml } from '@ap/core'
import { platformFor, runBlueprintCase, seedBlueprint, type CaseResult, type Platform } from '@ap/control-api'
import type { RawEmail } from '@ap/ports'
import letters from '../blueprints/referral-letters/index.ts'
import { namesPatient, people } from '../blueprints/referral-letters/components/schemas.ts'

const T = 'demo'
const HOUR = 3_600_000
let p: Platform
let fakes: Record<string, any>
let now = Date.now()
let n = 0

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
  p = await platformFor(letters, { clock: { now: () => new Date(now) } })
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
    expect((await review(r.runId)).question).toContain('a note by hand may be missing')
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
    expect(namesPatient('Please send page 2 of 3 of FR-2207', ['Ada Page'], ['1961-05-03'])).toBe(false)
  })
})
