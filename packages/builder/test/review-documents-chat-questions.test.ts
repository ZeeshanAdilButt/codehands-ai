import { describe, expect, it } from 'vitest'
import { ScriptedProvider } from '@ap/ai-providers'
import { createRegistry } from '@ap/components'
import { catalogOf, newInterview, takeTurn, type InterviewState } from '../src/index.ts'

/**
 * Review of section 10: what the interview asks a person who wants no chat.
 *
 * The design says the builder decides by itself and never asks the owner whether they want a chatbot, a chat assistant
 * or a collection of documents. Code drops such a question by its words. These tests send what a model that breaks the
 * rule would send and read what reaches the owner. Every model here is scripted.
 */
const catalog = catalogOf(createRegistry())
const at = () => new Date('2026-01-01T00:00:00Z')
const fresh = () => newInterview({ id: 'q1', client: 'Review', now: at })
const turn = (text: string, reply: object, from: InterviewState = fresh()) => takeTurn(from, { text }, { provider: new ScriptedProvider([reply]), catalog, now: at })
const asked = (s: InterviewState) => s.questions.filter((q) => q.status === 'open').map((q) => q.text)

const INVOICES = {
  name: 'invoice-matching', title: 'Invoice matching', summary: 'Matches invoices to purchase orders.',
  trigger: { kind: 'email', description: 'An invoice arrives by email' },
  steps: [{ id: 'match_po', label: 'Match the purchase order', kind: 'code', purpose: 'Finds the purchase order and compares the totals.' }],
  needs: { documents: false, assistant: false, api: false, why: 'An invoice comes in and ends in a posting. Nothing is looked up in texts, and nobody asks a question.' },
}
const CLAIMS = {
  name: 'claim-check', title: 'Claim check', summary: 'Checks a claim against the policy wordings.',
  trigger: { kind: 'email', description: 'A claim arrives by email' },
  steps: [{ id: 'find_rules', label: 'Find the rules', kind: 'code', use: 'code/search-knowledge', purpose: 'Looks up the policy wordings.', config: { base: 'policy-wordings' }, inputs: { question: '$.trigger.subject' } }],
  needs: { documents: true, assistant: false, api: false, why: 'The decision rests on the policy wordings. Nobody asks in a chat: a claim comes in by email and ends in a decision.' },
  knowledge: [{ name: 'policy-wordings', title: 'Policy wordings', why: 'A claim is decided by what its wording says.', audience: 'staff' }],
}
const KEPT = { topic: 'systems', text: 'Which system holds the purchase orders?' }

describe('the builder decided: documents yes, chat assistant no', () => {
  it('the owner is still not asked whether they want a chatbot', async () => {
    const s = await turn('Claims come in by email and are checked against our policy wordings.', {
      say: 'A claim is held against your policy wordings.', spec_patch: CLAIMS,
      questions: [{ topic: 'systems', text: 'Would you also like a chatbot for your customers?' }, { topic: 'systems', text: 'Where do the policy wordings live today?' }],
    })
    expect(s.spec.needs).toMatchObject({ documents: true, assistant: false })
    expect(asked(s)).toEqual(['Where do the policy wordings live today?'])
  })
})

describe('the builder decided: neither', () => {
  const ask = async (text: string) => asked(await turn('Invoices come in by email and are matched to purchase orders.', { say: 'Each invoice is matched to its purchase order.', spec_patch: INVOICES, questions: [{ topic: 'systems', text }, KEPT] }))

  it('drops the question the builder itself tests', async () => {
    expect(await ask('Would you also like a chatbot for your suppliers?')).toEqual([KEPT.text])
  })

  it('drops the same question about an assistant customers can chat with', async () => {
    expect(await ask('Should your customers be able to chat with an assistant on your website?')).toEqual([KEPT.text])
  })

  it('drops the same question about knowledge bases, in the plural', async () => {
    expect(await ask('Do you want one of our knowledge bases set up for your invoices?')).toEqual([KEPT.text])
  })

  it('drops the same question about a library of documents', async () => {
    expect(await ask('Would a searchable library of your documents help your team here?')).toEqual([KEPT.text])
  })

  it('does not put the question to the owner in the message itself', async () => {
    const s = await turn('Invoices come in by email and are matched to purchase orders.', { say: 'Each invoice is matched to its purchase order. Would you also like a chatbot for your suppliers?', spec_patch: INVOICES })
    expect(s.messages.at(-1)!.text).not.toMatch(/would you also like a chatbot/i)
  })
})

describe('a process that is about the chatbot the owner already has', () => {
  it('may ask the owner about that chatbot: the question is not whether they want one', async () => {
    const fair = 'Your customers write to the chatbot on your site today. Which system keeps its transcripts?'
    const s = await turn('Every evening we read the transcripts of our site chatbot and file the complaints.', {
      say: 'The transcripts are read every evening and complaints are filed.',
      spec_patch: { ...INVOICES, name: 'complaint-filing', title: 'Complaint filing', summary: 'Files complaints from chat transcripts.', trigger: { kind: 'schedule', description: 'Every evening' }, needs: { documents: false, assistant: false, api: false, why: 'The transcripts are read on a schedule and end in a filing. Nobody asks this system a question.' } },
      questions: [{ topic: 'systems', text: fair }],
    })
    expect(asked(s)).toEqual([fair])
  })
})
