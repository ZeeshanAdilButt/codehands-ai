import { afterEach, describe, expect, it, vi } from 'vitest'
import { BETTER, asks, benchVerdict, leastOf, leastText, numberRows, placeWords, sideBody, sideName, sideOf, sideWrong, type BenchRun, type BenchSide } from '../web/src/bench-words.ts'
import { indexAgain } from '../web/src/knowledge-index.ts'
import { STATE, changedOwnership, detailsFrom, detailsText, reindexLeft, reindexWords, tidySettings, type Ownership, type Reindexed, type Settings } from '../web/src/knowledge.ts'

afterEach(() => vi.unstubAllGlobals())

/** Settings as a collection saved before the new search settings has them: no lowest match, nothing about picking. */
const old: Settings = { chunk: { by: 'headings', size: 1200, overlap: 150 }, search: { methods: ['keyword', 'fuzzy'], take: 4, candidates: 30, perDocument: 2, strictness: 'normal', rerank: null }, embedding: null, context: null }

describe('the settings form of a collection', () => {
  it('does not call the defaults of the new settings a change, and always sends both', () => {
    expect(tidySettings(old).search).toMatchObject({ least: null, rerankMode: 'sort' })
    // a lowest match that was typed and cleared again is the same as none
    expect(JSON.stringify(tidySettings({ ...old, search: { ...old.search, least: null, rerankMode: 'sort' } }))).toBe(JSON.stringify(tidySettings(old)))
    expect(tidySettings({ ...old, search: { ...old.search, least: 0.4, rerankMode: 'pick' } }).search).toMatchObject({ least: 0.4, rerankMode: 'pick' })
    expect(tidySettings({ ...old, search: { ...old.search, least: 0 } }).search.least).toBe(0)
  })
  it('has a word and a sentence for every state a document can be in', () => {
    expect(Object.keys(STATE).sort()).toEqual(['empty', 'needs-context', 'needs-vectors', 'off', 'ready'])
    for (const [word, sentence] of Object.values(STATE)) { expect(word).toBeTruthy(); expect(sentence).toMatch(/\.$/) }
  })
})

describe('details of a collection or a document', () => {
  it('reads one detail a line and writes them back the same', () => {
    const text = 'owner: the support team\nurl: https://help.example/refunds'
    expect(detailsFrom(`\n ${text} \n`)).toEqual({ details: { owner: 'the support team', url: 'https://help.example/refunds' } })
    expect(detailsText(detailsFrom(text).details)).toBe(text)
    expect(detailsFrom('')).toEqual({ details: {} })
  })
  it('says which line is wrong and does not drop it in silence', () => {
    expect(detailsFrom('owner the support team').wrong).toMatch(/needs a name, a colon and a text/)
    expect(detailsFrom('owner:').wrong).toMatch(/needs a name/)
    expect(detailsFrom('a: 1\na: 2').wrong).toBe('"a" is there twice.')
    expect(detailsFrom(`${'n'.repeat(61)}: x`).wrong).toMatch(/longer than 60/)
    expect(detailsFrom(Array.from({ length: 31 }, (_, i) => `k${i}: v`).join('\n')).wrong).toBe('At most 30 details.')
  })
})

describe('whose a collection is and who may search it', () => {
  const was: Ownership = { customer: null, access: { workflows: null, readers: 'everyone' }, details: { owner: 'support' }, api: false }
  it('sends nothing when nothing was changed', () => {
    expect(changedOwnership(was, { ...was, access: { ...was.access }, details: { ...was.details } })).toEqual({})
  })
  it('sends only the parts that differ, each of them whole', () => {
    expect(changedOwnership(was, { ...was, customer: 'acme' })).toEqual({ customer: 'acme' })
    expect(changedOwnership({ ...was, customer: 'acme' }, was)).toEqual({ customer: null })
    expect(changedOwnership(was, { ...was, access: { workflows: ['assistant-help-desk'], readers: 'everyone' } })).toEqual({ access: { workflows: ['assistant-help-desk'], readers: 'everyone' } })
    // an empty list is not the same as every workflow: nobody may search it then
    expect(changedOwnership(was, { ...was, access: { workflows: [], readers: 'everyone' } })).toEqual({ access: { workflows: [], readers: 'everyone' } })
    // details replace the whole record on the server, so a detail that was taken out is gone by sending the rest
    expect(changedOwnership(was, { ...was, details: {}, api: true })).toEqual({ details: {}, api: true })
  })
})

