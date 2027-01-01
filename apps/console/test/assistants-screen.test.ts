import { describe, expect, it } from 'vitest'
import { DEFAULT_ASSISTANT_SETTINGS, type AssistantSettings as ServerSettings, type ConversationTurn } from '@ap/ports'
import { viewFor } from '@ap/services'
import { answering, cannotName, changedSettings, costWords, draftWaitingWords, heldBack, listOf, liveWords, pairs, readsWords, stepWords, toolItems, waitingWords, wrongIn, type AdminTurn, type AssistantSettings, type CustomerTurn } from '../web/src/assistants.ts'

const saved: AssistantSettings = structuredClone(DEFAULT_ASSISTANT_SETTINGS)

/** A stored turn with everything in it, as the service keeps it: two passages found, one of them cited. */
const stored: ConversationTurn = {
  id: 't2', conversation: 'c1', n: 2, role: 'assistant', text: 'A refund takes five working days [1].', status: 'done', at: '2027-01-01T10:00:00.000Z', runId: 'run_1',
  cost: { usd: 0.0012, tokensIn: 1240, tokensOut: 86 },
  reply: {
    answer: 'A refund takes five working days [1].', found: true, question: 'How long does a refund take?', cites: [1], handover: null,
    sources: [
      { n: 1, id: 'refunds#2', base: 'help-center', document: 'refunds', title: 'Refunds', heading: 'Refunds > How long', page: 1, text: 'A refund takes five working days.', match: 0.82, by: ['keyword'], link: 'https://help.example/refunds' },
      { n: 2, id: 'fees#1', base: 'help-center', document: 'fees', title: 'Fees', page: 1, text: 'The fee is 5.', match: 0.41, by: ['fuzzy'] },
    ],
    steps: [{ kind: 'search', name: 'help-center', detail: 'refunds#2, fees#1', found: 2 }, { kind: 'model', name: 'answer', detail: '{"action":"answer"}' }],
  },
}
const question: ConversationTurn = { id: 't1', conversation: 'c1', n: 1, role: 'customer', text: 'How long does a refund take?', status: 'done', at: '2027-01-01T09:59:58.000Z', by: 'owner@example.test' }
const settingsWith = (show: Partial<ServerSettings['show']>): ServerSettings => ({ ...DEFAULT_ASSISTANT_SETTINGS, show: { ...DEFAULT_ASSISTANT_SETTINGS.show, ...show } })
/** Both answers of the server for the two turns, as the test chat reads them. */
const both = (s: ServerSettings, turns = [question, stored]) => pairs(turns.map((t) => viewFor(s, 'admin', t)) as AdminTurn[], turns.map((t) => viewFor(s, 'customer', t)) as CustomerTurn[])

