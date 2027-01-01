import { z } from 'zod'
import { InputError, stableStringify } from '@ap/core'
import { defineComponent } from '../define.ts'

const at = (v: unknown, path: string | undefined): unknown => (path ? path.split('.').reduce<unknown>((x, k) => (x === null || x === undefined ? undefined : (x as Record<string, unknown>)[k]), v) : v)
const isRecord = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v)
/** What counts as no answer. "cannot tell" is how the step that judges a text says it. */
const silent = (v: unknown) => v === null || v === undefined || (typeof v === 'string' && ['', 'cannot tell'].includes(v.trim().toLowerCase())) || (Array.isArray(v) && !v.length)
/** Two answers that read the same: spaces and capitals do not count, nor the order of a list. Any other character does. */
const plain = (v: unknown): string => (Array.isArray(v) ? `[${v.map(plain).sort().join(' | ')}]` : isRecord(v) ? stableStringify(v) : String(v).trim().replace(/\s+/g, ' ').toLowerCase())
const shown = (v: unknown): string => (Array.isArray(v) ? v.map(shown).join(', ') : isRecord(v) ? JSON.stringify(v) : String(v))

/** The answers of one source by question: a record, or a list of { question or id, answer } such as a judge gives. */
function answersOf(source: string, v: unknown): Map<string, unknown> {
  if (v === null || v === undefined) return new Map()
  if (isRecord(v)) return new Map(Object.entries(v))
  if (!Array.isArray(v)) throw new InputError(`what "${source}" gave is not a set of answers`)
  return new Map(v.map((a, i) => {
    const key = isRecord(a) ? a.question ?? a.id : undefined
    if (!isRecord(a) || typeof key !== 'string' || !('answer' in a)) throw new InputError(`answer ${i + 1} of "${source}" has no question and answer`)
    return [key, a.answer]
  }))
}

/** Lays the answers of several sources side by side. It picks no winner and makes no average: that is for a person, or for a rule after it. */
export default defineComponent({
  kind: 'code',
  name: 'code/compare-answers',
  description: 'Puts the answers of several sources to the same questions side by side and says for each question whether they agree, differ, only one answers (alone) or nobody does (silent). It picks no winner and makes no average. Map each source to an input named after it, such as `register: $.nodes.ask.result`; an answer set is a record (question to answer) or a list of { question, answer }. Sources that come as a list, such as documents after code/gather, go into `sources`, with `name` as the field that names each one. `differCount` is there for a rule.',
  config: z.object({
    questions: z.array(z.string().min(1)).default([]).meta({ title: 'Questions to compare', description: 'One in each line. Without any, every question that a source answers.' }),
    path: z.string().optional().meta({ title: 'Field that holds the answers', description: 'Only when a source gives more than its answers, such as fields.' }),
    name: z.string().optional().meta({ title: 'Field that names a source', description: 'Only for sources that come as a list, such as filename.' }),
    within: z.number().min(0).default(0).meta({ title: 'Numbers may differ by' }),
  }),
  input: z.object({ sources: z.array(z.any()).nullish() }).catchall(z.any()),
  output: z.object({
    rows: z.array(z.object({
      question: z.string(),
      status: z.enum(['agree', 'differ', 'alone', 'silent']),
      answers: z.array(z.object({ source: z.string(), answer: z.any() })),
      /** Sources that gave no answer. */
      silent: z.array(z.string()),
    })),
    sources: z.array(z.string()),
    agreeCount: z.number(),
    differCount: z.number(),
    aloneCount: z.number(),
    silentCount: z.number(),
    /** A sentence for each question where they differ, for the person who settles it. */
    why: z.array(z.string()),
  }),
  check: ({ in: given }) => (Object.keys(given).length ? [] : ['it has no source: map each one to an input named after it']),
  async run({ input, config }) {
    const { sources: listed, ...named } = input
    const all: [string, unknown][] = [
      ...Object.entries(named),
      ...(listed ?? []).map((s, i): [string, unknown] => [String(at(s, config.name ?? '-') ?? `source ${i + 1}`), s]),
    ]
    const sources = new Map<string, Map<string, unknown>>()
    for (const [name, v] of all) {
      // two files can have one name, and neither may hide the other
      let id = name
      for (let n = 2; sources.has(id); n++) id = `${name} (${n})`
      sources.set(id, answersOf(id, at(v, config.path)))
    }
    const questions = config.questions.length ? config.questions : [...new Set([...sources.values()].flatMap((a) => [...a.keys()]))]
    const rows = questions.map((question) => {
      const given = [...sources].map(([source, a]) => ({ source, answer: a.get(question) ?? null }))
      const answers = given.filter((a) => !silent(a.answer))
      const numbers = answers.map((a) => a.answer).filter((v): v is number => typeof v === 'number')
      const close = numbers.length === answers.length && Math.max(...numbers) - Math.min(...numbers) <= config.within + Number.EPSILON * Math.max(...numbers.map(Math.abs))
      const status = !answers.length ? 'silent' as const : answers.length === 1 ? 'alone' as const : close || new Set(answers.map((a) => plain(a.answer))).size === 1 ? 'agree' as const : 'differ' as const
      return { question, status, answers, silent: given.filter((a) => silent(a.answer)).map((a) => a.source) }
    })
    const count = (s: string) => rows.filter((r) => r.status === s).length
    return {
      rows, sources: [...sources.keys()], agreeCount: count('agree'), differCount: count('differ'), aloneCount: count('alone'), silentCount: count('silent'),
      why: rows.filter((r) => r.status === 'differ').map((r) => `${r.question}: ${r.answers.map((a) => `${a.source} says ${shown(a.answer)}`).join(', ')}`),
    }
  },
})