describe('indexing again', () => {
  const r: Reindexed = { documents: 3, passages: 41, changed: 5, context: { done: 5, empty: 0, left: 2, tokens: 900, costUsd: 0.01 }, vectors: { done: 5, left: 0, tokens: 700 }, warnings: [] }
  /** A stand-in for the route: it answers with these, one after the other, and keeps what was asked. */
  const answering = (answers: Reindexed[]) => {
    const asked: { path: string; body: unknown }[] = []
    vi.stubGlobal('fetch', async (path: string, init: { body?: string }) => {
      asked.push({ path, body: init.body === undefined ? undefined : JSON.parse(init.body) })
      return new Response(JSON.stringify(answers[Math.min(asked.length, answers.length) - 1]), { status: 200 })
    })
    return asked
  }
  const left = (n: number, done = 5, warnings: string[] = []): Reindexed => ({ ...r, context: { ...r.context!, left: n, done }, vectors: null, warnings })
  it('asks again until nothing waits, and says how much is left in between', async () => {
    const asked = answering([left(12), left(6), left(0)])
    const told: number[] = []
    const { first, last } = await indexAgain('help center', undefined, (n) => told.push(n))
    expect(asked).toEqual([{ path: '/v1/knowledge/help%20center/reindex', body: {} }, { path: '/v1/knowledge/help%20center/reindex', body: {} }, { path: '/v1/knowledge/help%20center/reindex', body: {} }])
    expect(told).toEqual([12, 6])
    expect([reindexLeft(first).left, reindexLeft(last).left]).toEqual([12, 0])
  })
  it('names the document when only one is indexed again', async () => {
    const asked = answering([left(0)])
    await indexAgain('help-center', 'KB-201')
    expect(asked).toEqual([{ path: '/v1/knowledge/help-center/reindex', body: { document: 'KB-201' } }])
  })
  it('stops when a call made nothing or a model could not be asked, and does not ask for ever', async () => {
    const nothing = answering([left(4, 0), left(0)])
    await indexAgain('b', undefined)
    expect(nothing).toHaveLength(1)
    const warned = answering([left(4, 5, ['No key is saved for the model.']), left(0)])
    expect((await indexAgain('b', undefined)).last.warnings).toEqual(['No key is saved for the model.'])
    expect(warned).toHaveLength(1)
    const endless = answering([left(9)])
    await indexAgain('b', undefined)
    expect(endless).toHaveLength(60)
  })
  it('counts what still waits and whether the call made anything', () => {
    expect(reindexLeft(r)).toEqual({ left: 2, made: 10 })
    expect(reindexLeft({ ...r, context: null, vectors: null })).toEqual({ left: 0, made: 0 })
  })
  it('says what was done, from the first answer, and what is left, from the last', () => {
    expect(reindexWords(r)).toBe('3 documents cut again into 41 passages, 5 passages new or changed. 2 passages still wait for a line of context or a vector.')
    expect(reindexWords(r, { ...r, context: { ...r.context!, left: 0 } })).toBe('3 documents cut again into 41 passages, 5 passages new or changed.')
    expect(reindexWords({ ...r, documents: 1, changed: 0, context: null, vectors: null })).toBe('1 document cut again into 41 passages, all of them as before.')
  })
})

