import { describe, expect, it } from 'vitest'
import { checklistSchema, quoteInText } from '@ap/core'
import { readVersion, type VersionInput } from '../../../packages/quality/src/judge-version.ts'
import { readable } from '../../../packages/quality/src/judge-run.ts'
import { MARK_REASONS } from '../../../packages/quality/src/marks.ts'
import { trustThreshold } from '../../../packages/quality/src/agreement.ts'
import { REASONS, answerLook, asRead, atPlace, changedWords, claimLook, longestText, kappaWords, needsReason, peopleWords, placeWords, proofNote, placesIn, quoteSpot, reasonWords, refusedUse, runsMissing, runsNamed, shown, trustOf, type Calibration, type Version } from '../web/src/judge-words.ts'
import { READY_LISTS, emptyForm, formOf, nextId, problemsOf, versionBody, withIds } from '../web/src/judge-lists.ts'

const cal = (passes: [right: number, wrong: number], bads: [caught: number, missed: number], o: Partial<Calibration> = {}): Calibration => {
  const samples = passes[0] + passes[1] + bads[0] + bads[1]
  return {
    id: 'cal_1', version: 1, samples, agreement: samples ? (passes[0] + bads[0]) / samples : null, kappa: null, warning: false, createdAt: '2026-11-16T08:00:00.000Z',
    confusion: { pass_pass: passes[0], pass_fail: passes[1], fail_pass: bads[1], fail_fail: bads[0] }, disagreements: [], unsure: 0, coverage: 1, unread: 0, olderCriteria: false, details: null, ...o,
  }
}
const judge = (latest?: Calibration) => ({ minAgreement: 0.8, minSamples: 5, currentVersion: 1, latest })
const version = (o: Partial<Version> = {}): Version => ({
  version: 1, kind: 'checklist', prompt: '', checks: [{ id: 'q1', question: 'Is it polite?', must: true, origin: 'person' }], model: 'fake-judge', draft: false,
  settings: { text: 'output.reply', about: 'input', passages: null, as: null, otherModels: [], votes: 1, minConfidence: null },
  examples: [], createdBy: null, createdAt: '2026-11-16T08:00:00.000Z', usedBy: null, usedAt: null, ...o,
})

