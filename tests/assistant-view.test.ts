import { describe, expect, it } from 'vitest'
import { AssistantSettingsSchema } from '@ap/components'
import type { AssistantSettings, ConversationTurn } from '@ap/ports'
import { historyOf, missesInARow, personWords, stepFor, viewFor, withoutMarks } from '@ap/services'

/** What leaves the server of a turn, for each audience and each value of `show`. No database: the views are pure. */
const settings = (show: Partial<AssistantSettings['show']> = {}): AssistantSettings => AssistantSettingsSchema.parse({ show })

const answered: ConversationTurn = {
  id: 'turn_a', conversation: 'conv_1', n: 2, role: 'assistant', status: 'done', at: '2027-01-01T10:00:00.000Z', runId: 'run_secret1',
  text: 'A card fee is refunded in 5 days [1]. A loan fee takes 9 days [3].',
  cost: { usd: 0.012, tokensIn: 800, tokensOut: 60 },
  reply: {
    answer: 'A card fee is refunded in 5 days [1]. A loan fee takes 9 days [3].', found: true, question: 'How long do refunds of fees take, rewritten?', cites: [1, 3], handover: null,
    sources: [
      { n: 1, id: 'psg-card-7', base: 'help-base', document: 'doc-card-9', title: 'Card fees', heading: 'Refunds', page: 2, text: 'The refund of a card fee takes 5 days.', match: 0.83, by: ['keyword', 'meaning'], link: 'https://help.example/card' },
      { n: 2, id: 'psg-pay-1', base: 'help-base', document: 'doc-pay-2', title: 'Salary advances', page: 1, text: 'A salary advance is never refunded.', match: 0.41, by: ['fuzzy'] },
      { n: 3, id: 'psg-loan-4', base: 'help-base', document: 'doc-loan-5', title: 'Loan fees', page: 4, text: 'The refund of a loan fee takes 9 days.', match: 0.77, by: ['keyword'] },
    ],
    steps: [
      { kind: 'rewrite', name: 'follow-up', detail: 'How long do refunds of fees take, rewritten?' },
      { kind: 'search', name: 'help-base', detail: 'keyword, meaning: psg-card-7, psg-pay-1, psg-loan-4', found: 3 },
      { kind: 'model', name: 'answer', detail: 'A card fee is refunded in 5 days [1]. A loan fee takes 9 days [3].' },
    ],
  },
}
const handed: ConversationTurn = {
  id: 'turn_h', conversation: 'conv_1', n: 4, role: 'assistant', status: 'done', at: '2027-01-01T10:01:00.000Z', runId: 'run_secret2', handover: 'open',
  text: 'A person will answer here.',
  reply: { ...answered.reply!, answer: 'A person will answer here.', cites: [], handover: { rule: 'topic', reason: 'the question is about "complaints"' } },
}
const asked: ConversationTurn = { id: 'turn_q', conversation: 'conv_1', n: 1, role: 'customer', status: 'done', at: '2027-01-01T09:59:00.000Z', text: 'What does [1] mean on my bill?', by: 'ana@client.example' }
const person: ConversationTurn = { id: 'turn_p', conversation: 'conv_1', n: 5, role: 'person', status: 'done', at: '2027-01-01T11:00:00.000Z', text: 'This is Ana. I have refunded the fee.', runId: 'run_secret2', by: 'ana@client.example' }
const pending: ConversationTurn = { id: 'turn_w', conversation: 'conv_1', n: 6, role: 'assistant', status: 'pending', at: '2027-01-01T11:01:00.000Z', text: '', runId: 'run_secret3' }
const failed: ConversationTurn = { id: 'turn_f', conversation: 'conv_1', n: 7, role: 'assistant', status: 'failed', at: '2027-01-01T11:02:00.000Z', text: '', runId: 'run_secret4', error: 'model script is not there', reply: answered.reply, cost: { usd: 0.001, tokensIn: 10, tokensOut: 0 } }