const side = (o: Partial<BenchSide> = {}): BenchSide => ({
  chunk: old.chunk, search: old.search, passages: 41, answerable: 6, unanswerable: 2, right: 6, recall: 0.75, mrr: 0.625, ndcg: 0.7, nothing: 0.25, silent: 1,
  ms: { average: 3.26, slowest: 12.7 }, modelCalls: 0, modelFailed: 0, modelTokens: 0, costUsd: 0, embeddedTokens: 0, warnings: [], ...o,
})

describe('a side of the test bench', () => {
  it('starts as the collection is now', () => {
    expect(sideOf(old)).toEqual({ by: 'headings', size: 1200, overlap: 150, methods: ['keyword', 'fuzzy'], take: 4, perDocument: 2, strictness: 'normal', least: '', rerank: '', rerankMode: 'sort' })
    expect(sideOf({ ...old, search: { ...old.search, least: 0.35, rerank: 'm', rerankMode: 'pick' } })).toMatchObject({ least: '35', rerank: 'm', rerankMode: 'pick' })
  })
  it('sends only what it sets other than the collection, and always the lowest match and the sorting', () => {
    expect(sideBody(sideOf(old), old)).toEqual({ search: { least: null, rerank: null, rerankMode: 'sort' } })
    const b = { ...sideOf(old), by: 'paragraphs' as const, size: 800, methods: ['exact', 'terms'] as ('exact' | 'terms')[], take: 6, least: '40', rerank: 'fake-reader', rerankMode: 'pick' as const }
    expect(sideBody(b, old)).toEqual({ chunk: { by: 'paragraphs', size: 800 }, search: { methods: ['exact', 'terms'], take: 6, least: 0.4, rerank: 'fake-reader', rerankMode: 'pick' } })
    // a collection with a sorting model: a side without one says so, it does not fall back to the collection's
    expect(sideBody(sideOf(old), { ...old, search: { ...old.search, rerank: 'm', least: 0.5 } }).search).toEqual({ least: null, rerank: null, rerankMode: 'sort' })
  })
  it('reads the lowest match as a percentage', () => {
    expect(leastOf('')).toBeNull()
    expect(leastOf(' 40 ')).toBe(0.4)
    expect(leastOf('33.3')).toBe(0.333)
    expect(leastText(0.333)).toBe('33.3')
    expect(leastText(0.35)).toBe('35')
    expect(leastText(null)).toBe('')
    expect(leastOf('0')).toBe(0)
    expect(leastOf('140')).toBeUndefined()
    expect(leastOf('a lot')).toBeUndefined()
  })
  it('says what is wrong before the server has to', () => {
    const f = sideOf(old)
    expect(sideWrong(f, 'A', { embedding: false })).toBeUndefined()
    expect(sideWrong({ ...f, methods: [] }, 'A', { embedding: false })).toBe('Side A: choose at least one way to search.')
    expect(sideWrong({ ...f, methods: ['meaning'] }, 'B', { embedding: false })).toMatch(/^Side B asks for search by meaning/)
    expect(sideWrong({ ...f, methods: ['meaning'] }, 'B', { embedding: true })).toBeUndefined()
    expect(sideWrong({ ...f, overlap: 700 }, 'B', { embedding: false })).toMatch(/half of its size/)
    expect(sideWrong({ ...f, by: 'document', overlap: 700 }, 'B', { embedding: false })).toMatch(/half of its size/)
    expect(sideWrong({ ...f, least: '101' }, 'A', { embedding: false })).toMatch(/percentage from 0 to 100/)
  })
  it('knows which models a run would ask, so a person can say yes first', () => {
    const f = sideOf(old)
    expect(asks([f, f])).toEqual({ sorting: [], meaning: false })
    expect(asks([{ ...f, rerank: 'm' }, { ...f, rerank: 'm', methods: ['meaning'] }])).toEqual({ sorting: ['m'], meaning: true })
  })
  it('names a side as the server ran it', () => {
    expect(sideName(side())).toBe('Cut by heading, up to 1,200 characters. Searched by words + words with typing mistakes. At most 4 passages, 2 from one document, fits well.')
    expect(sideName(side({ chunk: { by: 'document', size: 1200, overlap: 0 }, search: { ...old.search, methods: ['exact'], take: 1, least: 0.5, rerank: 'm', rerankMode: 'pick' } }))).toBe('Cut not at all. Searched by exact wording, picked by m. At most 1 passage, 2 from one document, a match of 50% or more.')
  })
})