describe('how far to trust a judge, in words', () => {
  it('says that nothing is known before the first check', () => {
    expect(trustOf(judge())).toMatchObject({ level: 'few', word: 'Not checked yet' })
  })
  it('does not trust five runs without a mistake, and says how many more are needed', () => {
    const t = trustOf(judge(cal([2, 0], [3, 0])))
    expect(t).toMatchObject({ level: 'few', word: 'Too few marks', says: 'It agreed with people on 5 of 5 marked runs.' })
    expect(t.next).toContain('at least 6 more marked runs')
  })
  it('uses the same bound as the server', () => {
    for (const need of [0.7, 0.8, 0.9]) for (const wrong of [0, 1, 2, 4]) for (const n of [5, 11, 18, 22, 38, 60]) {
      const items = Array.from({ length: n }, (_, i) => ({ confidence: 1, right: i >= wrong }))
      expect(shown(wrong, n, need), `${wrong} wrong of ${n} for ${need}`).toBe(trustThreshold(items, need).from !== null)
    }
    expect(runsMissing(0, 0, { minAgreement: 0.8, minSamples: 5 })).toBe(11)
    expect(runsMissing(1, 1, { minAgreement: 0.8, minSamples: 5 })).toBe(17)
  })
  it('trusts it when the marks show it, good and bad ones', () => {
    expect(trustOf(judge(cal([8, 0], [4, 0])))).toMatchObject({ level: 'yes', word: 'Agrees with people', says: 'It agreed with people on 12 of 12 marked runs.' })
  })
  it('asks for bad runs when there are hardly any', () => {
    expect(trustOf(judge(cal([20, 0], [0, 0])))).toMatchObject({ level: 'few', word: 'Too few bad runs' })
    expect(trustOf(judge(cal([20, 0], [1, 0]))).says).toContain('Only one of them is bad.')
  })
  it('warns when it agrees too little, and when it only looks good because most runs are good', () => {
    expect(trustOf(judge(cal([6, 3], [2, 3], { warning: true })))).toMatchObject({ level: 'no', word: 'Do not rely on it' })
    const t = trustOf(judge(cal([40, 0], [1, 3])))
    expect(t).toMatchObject({ level: 'no', word: 'Misses bad work' })
    expect(t.says).toContain('caught only 1 of 4 bad runs')
  })
  it('does not take the numbers of an earlier version for the one in use', () => {
    expect(trustOf({ ...judge(cal([20, 0], [5, 0], { olderCriteria: true })), currentVersion: 2 })).toMatchObject({ level: 'few', word: 'Check it again' })
  })
  it('says how many runs it was not sure about, and does not call that agreement when it decided few of them', () => {
    const t = trustOf(judge(cal([10, 0], [4, 0], { unsure: 200, coverage: 14 / 214 })))
    expect(t).toMatchObject({ level: 'few', word: 'Decides too few runs', says: 'It agreed with people on 14 of the 14 marked runs it decided. It was not sure about 200 more.' })
    expect(t.next).toContain('fewer than half')
    // most are decided: the unsure ones are still in the sentence
    expect(trustOf(judge(cal([8, 0], [4, 0], { unsure: 2, coverage: 12 / 14 })))).toMatchObject({ level: 'yes', word: 'Agrees with people', says: 'It agreed with people on 12 of the 12 marked runs it decided. It was not sure about 2 more.' })
    expect(trustOf(judge(cal([8, 0], [4, 0], { unsure: 1, coverage: 12 / 13 }))).says).toContain('It was not sure about one more.')
  })
  it('does not say that no marked run is bad when it was not sure about the bad ones', () => {
    const details = { unsureRuns: Array.from({ length: 9 }, (_, i) => ({ runId: `run_${i}`, human: 'fail' as const, reason: null })), unreadRuns: [], examplesLeftOut: 0, askWhy: 0, questions: [], people: { alpha: null, people: 1, sharedRuns: 0, sameMark: 0, cannotTell: 0, note: '' }, trust: null }
    const t = trustOf(judge(cal([14, 0], [0, 0], { unsure: 9, coverage: 14 / 23, details })))
    expect(t).toMatchObject({ level: 'few', word: 'Too few bad runs' })
    expect(t.says).toBe('It agreed with people on 14 of the 14 marked runs it decided. It was not sure about 9 more. None of the runs it decided is bad: people marked 9 bad runs, and it was not sure about any of them.')
    expect(t.next).toContain('not sure about')
    // one bad run decided, one left open
    const one = trustOf(judge(cal([14, 0], [1, 0], { unsure: 1, coverage: 15 / 16, details: { ...details, unsureRuns: details.unsureRuns.slice(0, 1) } })))
    expect(one.says).toContain('Only one of the runs it decided is bad, and it was not sure about one more bad run.')
  })
  it('gives no number with luck taken out when all marks and all verdicts are of one kind', () => {
    expect(kappaWords(cal([12, 0], [0, 0], { kappa: null }))).toBeUndefined()
    // a check that was stored before the number was left out in that case
    expect(kappaWords(cal([12, 0], [0, 0], { kappa: 1 }))).toBeUndefined()
    expect(kappaWords(cal([0, 0], [7, 0], { kappa: 1 }))).toBeUndefined()
    expect(kappaWords(cal([8, 0], [4, 0], { kappa: 1 }))).toBe('With luck taken out (kappa) its agreement is 1.00. 1 is perfect, 0 is guessing.')
    expect(kappaWords(cal([8, 1], [3, 1], { kappa: 0.64 }))).toContain('is 0.64.')
  })
  it('handles a check in which nothing was decided', () => {
    expect(trustOf(judge(cal([0, 0], [0, 0], { unsure: 4 }))).says).toBe('It could not decide on any of 4 marked runs.')
    expect(trustOf(judge(cal([0, 0], [0, 0]))).word).toBe('No marked runs')
  })
})

describe('how well people agree, in words', () => {
  const p = (o: object) => ({ alpha: null, people: 2, sharedRuns: 0, sameMark: 0, cannotTell: 0, note: '', ...o })
  it('says what is not known', () => {
    expect(peopleWords(p({ people: 0 })).says).toBe('There are no marks to compare yet.')
    expect(peopleWords(p({ people: 1 })).says).toContain('One person')
    expect(peopleWords(p({})).says).toContain('never the same one')
    expect(peopleWords(p({ sharedRuns: 2, sameMark: 2, alpha: 1 })).says).toContain('too few to say much')
  })
  it('asks people to talk first when they disagree', () => {
    expect(peopleWords(p({ sharedRuns: 10, sameMark: 6, alpha: 0.2 }))).toMatchObject({ low: true })
    expect(peopleWords(p({ sharedRuns: 10, sameMark: 9, alpha: 0.8 }))).toEqual({ says: '2 people gave the same mark on 9 of 10 runs that two or more of them marked.' })
  })
  it('offers the reasons the server takes', () => expect([...REASONS]).toEqual([...MARK_REASONS]))
})

