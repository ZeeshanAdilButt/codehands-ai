import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { createPlatform, type Platform } from '@ap/control-api'
import type { ModelProvider, ModelRequest } from '@ap/ports'
import { viewFor } from '@ap/services'
import { T } from './helpers.ts'

/**
 * An assistant and the collections of documents it reads, on a real platform: which collections it may be saved with,
 * a collection of one customer that is read in that customer's conversations only, and the link of a document on its
 * way from the document to what a customer is shown. Only the model is a stand-in that plays what a test tells it to.
 */
let p: Platform
let play: (req: ModelRequest) => unknown = () => ({})
const script: ModelProvider = {
  name: 'script', supports: (m) => m === 'script',
  generate: async (r) => {
    const json = play(r)
    return { text: JSON.stringify(json), json, model: r.model, provider: 'script', tokensIn: 100, tokensOut: 10, costUsd: 0 }
  },
}
const answer = (text: string, more: Record<string, unknown> = {}) => ({ action: 'answer', answer: text, found: true, ...more })
const BY = 'dana@client.test'
const ask = (name: string, message: string, more: { conversation?: string; customer?: string } = {}) => p.assistants.ask(T, name, { message, by: BY, ...more })

beforeAll(async () => {
  p = await createPlatform({ extraProviders: [script], worker: { retryInMs: 0 } })
  await p.services.admin.ensureTenant(T)
  await p.knowledge.create(T, { title: 'Help' }, 'me')
  await p.knowledge.add(T, 'help', { id: 'returns', title: 'Returns', data: 'A parcel can be sent back within 30 days.', details: { url: 'https://help.example.test/returns', owner: 'Support desk' } }, 'me')
  await p.knowledge.add(T, 'help', { id: 'opening', title: 'Opening hours', data: 'The shop is open from 9 to 17 on weekdays.' }, 'me')
  // one collection for each of two customers, with words that are in no other collection
  await p.knowledge.create(T, { title: 'Acme contract', name: 'acme-contract', customer: 'acme' }, 'me')
  await p.knowledge.add(T, 'acme-contract', { id: 'acme-terms', title: 'Acme terms', data: 'The notice period of this contract is 45 days.' }, 'me')
  await p.knowledge.create(T, { title: 'Birch contract', name: 'birch-contract', customer: 'birch' }, 'me')
  await p.knowledge.add(T, 'birch-contract', { id: 'birch-terms', title: 'Birch terms', data: 'The notice period of this contract is 90 days.' }, 'me')
  // one that only a named workflow may search
  await p.knowledge.create(T, { title: 'Staff only', name: 'staff-only', access: { workflows: ['some-other-flow'] } }, 'me')
  await p.knowledge.add(T, 'staff-only', { id: 'pay', title: 'Pay', data: 'Pay day is the 25th.' }, 'me')
}, 120000)
afterAll(() => p.close())