describe('the numbers of a run of the test bench', () => {
  const run: BenchRun = {
    id: null, at: '2027-01-01T10:00:00.000Z', by: 'owner@example.test', a: side(), b: side({ right: 7, recall: null, mrr: null, ndcg: 1, silent: null, modelCalls: 6, modelFailed: 1, modelTokens: 5400, costUsd: 0.0123, embeddedTokens: 88, ms: { average: 240.4, slowest: 1310 } }),
    questions: [
      { id: 1, question: 'How long does a refund take?', answerable: true, a: { rank: 2, passages: 4 }, b: { rank: 1, passages: 4 }, better: 'b' },
      { id: 2, question: 'Do you sell boats?', answerable: false, a: { rank: null, passages: 0 }, b: { rank: null, passages: 3 }, better: 'a' },
      { id: 3, question: 'What is the fee?', answerable: true, a: { rank: 0, passages: 4 }, b: { rank: 0, passages: 0 }, better: 'same' },
    ],
    better: { a: 1, b: 1, same: 1 },
  }
  it('shows each number as the server gave it, and a dash where there is none', () => {
    const rows = Object.fromEntries(numberRows(run).map((r) => [r.label, [r.a, r.b]]))
    expect(rows).toEqual({
      Right: ['6 of 8', '7 of 8'], Found: ['75%', '-'], Order: ['70%', '100%'], 'First right passage': ['0.63', '-'], 'Silent when it should be': ['100%', '-'], 'Answered with nothing': ['25%', '25%'],
      Passages: ['41', '41'], 'Time for a question': ['3.3 ms, slowest 13 ms', '240 ms, slowest 1,310 ms'], 'Model calls': ['None', '6, 1 failed, 5,400 tokens'], Cost: ['$0', '$0.0123'], 'Embedded tokens': ['0', '88'],
    })
    for (const r of numberRows(run)) expect(r.says).toMatch(/\.$/)
  })
  it('says for each question where the right passage was, and what was done where nothing is right', () => {
    const [q1, q2, q3] = run.questions
    expect([placeWords(q1!.a, true), placeWords(q1!.b, true)]).toEqual(['Right passage 2nd', 'Right passage 1st'])
    expect([placeWords(q2!.a, false), placeWords(q2!.b, false)]).toEqual(['Gave nothing, which is right', 'Gave 3 passages, and no document answers'])
    expect([placeWords(q3!.a, true), placeWords(q3!.b, true)]).toEqual(['Right passage not handed over', 'Gave nothing'])
    expect(placeWords({ rank: 11, passages: 12 }, true)).toBe('Right passage 11th')
    expect(run.questions.map((q) => BETTER[q.better])).toEqual(['Side B', 'Side A', 'The same'])
  })
  it('says which side did better from the counts of the server, and that few questions are a hint', () => {
    expect(benchVerdict(run)).toEqual(['Each side did better for 1 question, and 1 came out the same.', expect.stringMatching(/^3 questions are few/)])
    expect(benchVerdict({ questions: run.questions, better: { a: 0, b: 2, same: 1 } })[0]).toBe('Side B did better for 2 questions, side A for 0, and 1 came out the same.')
    expect(benchVerdict({ questions: run.questions, better: { a: 0, b: 0, same: 3 } })[0]).toBe('Both sides came out the same for all 3 questions.')
    expect(benchVerdict({ questions: Array.from({ length: 20 }, () => run.questions[0]!), better: { a: 12, b: 3, same: 5 } })).toEqual(['Side A did better for 12 questions, side B for 3, and 5 came out the same.'])
  })
})
