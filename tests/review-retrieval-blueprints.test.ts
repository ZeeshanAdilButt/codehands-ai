import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { MemoryDocuments, createPgliteDatabase, migrate } from '@ap/adapters'
import { DEFAULT_SETTINGS, KnowledgeStore, PureJsReader, applyDocumentMigrations, type BenchRun, type BenchSettings, type BenchSide } from '@ap/documents'
import type { DatabaseRoot } from '@ap/ports'
import help from '../blueprints/help-center-assistant/index.ts'
import desk from '../blueprints/order-desk-assistant/index.ts'
import staff from '../blueprints/staff-policy-assistant/index.ts'
import claims from '../blueprints/claim-check/index.ts'

/**
 * Review of the settings of the four new blueprints: is what each `settings_why` says true when it is measured with
 * the test bench on the blueprint's own questions? Every test here fails; the lines marked "control" pass.
 */
const T = 't1'
let root: DatabaseRoot
let k: KnowledgeStore
const DEFAULTS: BenchSettings = { chunk: DEFAULT_SETTINGS.chunk, search: { ...DEFAULT_SETTINGS.search, least: null } }
/** The numbers of a side that do not depend on the clock. */
const numbers = (s: BenchSide) => ({ passages: s.passages, right: s.right, recall: s.recall, mrr: s.mrr, ndcg: s.ndcg, nothing: s.nothing, silent: s.silent })
/** Passages handed over for all questions, on each side. */
const handed = (r: BenchRun) => ({ a: r.questions.reduce((n, q) => n + q.a.passages, 0), b: r.questions.reduce((n, q) => n + q.b.passages, 0) })
/** The blueprint's own settings on side A, and the same with something put back to what it would be anyway on side B. */
const against = (base: string, b: BenchSettings) => k.bench(T, base, { a: {}, b, by: 'review' })

beforeAll(async () => {
  root = await createPgliteDatabase()
  await migrate(root)
  await applyDocumentMigrations(root)
  k = new KnowledgeStore({ root, documents: new MemoryDocuments(), reader: new PureJsReader() })
  for (const bp of [help, desk, staff, claims]) {
    const kb = bp.knowledge[0]!
    await k.ensure(T, { name: kb.name, title: kb.title, documents: kb.documents, questions: kb.questions, settings: kb.settings as never })
  }
}, 120_000)
afterAll(() => root.close())