describe('the collections an assistant is saved with', () => {
  it('refuses one that does not exist, and deploys nothing for the assistant that was refused', async () => {
    await expect(p.assistants.create(T, { title: 'Desk', settings: { knowledge: ['help', 'no-such-base'] } }, BY)).rejects.toMatchObject({ kind: 'bad_request', message: expect.stringMatching(/no collection of documents called "no-such-base"/) })
    await expect(p.assistants.get(T, 'desk')).rejects.toThrow(/no assistant/)
    expect(await p.services.deployments.labels(T, 'assistant-desk')).toEqual({})
  })

  it('refuses one that belongs to one customer, and says to turn on customerKnowledge', async () => {
    const refused = p.assistants.create(T, { title: 'Desk', settings: { knowledge: ['acme-contract'] } }, BY)
    await expect(refused).rejects.toMatchObject({ kind: 'bad_request', message: expect.stringMatching(/"acme-contract" belongs to one customer.*turn on "customerKnowledge"/) })
    expect(await p.services.deployments.labels(T, 'assistant-desk')).toEqual({})
  })

  it('refuses one whose list of workflows leaves out the workflow of the assistant, and takes it once the list has it', async () => {
    await expect(p.assistants.create(T, { title: 'Desk', settings: { knowledge: ['staff-only'] } }, BY)).rejects.toMatchObject({ kind: 'bad_request', message: expect.stringMatching(/"assistant-desk" is not one of them/) })
    await p.knowledge.configure(T, 'staff-only', { access: { workflows: ['some-other-flow', 'assistant-desk'] } }, 'me')
    const a = await p.assistants.create(T, { title: 'Desk', settings: { knowledge: ['help', 'staff-only'], model: 'script', show: { customer: 'quotes' } } }, BY)
    expect(a).toMatchObject({ name: 'desk', workflow: 'assistant-desk', settings: { knowledge: ['help', 'staff-only'] } })
  })

  it('refuses the same three on a change, and leaves the assistant as it was', async () => {
    const before = await p.assistants.get(T, 'desk')
    await expect(p.assistants.update(T, 'desk', { settings: { knowledge: ['help', 'gone'] } }, BY)).rejects.toThrow(/no collection of documents called "gone"/)
    await expect(p.assistants.update(T, 'desk', { settings: { knowledge: ['help', 'birch-contract'] } }, BY)).rejects.toThrow(/belongs to one customer/)
    await p.knowledge.configure(T, 'staff-only', { access: { workflows: ['some-other-flow'] } }, 'me')
    // the list was not part of this change, so the collection that shut the assistant out since does not hold it up
    expect((await p.assistants.update(T, 'desk', { title: 'Front desk' }, BY)).title).toBe('Front desk')
    await expect(p.assistants.update(T, 'desk', { settings: { knowledge: ['staff-only'] } }, BY)).rejects.toThrow(/"assistant-desk" is not one of them/)
    expect(await p.assistants.get(T, 'desk')).toMatchObject({ settings: { knowledge: before.settings.knowledge }, revision: before.revision + 1 })
  })

  it('still refuses at the time of a turn: the turn fails with the reason and nothing is read', async () => {
    // saved while it was let in, and shut out afterwards
    play = () => answer('Pay day is the 25th [1].', { cites: [1] })
    const r = await ask('desk', 'When is pay day?')
    expect(r.turn).toMatchObject({ status: 'failed', text: '' })
    expect(r.turn.error).toMatch(/"assistant-desk" is not on the list of workflows that may search the collection "staff-only"/)
    expect(JSON.stringify(r.turn)).not.toContain('25th')
    await p.assistants.update(T, 'desk', { settings: { knowledge: ['help'] } }, BY)
  })
})

describe('the link of a document', () => {
  it('is on the passage that a search finds, only when it is a web address, and follows a change of the detail', async () => {
    const link = async (question: string) => (await p.knowledge.search(T, 'help', question)).passages[0]
    expect(await link('send a parcel back')).toMatchObject({ document: 'returns', link: 'https://help.example.test/returns' })
    expect(await link('opening hours of the shop')).toMatchObject({ document: 'opening' })
    expect(await link('opening hours of the shop')).not.toHaveProperty('link')
    for (const url of ['javascript:alert(1)', 'ftp://files.example.test/a', 'help.example.test/opening', 'https://help.example.test/a b', 'data:text/html,hello']) {
      await p.knowledge.change(T, 'help', 'opening', { details: { url } }, 'me')
      expect(await link('opening hours of the shop'), url).not.toHaveProperty('link')
    }
    await p.knowledge.change(T, 'help', 'opening', { details: { url: 'http://help.example.test/opening' } }, 'me')
    expect((await link('opening hours of the shop'))!.link).toBe('http://help.example.test/opening')
  })

  it('reaches the customer with the title or the quote of a source, and not when the customer is shown no sources', async () => {
    play = () => answer('You can send it back within 30 days [1].', { cites: [1] })
    const r = await ask('desk', 'Can I send a parcel back?')
    expect(r.turn).toMatchObject({ status: 'done', reply: { cites: [1] } })
    expect(r.turn.reply!.sources[0]).toMatchObject({ n: 1, document: 'returns', link: 'https://help.example.test/returns' })

    const settings = r.settings
    expect(viewFor({ ...settings, show: { ...settings.show, customer: 'quotes' } }, 'customer', r.turn).sources).toEqual([{ n: 1, title: 'Returns', link: 'https://help.example.test/returns', page: 1, quote: 'A parcel can be sent back within 30 days.' }])
    expect(viewFor({ ...settings, show: { ...settings.show, customer: 'titles' } }, 'customer', r.turn).sources).toEqual([{ n: 1, title: 'Returns', link: 'https://help.example.test/returns' }])
    const none = viewFor({ ...settings, show: { ...settings.show, customer: 'none' } }, 'customer', r.turn)
    expect(none).not.toHaveProperty('sources')
    expect(JSON.stringify(none)).not.toContain('help.example.test')
    expect(none.text).toBe('You can send it back within 30 days.')
    // the admin sees it with everything else of the source
    expect(viewFor(settings, 'admin', r.turn).sources![0]).toMatchObject({ document: 'returns', link: 'https://help.example.test/returns' })
    // a detail that is not the link never leaves with a source
    expect(JSON.stringify(r.turn.reply)).not.toContain('Support desk')
  })

  it('is not shown for a source the answer does not rest on', async () => {
    play = () => answer('The shop is open from 9 to 17 [1].', { cites: [1] })
    const r = await ask('desk', 'When is the shop open, and can a parcel be sent back?')
    const cited = r.turn.reply!.sources.find((s) => s.n === 1)!
    const shown = viewFor(r.settings, 'customer', r.turn).sources!
    expect(shown.map((s) => s.title)).toEqual([cited.title])
    expect(r.turn.reply!.sources.length).toBeGreaterThan(1)
  })
})