describe('what a customer sees', () => {
  it('with `none`: the words without source marks, and nothing of the sources', () => {
    expect(viewFor(settings({ customer: 'none' }), 'customer', answered)).toEqual({
      id: 'turn_a', n: 2, role: 'assistant', text: 'A card fee is refunded in 5 days. A loan fee takes 9 days.', at: '2027-01-01T10:00:00.000Z', status: 'done', handedOver: false,
    })
  })
  it('with `titles`: the number, the title and the link of each source the answer rests on', () => {
    expect(viewFor(settings({ customer: 'titles' }), 'customer', answered)).toEqual({
      id: 'turn_a', n: 2, role: 'assistant', text: answered.text, at: '2027-01-01T10:00:00.000Z', status: 'done', handedOver: false,
      sources: [{ n: 1, title: 'Card fees', link: 'https://help.example/card' }, { n: 3, title: 'Loan fees' }],
    })
  })
  it('with `quotes`: the heading, the page and the passage as well', () => {
    expect(viewFor(settings({ customer: 'quotes' }), 'customer', answered).sources).toEqual([
      { n: 1, title: 'Card fees', link: 'https://help.example/card', heading: 'Refunds', page: 2, quote: 'The refund of a card fee takes 5 days.' },
      { n: 3, title: 'Loan fees', page: 4, quote: 'The refund of a loan fee takes 9 days.' },
    ])
  })
  it('never a source the answer does not rest on, also when the search found it', () => {
    // a turn that went to a person cites nothing, but the passages that were found are still stored with it
    for (const customer of ['titles', 'quotes'] as const) {
      expect(viewFor(settings({ customer }), 'customer', handed)).toEqual({ id: 'turn_h', n: 4, role: 'assistant', text: 'A person will answer here.', at: '2027-01-01T10:01:00.000Z', status: 'done', handedOver: true, sources: [] })
    }
    expect(JSON.stringify(viewFor(settings({ customer: 'quotes' }), 'customer', answered))).not.toContain('salary advance')
  })
  it('a word for `show` that nobody knows shows no sources', () => {
    const odd = { ...settings(), show: { customer: 'everything', admin: 'full' } } as unknown as AssistantSettings
    expect(viewFor(odd, 'customer', answered)).not.toHaveProperty('sources')
    expect(viewFor(odd, 'customer', answered).text).not.toContain('[1]')
    expect(viewFor(settings(), 'nobody' as 'customer', answered)).not.toHaveProperty('runId')
  })
  it('leaves what the customer and a person wrote as it is, with no sources and no name', () => {
    for (const customer of ['none', 'titles', 'quotes'] as const) {
      expect(viewFor(settings({ customer }), 'customer', asked)).toEqual({ id: 'turn_q', n: 1, role: 'customer', text: 'What does [1] mean on my bill?', at: asked.at, status: 'done', handedOver: false })
      expect(viewFor(settings({ customer }), 'customer', person)).toEqual({ id: 'turn_p', n: 5, role: 'person', text: 'This is Ana. I have refunded the fee.', at: person.at, status: 'done', handedOver: false })
    }
  })
  it('shows a turn that waits or failed with no words, no sources and no reason', () => {
    expect(viewFor(settings({ customer: 'quotes' }), 'customer', pending)).toEqual({ id: 'turn_w', n: 6, role: 'assistant', text: '', at: pending.at, status: 'pending', handedOver: false })
    expect(viewFor(settings({ customer: 'quotes' }), 'customer', failed)).toEqual({ id: 'turn_f', n: 7, role: 'assistant', text: '', at: failed.at, status: 'failed', handedOver: false })
  })
})

describe('what the client\'s own people see', () => {
  it('with `full`: the run, the question, the steps, the cost and the sources with their scores', () => {
    const v = viewFor(settings({ admin: 'full', customer: 'none' }), 'admin', answered)
    expect(v).toEqual({
      id: 'turn_a', n: 2, role: 'assistant', text: answered.text, at: answered.at, status: 'done', handedOver: false,
      runId: 'run_secret1', cost: { usd: 0.012, tokensIn: 800, tokensOut: 60 }, found: true, question: 'How long do refunds of fees take, rewritten?', handover: null, cites: [1, 3],
      steps: answered.reply!.steps, sources: answered.reply!.sources,
    })
  })
  it('with `none`: no sources, and the steps without what they quote', () => {
    const v = viewFor(settings({ admin: 'none' }), 'admin', answered)
    expect(v).not.toHaveProperty('sources')
    expect(v.steps).toEqual([{ kind: 'rewrite', name: 'follow-up' }, { kind: 'search', name: 'help-base', found: 3 }, { kind: 'model', name: 'answer' }])
    expect(v).toMatchObject({ runId: 'run_secret1', found: true, question: 'How long do refunds of fees take, rewritten?', cites: [1, 3], cost: { usd: 0.012 } })
    expect(JSON.stringify(v)).not.toContain('psg-')
    expect(JSON.stringify(v)).not.toContain('The refund of a card fee')
  })
  it('says why a turn went to a person, whether they have answered, who wrote a turn and why one failed', () => {
    expect(viewFor(settings(), 'admin', handed)).toMatchObject({ handedOver: true, handover: { rule: 'topic', reason: 'the question is about "complaints"' }, handoverState: 'open' })
    expect(viewFor(settings(), 'admin', person)).toEqual({ id: 'turn_p', n: 5, role: 'person', text: person.text, at: person.at, status: 'done', handedOver: false, runId: 'run_secret2', by: 'ana@client.example' })
    expect(viewFor(settings(), 'admin', failed)).toMatchObject({ status: 'failed', error: 'model script is not there', runId: 'run_secret4' })
  })
})