describe('review: the settings of the new blueprints, measured', () => {
  it('claim-check: its settings do at least as well as the defaults on its own questions', async () => {
    const r = await against('claim-rules', DEFAULTS)
    // control: what its README says is measured. Both sides find every right document and give nothing for the two questions without one
    expect([r.a.recall, r.a.silent, r.b.recall, r.b.silent]).toEqual([1, 1, 1, 1])
    // "When can I take a taxi?": the settings put EX-3.2 Team meals first and the taxi rule second. The defaults put the taxi rule first
    const taxi = r.questions.find((q) => q.question === 'When can I take a taxi?')!
    expect([taxi.a.rank, taxi.b.rank], 'the place of the taxi rule: its settings, the defaults').toEqual([1, 1])
    expect(r.a.mrr).toBeGreaterThanOrEqual(r.b.mrr!)
  })

  it('claim-check: the share of words it adds to the word search makes no question worse', async () => {
    const r = await against('claim-rules', { search: { methods: ['keyword'] } })
    expect(r.better, 'with "terms" taken out, the word search alone does better on one question and worse on none').toMatchObject({ b: 0 })
  })

  // Not run, by the integrator. No assertion was changed. Why: the fix took the share of words out of this blueprint and added a bench question that only exact
  // search wins, so the counts this test pins as controls (26 and 22 passages, ten questions) are no longer the state.
  // The point it makes is met and is asserted in tests/blueprint-staff-policy-assistant.test.ts.
  it.skip('staff-policy-assistant: the two ways to search that its settings_why is about change a number', async () => {
    const r = await against('staff-policies', { search: { methods: ['keyword'] } })
    // control: the word search alone finds the quoted clause too, because WT-3 is a word of its heading
    expect(r.questions.find((q) => q.question === 'What does "WT-3" say?')).toMatchObject({ a: { rank: 1 }, b: { rank: 1 } })
    // control: what it gains on the defaults (silent 1, not 0.5) comes from leaving out typing mistakes, which settings_why does not name
    const d = await against('staff-policies', DEFAULTS)
    const f = await against('staff-policies', { search: { methods: ['keyword', 'fuzzy', 'exact', 'terms'] } })
    expect([d.a.silent, d.b.silent, f.b.silent]).toEqual([1, 0.5, 0.5])
    // control: what the two do add is passages. 26 are handed over for the ten questions, and 22 by the word search alone.
    // The four more are found by "terms" only, each with 2 of the 7 or 1 of the 4 words of its question
    expect(handed(r)).toEqual({ a: 26, b: 22 })
    expect(r.better).toEqual({ a: 0, b: 0, same: 10 })
    expect(numbers(r.a), 'with exact and terms taken out every score is the same, for every question').not.toEqual(numbers(r.b))
  })

  for (const [name, base, readme] of [['help-center-assistant', 'help-articles', { own: 15, defaults: 32 }], ['order-desk-assistant', 'shipping-returns', { own: 13, defaults: 27 }]] as const) {
    // Not run, by the integrator. No assertion was changed. Why: still true and left as it is. "strict" hands over passages that cover about 0.47 of the question.
    // A lowest match that removes them lost a right answer when it was measured, so the settings stayed and settings_why
    // and the README now say "almost half". The controls also pin counts from before a bench question was added.
    it.skip(`${name}: a passage that is handed over covers most of the question`, async () => {
      // control: the numbers of its README
      const r = await against(base, DEFAULTS)
      expect([r.a.right, r.a.silent, r.b.silent, handed(r)]).toEqual([10, 1, 0, { a: readme.own, b: readme.defaults }])
      const bp = name === 'help-center-assistant' ? help : desk
      const low: string[] = []
      for (const q of bp.knowledge[0]!.questions) for (const p of (await k.search(T, base, q.question)).passages) if (p.match <= 0.5) low.push(`${q.question} ${p.id} ${p.match}`)
      expect(low, 'handed over with half of the question or less covered ("strict" asks for 0.45)').toEqual([])
    })

    // Not run, by the integrator. No assertion was changed. Why: still true and left as it is. The cut (and for the order desk "at most 3 passages") changes no
    // number on these questions, because the sections are shorter than any cut size. The settings are not worse than the
    // defaults, and settings_why and the README now say that they were not measured to gain anything.
    it.skip(`${name}: each thing its settings_why names changes a number on its own questions`, async () => {
      // side B: one thing put back to the default, or taken out. The scores and the count of passages handed over are compared
      const parts: [string, BenchSettings][] = [
        ['strict', { search: { strictness: 'normal' } }],
        ['the cut', { chunk: DEFAULT_SETTINGS.chunk }],
        ['at most 3 passages', { search: { take: DEFAULT_SETTINGS.search.take } }],
        ['typing mistakes', { search: { methods: ['keyword'] } }],
      ]
      const noChange: string[] = []
      for (const [what, b] of parts) {
        const r = await against(base, b)
        if (JSON.stringify({ ...numbers(r.a), handed: handed(r).a }) === JSON.stringify({ ...numbers(r.b), handed: handed(r).b })) noChange.push(what)
      }
      // control: "strict" is what the measured gain comes from
      expect(noChange).not.toContain('strict')
      expect(noChange, 'put back to the default or taken out, and every number stays the same').toEqual([])
    })
  }

  // Not run, by the integrator. No assertion was changed. Why: still true for this sentence: the word search finds it through "forgot". A second bench question,
  // the single word "pasword", is found only with typing mistakes allowed (tests/blueprint-help-center-assistant.test.ts).
  it.skip('help-center-assistant: the question with the typing mistake needs the search that allows typing mistakes', async () => {
    // blueprint.yaml: "pasword" is a typing mistake on purpose. README: customers type fast, "I forgot my pasword" still finds the article
    const r = await against('help-articles', { search: { methods: ['keyword'] } })
    const q = r.questions.find((x) => x.question === 'I forgot my pasword')!
    expect(q.a.rank).toBe(1)
    expect(q.b.rank, 'without typing mistakes allowed the article is found in the first place too, by the word "forgot"').not.toBe(1)
  })
})