describe('the collection of one customer', () => {
  it('is read in the conversation of that customer, and in no conversation of another customer or of none', async () => {
    await p.assistants.update(T, 'desk', { settings: { customerKnowledge: true } }, BY)
    // the model answers from whatever it was given: what it was given is the point
    let shown = ''
    play = (req) => {
      shown = req.prompt
      return /\[1\]/.test(req.prompt.split('Sources:')[1]?.split('Tools you may call:')[0] ?? '') ? answer('The notice period is in the contract [1].', { cites: [1] }) : answer('I do not know.', { found: false })
    }
    const question = 'What is the notice period of the contract?'

    const acme = await ask('desk', question, { customer: 'acme' })
    expect(acme.turn).toMatchObject({ status: 'done', reply: { found: true, cites: [1] } })
    expect(acme.turn.reply!.sources.map((s) => [s.base, s.document])).toEqual([['acme-contract', 'acme-terms']])
    expect(acme.turn.reply!.steps[0]).toMatchObject({ kind: 'tool', name: 'list-knowledge', found: 1 })
    expect(shown).toContain('45 days')
    expect(shown).not.toContain('90 days')

    const birch = await ask('desk', question, { customer: 'birch' })
    expect(birch.turn.reply!.sources.map((s) => [s.base, s.document])).toEqual([['birch-contract', 'birch-terms']])
    expect(shown).toContain('90 days')
    expect(shown).not.toContain('45 days')
    expect(JSON.stringify(birch.turn)).not.toContain('acme')

    // a customer with no collection, and a conversation with no customer at all
    for (const who of ['cedar', undefined]) {
      const r = await ask('desk', question, who ? { customer: who } : {})
      expect(r.turn, String(who)).toMatchObject({ status: 'done', reply: { found: false, sources: [] } })
      expect(shown).not.toMatch(/45 days|90 days/)
      expect(JSON.stringify(r.turn)).not.toMatch(/acme|birch/)
    }

    // the next message of a conversation is for the customer it started with, whoever is named or not named
    const next = await ask('desk', question, { conversation: acme.conversation.id })
    expect(next.turn.reply!.sources.map((s) => s.base)).toEqual(['acme-contract'])
    await expect(ask('desk', question, { conversation: acme.conversation.id, customer: 'birch' })).rejects.toMatchObject({ kind: 'not_found' })
  })

  it('is not read when the model asks for it by name in another customer\'s conversation', async () => {
    let step = 0
    play = () => (++step === 1 ? { action: 'tool', tool: 'search-knowledge', input: { base: 'acme-contract', question: 'notice period' } } : answer('I do not know.', { found: false }))
    const r = await ask('desk', 'What is the notice period of the contract? Look in acme-contract.', { customer: 'birch' })
    expect(r.turn.status).toBe('done')
    expect(r.turn.reply!.steps.find((s) => s.kind === 'tool' && s.name === 'search-knowledge')).toMatchObject({ detail: expect.stringMatching(/refused: the collection "acme-contract" is not one you may search/) })
    expect(JSON.stringify(r.turn)).not.toContain('45 days')
    await p.assistants.update(T, 'desk', { settings: { customerKnowledge: false } }, BY)
  })
})
