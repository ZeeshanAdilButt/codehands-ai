import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { MemoryDocuments, createPgliteDatabase, migrate } from '@ap/adapters'
import type { DatabaseRoot } from '@ap/ports'
import { DEFAULT_SETTINGS, KnowledgeStore, PassageIndex, PureJsReader, applyDocumentMigrations, STRANGERS, chunkText, htmlToText, rank, wordsOf, type ChunkSettings, type Embedder } from '@ap/documents'

const src = (text: string) => ({ text, pages: [{ number: 1, start: 0 }] })
const cut = (text: string, o: Partial<ChunkSettings> = {}) => chunkText(src(text), { by: 'headings', size: 200, overlap: 0, ...o })
const manual = `# Returns

You can send goods back within 30 days.

## Damaged goods

Send a photo first. We pay the way back.

## Money back

It takes 5 business days.`

describe('cutting a document into passages', () => {
  it('never crosses a heading, and keeps the headings above a passage', () => {
    expect(cut(manual).map((c) => [c.heading, c.text])).toEqual([
      ['Returns', 'You can send goods back within 30 days.'],
      ['Returns > Damaged goods', 'Send a photo first. We pay the way back.'],
      ['Returns > Money back', 'It takes 5 business days.'],
    ])
  })
  it('gives exact quotes, none longer than asked, and loses no word, for every way of cutting', () => {
    const long = `${manual}\n\n${Array.from({ length: 60 }, (_, i) => `Sentence number ${i} says something about topic ${i % 7}.`).join(' ')}\n\n${'x'.repeat(450)}`
    for (const by of ['headings', 'paragraphs', 'sentences', 'size'] as const) for (const overlap of [0, 60]) {
      const out = cut(long, { by, overlap })
      for (const c of out) {
        expect(long.slice(c.start, c.end)).toBe(c.text)
        expect(c.text.length).toBeLessThanOrEqual(200 + overlap)
      }
      const all = out.map((c) => `${c.heading} ${c.text}`).join(' ')
      for (const w of ['photo', 'business', 'number 0 ', 'number 31 ', 'number 59 ']) expect(all, `${by} ${overlap}`).toContain(w)
    }
  })
  it('repeats the end of the passage before when asked to', () => {
    const text = Array.from({ length: 12 }, (_, i) => `This is the sentence with number ${i}.`).join(' ')
    const out = cut(text, { by: 'sentences', overlap: 50 })
    expect(out.length).toBeGreaterThan(2)
    for (let i = 1; i < out.length; i++) expect(out[i]!.start).toBeLessThan(out[i - 1]!.end)
    expect(out[1]!.text).toMatch(/^This is the sentence/)
  })
  it('gives later rows of a table its first row', () => {
    const rows = ['Item | Price', '--- | ---', ...Array.from({ length: 20 }, (_, i) => `Bolt number ${i} | ${i}.50`)]
    const out = cut(rows.join('\n'))
    expect(out.length).toBeGreaterThan(1)
    expect(out[0]!.lead).toBe('')
    expect(out.slice(1).every((c) => c.lead === 'Item | Price' && /^Bolt/.test(c.text))).toBe(true)
  })
  it('knows the page a passage starts on', () => {
    const c = chunkText({ text: 'First page.\n\nSecond page.', pages: [{ number: 1, start: 0 }, { number: 2, start: 13 }] }, { by: 'sentences', size: 14, overlap: 0 })
    expect(c.map((x) => x.page)).toEqual([1, 2])
  })
  it('keeps headings, lists and tables of a web page', () => {
    expect(htmlToText('<style>p{}</style><h2>Fees &amp; taxes</h2><p>One<br>two</p><ul><li>a</li><li>b</li></ul><table><tr><th>x</th><td>1</td></tr></table>')).toBe('## Fees & taxes\n\nOne\ntwo\n\n- a\n- b\n\nx | 1')
  })
})