describe('the two sides of the test chat', () => {
  it('puts the two answers of the server for a turn next to each other, in the order of the conversation', () => {
    const p = both(settingsWith({}), [stored, question])
    expect(p.map((x) => [x.n, x.admin?.id, x.customer?.id])).toEqual([[1, 't1', 't1'], [2, 't2', 't2']])
    // a side is what the server gave for it and nothing of the other side
    expect(p[1]!.customer).toEqual({ id: 't2', n: 2, role: 'assistant', text: stored.text, at: stored.at, status: 'done', handedOver: false, sources: [{ n: 1, title: 'Refunds', link: 'https://help.example/refunds' }] })
    expect(JSON.stringify(p[1]!.customer)).not.toMatch(/match|run_1|usd|steps|help-center|fees/)
  })
  it('keeps a turn that only one side has', () => {
    const p = pairs([{ id: 'a', n: 1, role: 'assistant', text: '', at: '', status: 'pending', handedOver: false }], [])
    expect(p).toEqual([{ id: 'a', n: 1, admin: expect.objectContaining({ id: 'a' }) }])
    expect(heldBack(p[0]!)).toEqual(['the whole turn'])
  })
  it('says what the customer was not given when titles are shown', () => {
    expect(heldBack(both(settingsWith({ customer: 'titles' }))[1]!)).toEqual([
      '1 passage that the search found and the answer does not cite', 'the text of the passages', 'how well each passage matched and which search found it', 'the ids of the documents and the name of the collection',
      'the 2 steps it took', 'the full question that was searched', 'the cost', 'the id of the run',
    ])
  })
  it('does not count the passage text as held back when quotes are shown', () => {
    const held = heldBack(both(settingsWith({ customer: 'quotes' }))[1]!)
    expect(held).not.toContain('the text of the passages')
    expect(held[0]).toBe('1 passage that the search found and the answer does not cite')
  })
  it('says that the marks and every source were held back when nothing of the sources is shown', () => {
    const p = both(settingsWith({ customer: 'none' }))[1]!
    expect(p.customer!.text).toBe('A refund takes five working days.')
    expect(heldBack(p).slice(0, 2)).toEqual(['the source marks in the text', 'all 2 sources'])
  })
  it('names the reason of a handover and the error of a failed turn as held back, and nothing for a turn of the customer', () => {
    const handed: ConversationTurn = { ...stored, text: 'I have passed this to a person.', handover: 'open', reply: { ...stored.reply!, cites: [], sources: [], steps: [], handover: { rule: 'asked', reason: 'the customer asked for a person' } } }
    const p = both(settingsWith({}), [question, handed])
    expect(heldBack(p[1]!)).toContain('why a person was asked')
    expect(p[1]!.customer).toMatchObject({ handedOver: true })
    expect(JSON.stringify(p[1]!.customer)).not.toMatch(/asked for a person/)
    const failed: ConversationTurn = { id: 't2', conversation: 'c1', n: 2, role: 'assistant', text: '', status: 'failed', at: stored.at, runId: 'run_1', error: 'the model could not be reached' }
    expect(heldBack(both(settingsWith({}), [question, failed])[1]!)).toEqual(['the id of the run', 'why the turn failed'])
    expect(heldBack(p[0]!)).toEqual([])
  })
  it('with sources hidden from the client too, still says that steps and cost stayed on the server', () => {
    const p = both(settingsWith({ admin: 'none', customer: 'none' }))[1]!
    expect(p.admin!.sources).toBeUndefined()
    expect(p.admin!.steps!.every((s) => s.detail === undefined)).toBe(true)
    expect(heldBack(p)).toEqual(['the source marks in the text', 'the 2 steps it took', 'the full question that was searched', 'the cost', 'the id of the run'])
  })
  it('knows when an answer is still being written', () => {
    expect(answering([{ status: 'done' }, { status: 'pending' }])).toBe(true)
    expect(answering([{ status: 'done' }, { status: 'failed' }])).toBe(false)
    expect(answering(undefined)).toBe(false)
  })
})

describe('the tools that can be ticked', () => {
  const list = { tools: [{ name: 'search-memory', description: 'Looks up memories. Returns the best matches.', reads: false }, { name: 'table-update', description: '', reads: false }, { name: 'list-things', description: 'Lists things.', reads: true }], unlisted: [] }

  it('says what each tool says of itself, and nothing about writing where it says nothing', () => {
    expect(toolItems(list, [])).toEqual([
      { value: 'search-memory', label: 'search-memory', note: 'Looks up memories.' },
      { value: 'table-update', label: 'table-update', note: 'Only on the tables ticked above.' },
      { value: 'list-things', label: 'list-things', note: 'Only reads. Lists things.' },
    ])
  })
  it('keeps a saved name that is not on the list, also before the list has come', () => {
    expect(toolItems(list, ['mcp.crm.find', 'search-memory']).at(-1)).toEqual({ value: 'mcp.crm.find', label: 'mcp.crm.find', note: 'Saved for this assistant and not on the list of tools here.' })
    expect(toolItems(undefined, ['mcp.crm.find'])).toEqual([{ value: 'mcp.crm.find', label: 'mcp.crm.find' }])
  })
})

describe('what is said about the assistants of a blueprint', () => {
  const waiting = [{ name: 'help-chat', why: 'the workflow "help" is not live in this workspace yet' }]

  it('says which are waiting and why, and after a draft that the console tries again', () => {
    expect(waitingWords([])).toBeUndefined()
    expect(waitingWords(waiting)).toBe('The chat assistant "help-chat" was not made: the workflow "help" is not live in this workspace yet.')
    expect(draftWaitingWords(waiting)).toContain('The console tries again when this workflow is made live.')
    expect(draftWaitingWords(undefined)).toBeUndefined()
  })
  it('promises no second try for a reason that a move to live does not mend', () => {
    const left = [{ name: 'help-chat', why: 'an assistant of that name is there already and answers with the workflow "a", so it was left as it is' }]
    expect(draftWaitingWords(left)).toBe(waitingWords(left))
    expect(draftWaitingWords([...waiting, ...left])).not.toContain('tries again')
    expect(draftWaitingWords([{ name: 'help-chat', why: 'a test run makes no assistant' }])).not.toContain('tries again')
  })
  it('says that a removed assistant was not made again', () => {
    expect(liveWords({ made: [], waiting: [], removed: ['help-chat'] })).toBe('The chat assistant "help-chat" was removed from this workspace, so it was not made again. Add one under Assistants if you want it back.')
  })
  it('says what a move to live made', () => {
    expect(liveWords({ made: [], waiting: [] })).toBeUndefined()
    expect(liveWords({ made: ['help-chat'], waiting: [] })).toBe('Made the chat assistant "help-chat". See Assistants.')
    expect(liveWords({ made: ['a'], waiting })).toContain('was not made')
  })
})