describe('the answers of a judge', () => {
  const a = { id: 'q1', answer: 'yes' as const, quote: 'x', reason: '', proof: 'found' as const }
  it('gives every answer a word and an icon, and colour only to trouble', () => {
    expect(answerLook(a, true)).toEqual({ word: 'Yes', icon: 'checkCircle' })
    expect(answerLook({ ...a, answer: 'no' }, true)).toMatchObject({ word: 'No', tone: 'bad' })
    expect(answerLook({ ...a, answer: 'no' }, false)).toMatchObject({ word: 'No, a warning', tone: 'warn' })
    expect(answerLook({ ...a, answer: 'cannot tell' }, true).word).toBe('Not sure')
  })
  it('does not count an answer whose quote is not in the text', () => expect(answerLook({ ...a, proof: 'not in the text' }, true).word).toBe('Not sure'))
  it('says when a yes rests on no words of the text, and when that is why it does not count', () => {
    expect(proofNote(a)).toBeUndefined()
    expect(proofNote({ ...a, quote: '', proof: 'none' })).toBe('It quoted no words of the text for this yes, so nothing shows it.')
    expect(proofNote({ ...a, answer: 'no', quote: '', proof: 'none' })).toBeUndefined()
    expect(proofNote({ ...a, proof: 'not in the text' })).toBe('These words are not in the text, so the answer does not count.')
    // the server stores what the answer counts as
    const bare = { ...a, answer: 'cannot tell' as const, quote: '', proof: 'not shown' as const }
    expect(answerLook(bare, true).word).toBe('Not sure')
    expect(proofNote(bare)).toBe('It said yes without words of the text that show it, and this question needs them, so the answer does not count.')
  })
  it('says what the sources say of a claim', () => {
    const c = { id: 'c1', claim: '', from: '', answer: 'supported' as const, passage: '', quote: '', reason: '', proof: 'found' as const, supported: true }
    expect(claimLook(c).word).toBe('In the sources')
    expect(claimLook({ ...c, supported: false, proof: 'not in the passage' }).word).toBe('Not sure')
    expect(claimLook({ ...c, supported: false, answer: 'not mentioned', proof: 'none' }).word).toBe('Not in the sources')
    expect(proofNote({ ...c, supported: false, proof: 'not in the passage' })).toBe('These words are not in the source, so the answer does not count.')
    expect(proofNote(c)).toBeUndefined()
  })
})

describe('the text a judge reads', () => {
  const output = { to: 'marta@example.com', reply: 'Hello Marta,\n\nIt\u2019s on its way.', parts: [{ note: 'a' }, 'b'], about: { title: 'Order' }, none: null }
  it('is shown as the judge was given it', () => {
    for (const v of [output, 'plain', 4, null, [1, { a: true }]]) expect(asRead(v)).toBe(readable(v))
  })
  it('offers the parts of an output as places, the longest text first', () => {
    expect(placesIn(output, 'output').map((p) => [p.place, p.label])).toEqual([['output', 'All of it'], ['output.to', 'To'], ['output.reply', 'Reply'], ['output.parts', 'Parts'], ['output.about', 'About'], ['output.about.title', 'About, title']])
    expect(longestText(output)).toBe('output.reply')
    expect(longestText('a text')).toBe('output')
    expect(atPlace({ input: null, output }, 'output.parts[0].note')).toBe('a')
    expect(atPlace({ input: null, output }, 'nodes.find.passages')).toBeUndefined()
    expect([placeWords('output'), placeWords('output.replyText'), placeWords('nodes.find.passages')]).toEqual(['', 'reply text', 'passages of the step find'])
  })
  it('finds the quoted words where the server finds them', () => {
    const text = output.reply
    for (const q of ["It's on its way", 'Hello Marta, It\u2019s', '"on its way."', 'way', 'wa', 'not there', '', '...', 'a (b) [c] - d/e']) {
      const spot = quoteSpot(text, q)
      expect(!!spot, q).toBe(quoteInText(q, text))
    }
    expect(text.slice(...quoteSpot(text, 'Hello Marta, It')! as [number, number])).toBe('Hello Marta,\n\nIt')
    expect(quoteSpot('Costs (a) - b/c', '(a) - b/c')).toEqual([6, 15])
  })
})