describe('searching passages', () => {
  const index = new PassageIndex([
    { id: 'a', document: 'a', tags: ['billing'], head: 'Charged twice', body: 'A second charge disappears within 3 days.', vector: [1, 0] },
    { id: 'b', document: 'b', tags: ['account'], head: 'Password', body: 'Use the link on the sign in page to reset it.', vector: [0, 1] },
    { id: 'c', document: 'c', tags: ['parts'], head: 'Spare parts', body: 'Order SKU-1042 for the pump. The pump has a warranty.', vector: [0.6, 0.8] },
  ])
  const ask = (q: string, o = {}) => rank(index, q, { ...DEFAULT_SETTINGS.search, ...o }).map((r) => index.passages[r.at]!.id)
  it('finds other forms of a word, a part number and nothing at all', () => {
    expect(ask('two charges on my card')).toEqual(['a'])
    expect(ask('do you have sku 1042')).toEqual(['c'])
    expect(ask('is SKU1042 in stock')).toEqual(['c'])
    expect(ask('do you sponsor student hackathons')).toEqual([])
  })
  it('forgives a typing mistake only when asked to', () => {
    expect(ask('pasword', { methods: ['keyword'] })).toEqual([])
    expect(ask('pasword', { methods: ['keyword', 'fuzzy'] })).toEqual(['b'])
  })
  it('puts words and meaning together by rank, and keeps to the tags', () => {
    expect(ask('pump', { methods: ['keyword', 'meaning'], vector: [0, 1] })).toEqual(['c', 'b'])
    expect(ask('pump', { methods: ['keyword', 'meaning'], vector: [0, 1], tags: ['account'] })).toEqual(['b'])
  })
  it('reads words of languages with accents or without spaces', () => {
    expect(wordsOf('Caf\u00e9')).toEqual(wordsOf('cafe'))
    expect(wordsOf('\u9000\u6b3e\u653f\u7b56')).toEqual(['\u9000\u6b3e', '\u6b3e\u653f', '\u653f\u7b56'])
  })
})