describe('a step for a streamed answer', () => {
  const step = answered.reply!.steps[1]!
  it('is only its kind for a customer, and has its detail only for an admin who may see everything', () => {
    expect(stepFor(settings(), 'customer', step)).toEqual({ kind: 'search' })
    expect(stepFor(settings({ admin: 'full' }), 'admin', step)).toEqual(step)
    expect(stepFor(settings({ admin: 'none' }), 'admin', step)).toEqual({ kind: 'search', name: 'help-base', found: 3 })
  })
})

describe('the small rules about turns', () => {
  const t = (role: ConversationTurn['role'], text: string, more: Partial<ConversationTurn> = {}): ConversationTurn => ({ id: `t${Math.random()}`, conversation: 'c', n: 1, role, text, status: 'done', at: asked.at, ...more })
  const miss = t('assistant', 'Not found.', { reply: { ...answered.reply!, found: false, cites: [] } })
  const hit = t('assistant', 'Found [1].', { reply: answered.reply })

  it('takes source marks out of a text', () => {
    expect(withoutMarks('It takes 5 days [1]. Or 9 [2, 3].')).toBe('It takes 5 days. Or 9.')
    expect(withoutMarks('The list [a] and the year [2027 to 2028] stay [12].')).toBe('The list [a] and the year [2027 to 2028] stay.')
  })
  it('gives the model the last turns that have words, oldest first', () => {
    const turns = [t('customer', 'one'), hit, t('assistant', '', { status: 'failed' }), t('customer', 'two'), t('assistant', '', { status: 'pending' }), t('person', 'three')]
    expect(historyOf(turns, 3)).toEqual([{ role: 'assistant', text: 'Found [1].' }, { role: 'customer', text: 'two' }, { role: 'person', text: 'three' }])
    expect(historyOf(turns, 0)).toEqual([])
    expect(historyOf(turns, 50)).toHaveLength(4)
  })
  it('counts the answers in a row that found nothing', () => {
    expect(missesInARow([])).toBe(0)
    expect(missesInARow([t('customer', 'a'), hit, t('customer', 'b'), miss, t('customer', 'c'), miss])).toBe(2)
    expect(missesInARow([miss, hit])).toBe(0)
    // a turn that failed or still waits is passed over
    expect(missesInARow([miss, t('assistant', '', { status: 'failed' }), miss, t('assistant', '', { status: 'pending' })])).toBe(2)
    // after a handover, and after the answer of a person, the count starts again
    expect(missesInARow([miss, t('assistant', 'A person will answer.', { reply: { ...miss.reply!, handover: { rule: 'misses', reason: 'x' } } }), miss])).toBe(1)
    expect(missesInARow([miss, miss, t('person', 'Hello')])).toBe(0)
  })
  it('takes the words of a person from the answer they changed, else from their comment', () => {
    expect(personWords({ decision: 'approved', changes: { answer: ' I have refunded it. ' }, comment: 'done' }, 'A person will answer here.')).toBe('I have refunded it.')
    expect(personWords({ decision: 'approved', changes: { answer: 'A person will answer here.' }, comment: 'I called them.' }, 'A person will answer here.')).toBe('I called them.')
    expect(personWords({ decision: 'rejected', comment: 'We cannot help with this.' }, 'x')).toBe('We cannot help with this.')
    expect(personWords({ decision: 'approved' }, 'x')).toBe('')
    expect(personWords(null, 'x')).toBe('')
  })
})