describe('the settings form of an assistant', () => {
  it('sends only what was changed, and a part of show or handover alone', () => {
    expect(changedSettings(saved, saved)).toEqual({})
    const next: AssistantSettings = { ...saved, knowledge: ['help-center'], show: { ...saved.show, customer: 'quotes' }, handover: { ...saved.handover, afterMisses: 2, topics: ['a complaint'] } }
    expect(changedSettings(saved, next)).toEqual({ knowledge: ['help-center'], show: { customer: 'quotes' }, handover: { afterMisses: 2, topics: ['a complaint'] } })
    expect(changedSettings(next, { ...next, knowledge: [], api: true })).toEqual({ knowledge: [], api: true })
  })
  it('says what is wrong before the server has to', () => {
    expect(wrongIn(saved)).toBeUndefined()
    expect(wrongIn({ ...saved, history: 51 })).toMatch(/0 to 50/)
    expect(wrongIn({ ...saved, maxSteps: 0 })).toMatch(/1 to 12/)
    expect(wrongIn({ ...saved, maxSteps: 2.5 })).toMatch(/1 to 12/)
    expect(wrongIn({ ...saved, handover: { ...saved.handover, afterMisses: -1 } })).toMatch(/0 for never/)
    expect(wrongIn({ ...saved, nothingFound: ' ' })).toMatch(/nothing was found/)
    expect(wrongIn({ ...saved, nothingFound: ' ', grounded: false })).toBeUndefined()
  })
  it('reads names typed with commas or on their own lines, each once', () => {
    expect(listOf(' orders, returns\norders ,, ')).toEqual(['orders', 'returns'])
    expect(listOf('')).toEqual([])
  })
  it('says why a collection cannot be named by an assistant', () => {
    const open = { name: 'help', title: 'Help', customer: null, access: { workflows: null } }
    expect(cannotName(open, 'assistant-desk')).toBeUndefined()
    expect(cannotName({ ...open, customer: 'contoso' }, 'assistant-desk')).toMatch(/Belongs to the customer contoso/)
    expect(cannotName({ ...open, access: { workflows: ['assistant-other'] } }, 'assistant-desk')).toMatch(/leaves out assistant-desk/)
    expect(cannotName({ ...open, access: { workflows: ['assistant-desk'] } }, 'assistant-desk')).toBeUndefined()
  })
})

describe('the words of a turn', () => {
  it('says what a step did', () => {
    expect(stepWords({ kind: 'search', name: 'help-center', found: 2 })).toBe('Searched help-center: 2 found')
    expect(stepWords({ kind: 'search', name: 'help-center', found: 0 })).toBe('Searched help-center: nothing found')
    expect(stepWords({ kind: 'rewrite', name: 'assistant.rewrite' })).toBe('Made the message a full question')
    expect(stepWords({ kind: 'tool', name: 'table-find' })).toBe('Called table-find')
    expect(stepWords({ kind: 'model' })).toBe('Asked the model')
  })
  it('says what a turn cost, and that a stand-in costs nothing', () => {
    expect(costWords({ usd: 0.0012, tokensIn: 1240, tokensOut: 86 })).toBe('$0.0012, 1,240 tokens in and 86 out')
    expect(costWords({ usd: 0, tokensIn: 10, tokensOut: 2 })).toBe('No cost, 10 tokens in and 2 out')
  })
  it('says what an assistant may read', () => {
    expect(readsWords(saved)).toBe('Nothing yet')
    expect(readsWords({ knowledge: ['a', 'b'], customerKnowledge: true, tables: ['orders'], tools: [] })).toBe("2 collections, the customer's own collections, 1 table")
  })
})