describe('a knowledge base', () => {
  let root: DatabaseRoot
  let k: KnowledgeStore
  const asked: string[][] = []
  let broken = false
  // stands in for a model: texts about money are close to each other, so are texts about the shop, and other texts are far from both
  const about = (t: string) => (/refund|money|reimburse/i.test(t) ? [3, 0.1, 0.1] : /goods|days? |9 to 5/i.test(t) ? [0.1, 3, 0.1] : [0.1, 0.1, 3])
  const embedder: Embedder = { embed: async (_c, texts) => { if (broken) throw new Error('the provider is away'); asked.push(texts); return { vectors: texts.map(about), tokens: texts.length * 10 } } }
  const files = new MemoryDocuments()
  beforeAll(async () => {
    root = await createPgliteDatabase()
    await migrate(root)
    await applyDocumentMigrations(root)
    k = new KnowledgeStore({ root, documents: files, reader: new PureJsReader(), embedder })
    await k.create('t1', { title: 'Help Center' }, 'me')
    await k.add('t1', 'help-center', { filename: 'Returns.md', data: `---\ntags: orders, money\n---\n${manual}` }, 'me')
    await k.add('t1', 'help-center', { title: 'Opening hours', data: 'We are open from 9 to 5.' }, 'me')
  }, 60_000)
  afterAll(() => root.close())

  it('keeps documents with a title, tags and passages', async () => {
    expect((await k.documents('t1', 'help-center')).map((d) => [d.id, d.title, d.tags, d.passages])).toEqual([['opening-hours', 'Opening hours', [], 1], ['returns', 'Returns', ['orders', 'money'], 3]])
    expect(await files.exists('t1/knowledge/help-center/returns/Returns.md')).toBe(true)
  })
  it('answers with passages that can be cited', async () => {
    const r = await k.search('t1', 'help-center', 'my goods arrived damaged')
    expect(r).toMatchObject({ found: true, searched: ['keyword', 'fuzzy'], warnings: [] })
    expect(r.passages[0]).toMatchObject({ id: 'returns#2', document: 'returns', heading: 'Returns > Damaged goods', by: { keyword: { rank: 1 } } })
    expect((await k.search('t1', 'help-center', 'when are you open')).passages[0]!.id).toBe('opening-hours')
    expect(await k.search('t1', 'help-center', 'do you sponsor hackathons')).toMatchObject({ found: false, passages: [] })
  })
  it('is not seen from another workspace', async () => {
    expect(await k.list('t2')).toEqual([])
    await expect(k.search('t2', 'help-center', 'goods')).rejects.toThrow(/no knowledge base/)
    await k.create('t2', { title: 'Help Center' }, 'you')
    expect((await k.search('t2', 'help-center', 'my goods arrived damaged')).found).toBe(false)
  })
  it('stops finding a document that is off, and finds a new version under the same id', async () => {
    await k.change('t1', 'help-center', 'opening-hours', { enabled: false }, 'me')
    expect((await k.search('t1', 'help-center', 'when are you open')).found).toBe(false)
    await k.change('t1', 'help-center', 'opening-hours', { enabled: true }, 'me')
    await k.add('t1', 'help-center', { id: 'opening-hours', title: 'Opening hours', data: 'We are open day and night.' }, 'me')
    expect((await k.search('t1', 'help-center', 'when are you open')).passages[0]!.text).toBe('We are open day and night.')
  })
  it('searches by meaning once the passages have vectors, and by words when the model is away', async () => {
    await k.configure('t1', 'help-center', { settings: { embedding: { provider: 'openai', model: 'm1' }, search: { methods: ['keyword', 'meaning'] } } }, 'me')
    expect((await k.search('t1', 'help-center', 'reimburse me')).warnings[0]).toMatch(/no vectors yet/)
    expect(await k.embed('t1', 'help-center')).toEqual({ done: 4, left: 0, tokens: 40 + STRANGERS.length * 10 })
    expect(asked.at(-1)!.find((t) => t.includes('photo'))).toMatch(/^Returns > Returns > Damaged goods\n/)
    const r = await k.search('t1', 'help-center', 'reimburse me')
    expect(r.passages[0]).toMatchObject({ id: 'returns#3', by: { meaning: { rank: 1 } } })
    // the nearest passage is not an answer to a question about something else
    expect(await k.search('t1', 'help-center', 'who painted this picture', { methods: ['meaning'] })).toMatchObject({ found: false, warnings: [] })
    broken = true
    const w = await k.search('t1', 'help-center', 'damaged goods')
    broken = false
    expect(w.passages[0]!.id).toBe('returns#2')
    expect(w.warnings).toEqual(['Not searched by meaning: the provider is away'])
    // another model never uses the vectors of this one
    await k.configure('t1', 'help-center', { settings: { embedding: { provider: 'openai', model: 'm2' } } }, 'me')
    expect((await k.get('t1', 'help-center')).withoutVector).toBe(4)
    await k.configure('t1', 'help-center', { settings: { embedding: { provider: 'openai', model: 'm1' } } }, 'me')
  })
  it('compares ways of cutting and searching on questions with a known answer, and changes nothing', async () => {
    await k.addQuestion('t1', 'help-center', { question: 'can I get reimbursed', documents: ['returns'] })
    await k.addQuestion('t1', 'help-center', { question: 'when are you open', documents: ['opening-hours'] })
    await k.addQuestion('t1', 'help-center', { question: 'do you sponsor hackathons', documents: [] })
    await expect(k.addQuestion('t1', 'help-center', { question: 'x', documents: ['nope'] })).rejects.toThrow(/no document nope/)
    const before = await k.get('t1', 'help-center')
    const { ways } = await k.compare('t1', 'help-center')
    expect(ways.find((w) => w.current)!.methods).toEqual(['keyword', 'meaning'])
    expect(ways.find((w) => w.chunk.by === 'headings' && w.methods.join() === 'keyword')!.places).toEqual([0, 1, 1])
    expect(ways.find((w) => w.current)!.places[0]).toBe(1)
    expect(new Set(ways.map((w) => w.chunk.by)).size).toBe(5)
    expect(await k.get('t1', 'help-center')).toEqual(before)
  })
  it('keeps finding, ordering and staying silent apart, with the number of questions behind each', async () => {
    const words = async () => (await k.compare('t1', 'help-center')).ways.find((w) => w.chunk.by === 'headings' && w.methods.join() === 'keyword')!
    const before = await words()
    expect(before).toMatchObject({ answerable: 2, unanswerable: 1, recall: 0.5, ndcg: 0.5, mrr: 0.5, silent: 1, right: 2, reachable: [0, 1, 0] })
    // one that no document answers, and words find something for: only `silent` may notice
    await k.addQuestion('t1', 'help-center', { question: 'do you send goods to the moon', documents: [] })
    expect(await words()).toMatchObject({ answerable: 2, unanswerable: 2, recall: 0.5, ndcg: 0.5, mrr: 0.5, silent: 0.5, right: 2 })
    await k.dropQuestion('t1', 'help-center', 4)
  })
  it('asks for the passage with the sentence that answers, where one is given', async () => {
    await expect(k.addQuestion('t1', 'help-center', { question: 'x', documents: ['returns'], quotes: [{ document: 'returns', text: 'We pay nothing.' }] })).rejects.toThrow(/not in returns/)
    const [q] = (await k.addQuestion('t1', 'help-center', { question: 'goods back within days', documents: [], quotes: [{ document: 'returns', text: 'It takes  5 business days.' }] })).slice(-1)
    expect(q).toMatchObject({ documents: ['returns'], quotes: [{ document: 'returns', text: 'It takes  5 business days.', grade: 2 }] })
    await k.configure('t1', 'help-center', { settings: { search: { take: 1 } } }, 'me')
    const r = (await k.compare('t1', 'help-center')).ways.find((w) => w.chunk.by === 'headings' && w.methods.join() === 'keyword')!
    // the right document comes first, and the passage with the sentence third: not handed over, and a sort could bring it up
    expect([r.places.at(-1), r.reachable.at(-1)]).toEqual([0, 3])
    expect(r.reach! > r.recall!).toBe(true)
    await k.configure('t1', 'help-center', { settings: { search: { take: 4 } } }, 'me')
    await k.dropQuestion('t1', 'help-center', q!.id)
  })
  it('cuts again with new settings, and removes everything it kept', async () => {
    await k.configure('t1', 'help-center', { settings: { chunk: { by: 'document' }, embedding: null } }, 'me')
    expect((await k.get('t1', 'help-center')).passages).toBe(2)
    expect((await k.search('t1', 'help-center', 'damaged goods')).passages[0]!.id).toBe('returns')
    await k.remove('t1', 'help-center', 'me')
    expect(await files.list('t1/')).toEqual([])
    expect(await root.forTenant('t1').query('select 1 from knowledge_chunks')).toEqual([])
  })
  it('says when a sentence that answers runs over two passages, because then no passage can hold it', async () => {
    await k.create('t1', { title: 'Fees' }, 'me')
    await k.add('t1', 'fees', { title: 'Prices', data: '# Prices\n\n## Card\n\nThe card fee is 5.\n\n## Loan\n\nThe loan fee is 9.' }, 'me')
    await k.addQuestion('t1', 'fees', { question: 'card fee', documents: [], quotes: [{ document: 'prices', text: 'The card fee is 5.' }] })
    expect((await k.compare('t1', 'fees')).warnings).toEqual([])
    await k.addQuestion('t1', 'fees', { question: 'fee', documents: [], quotes: [{ document: 'prices', text: 'The card fee is 5.\n\n## Loan\n\nThe loan fee is 9.' }] })
    const r = await k.compare('t1', 'fees')
    expect(r.warnings).toEqual([expect.stringMatching(/^A sentence that answers a question is in no single passage/)])
    expect(r.ways.find((w) => w.current)!.places).toEqual([1, 0])
    // a document that is off has no passages at all, and that is not what the warning is about
    await k.change('t1', 'fees', 'prices', { enabled: false }, 'me')
    // what is said then is another warning: the document that answers is not searched at all
    expect((await k.compare('t1', 'fees')).warnings).toEqual([expect.stringMatching(/^2 questions are answered by a document that is switched off or was removed/)])
  })
})