describe('ready checklists and what the form sends', () => {
  it('has lists the server takes, with something that can fail', () => {
    expect(READY_LISTS.map((l) => l.name)).toEqual(['Lesson', 'Customer reply', 'Report', 'Summary'])
    for (const l of READY_LISTS) expect(checklistSchema.safeParse(withIds(l.checks)).success, l.name).toBe(true)
  })
  it('sends a version the server reads back the same', () => {
    const f = { ...emptyForm(READY_LISTS[1]), model: 'fake-judge', text: 'output.reply', as: 'a new customer', votes: 3 }
    const read = readVersion(versionBody(f) as VersionInput, 'other')
    expect(read).toMatchObject({ kind: 'checklist', model: 'fake-judge', settings: { text: 'output.reply', about: 'input', as: 'a new customer', votes: 3 } })
    expect(read.checks.map((c) => c.question)).toEqual(READY_LISTS[1]!.checks.map((c) => c.question))
  })
  it('keeps a question that needs a quote as it was made', () => {
    const f = { ...emptyForm(), model: 'fake-judge', checks: [{ id: 'q1', question: 'Does it name the fee?', must: true, needsQuote: true }, { id: 'q2', question: 'Is it polite?', must: true }] }
    expect(readVersion(versionBody(f) as VersionInput, 'other').checks).toEqual([{ id: 'q1', question: 'Does it name the fee?', must: true, needsQuote: true, origin: 'person' }, { id: 'q2', question: 'Is it polite?', must: true, origin: 'person' }])
  })
  it('takes over what the form does not show, and leaves empty questions out', () => {
    const was = version({ checks: [{ id: 'q1', question: 'Is it polite?', must: true, origin: 'model' }, { id: 'q2', question: 'Is it short?', must: false, origin: 'model' }], settings: { ...version().settings, otherModels: ['fake-two'], votes: 4, minConfidence: 0.75 } })
    const f = formOf(was)
    f.votes = 1
    f.checks[1]!.question = 'Is it short enough?'
    f.checks.push({ id: nextId(f.checks.map((c) => c.id)), question: '  ', must: true })
    expect(versionBody(f, was)).toEqual({
      model: 'fake-judge', votes: 2, otherModels: ['fake-two'], minConfidence: 0.75, text: 'output.reply', about: 'input',
      checks: [{ id: 'q1', question: 'Is it polite?', must: true, origin: 'model' }, { id: 'q2', question: 'Is it short enough?', must: false, origin: 'person' }],
    })
  })
  it('never uses an id again', () => expect(nextId(['q1', 'q3', 'tone'])).toBe('q2'))
  it('says what is missing', () => {
    expect(problemsOf(emptyForm())).toEqual({ model: 'Pick the model that answers the questions.', checks: 'Write at least one question.' })
    expect(problemsOf({ ...emptyForm(READY_LISTS[0]), model: 'm', checks: [{ id: 'q1', question: 'Is it short?', must: false }] }).checks).toContain('must be met')
    expect(problemsOf({ ...emptyForm(), kind: 'plain', model: 'm', prompt: 'Is it good?' }).prompt).toContain('{{output}}')
    expect(problemsOf({ ...emptyForm(READY_LISTS[0]), model: 'm' })).toEqual({})
  })
})

describe('versions in words', () => {
  it('says what a version changed', () => {
    const was = version()
    expect(changedWords(undefined, was)).toBe('1 question')
    expect(changedWords(was, version({ checks: [{ id: 'q1', question: 'Is it friendly?', must: false }, { id: 'q2', question: 'Is it short?', must: true }], settings: { ...was.settings, votes: 3 } })))
      .toBe('1 question added, 1 question reworded, 1 question counts differently, asks 3 times')
    expect(changedWords(was, version())).toBe('Nothing changed')
  })
  it('puts the reason above the answers only when no answer explains it', () => {
    const a = { id: 'q1', answer: 'yes' as const, quote: '', reason: '', proof: 'none' as const }
    const g = { verdict: 'unsure' as const, decidedBy: ['q1'], answers: [a] }
    expect(needsReason({ ...g, answers: null }), 'a judge with one question').toBe(true)
    expect(needsReason(g), 'split votes: the answer itself looks clear').toBe(true)
    expect(needsReason({ ...g, answers: [{ ...a, answer: 'cannot tell' }] })).toBe(false)
    expect(needsReason({ ...g, answers: [a, { ...a, id: 'q2', answer: 'cannot tell' }] }), 'a question that did not decide').toBe(true)
    expect(needsReason({ ...g, verdict: 'fail', answers: [{ ...a, answer: 'no' }] })).toBe(false)
  })
  it('writes the answers in a reason like the ones in the list', () => expect(reasonWords('Is it short? no. It is long. Is it kind? cannot tell.')).toBe('Is it short? No. It is long. Is it kind? Not sure.'))
  it('finds the runs a refusal names', () => expect(runsNamed('question "q2", the only one that caught run_ab12, run_cd34. Nothing shows that it still fails run_ab12')).toEqual(['run_ab12', 'run_cd34']))
  it('tells a question that lost its catch from one that was never tried on a bad run', () => {
    const lost = 'version 2 no longer has questions "aa" and "bb", the only ones that caught run_ab12. Nothing shows that it still fails that run. Compare the versions, or give a reason to use it anyway.'
    const untried = 'version 3 no longer has question "bb", which no version was tried with on the one marked bad run, so nothing shows what it catches. Check the judge against the marks first, or give a reason to use it anyway.'
    expect(refusedUse(lost)).toEqual({ runs: ['run_ab12'], untried: false })
    expect(refusedUse(untried)).toEqual({ runs: [], untried: true })
    expect(refusedUse('judge j1 is being changed by somebody else')).toBeUndefined()
  })
})
