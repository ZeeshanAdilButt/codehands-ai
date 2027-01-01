import { CUTS, wayNames, type Chunking, type Way } from './knowledge'

export interface Question { id: number; question: string; documents: string[]; quotes: { document: string; text: string }[] }
export interface Scored {
  chunk: Chunking; methods: Way[]; rerank: string | null; context: boolean; current: boolean; passages: number
  right: number; answerable: number; unanswerable: number
  recall: number | null; ndcg: number | null; silent: number | null; reach: number | null
  places: number[]; reachable: number[]
}
export interface Compared { questions: Question[]; warnings: string[]; ways: Scored[]; asked?: { model: string; calls: number; failed: number; tokens: number; costUsd: number } }

/** With fewer questions than this a difference is easily chance. */
const ENOUGH = 20
/** One question more or less says nothing. */
const CLEAR = 2
const questions = (n: number) => `${n} ${n === 1 ? 'question' : 'questions'}`
const sameSearch = (a: Scored, b: Scored) => a.chunk.by === b.chunk.by && a.context === b.context && a.methods.join() === b.methods.join()

/** Whether this way was searched without the lines of context that the knowledge base has. */
export const withoutLines = (w: Scored, ways: Scored[]) => !w.context && ways.some((x) => x.context && x.chunk.by === w.chunk.by)
const nameOf = (w: Scored, ways: Scored[]) => `"${CUTS[w.chunk.by][0]}, searched by ${wayNames(w.methods).toLowerCase()}${w.rerank ? `, sorted again by ${w.rerank}` : ''}${withoutLines(w, ways) ? ', without the lines of context' : ''}"`

/** Questions that `b` got right and `a` did not, and the other way round. */
function between(a: Scored, b: Scored) {
  return { won: b.places.filter((p, i) => p && !a.places[i]).length, lost: a.places.filter((p, i) => p && !b.places[i]).length }
}
const quiet = (w: Scored, asked: Question[]) => w.places.filter((p, i) => p && !asked[i]!.documents.length).length

/** The way that is clearly better than the one in use, if there is one. The first of equals, so a free one before a paid one. */
export function better(r: Compared): Scored | undefined {
  const now = r.ways.find((w) => w.current)
  const best = r.ways.reduce((a, b) => (b.right > a.right ? b : a), now ?? r.ways[0]!)
  return now && best.right - now.right >= CLEAR ? best : undefined
}

/** What the scores say, in sentences: which way is better, by how much, and how far to trust it. */
export function verdict(r: Compared): string[] {
  const n = r.questions.length
  const now = r.ways.find((w) => w.current)
  if (!now) return []
  const say: string[] = []
  const best = better(r)
  if (best) {
    const { lost } = between(now, best)
    say.push(`${nameOf(best, r.ways)} did better: ${best.right} of ${questions(n)} right, and what is in use now ${now.right}.${lost ? ` It got ${questions(lost)} wrong that ${lost === 1 ? 'is' : 'are'} right now.` : ''}`)
    const less = quiet(now, r.questions) - quiet(best, r.questions)
    if (less > 0) say.push(`It also gives passages for ${questions(less)} that no document answers, where nothing is given now. A wrong answer can cost more than none.`)
  } else {
    const most = Math.max(...r.ways.map((w) => w.right))
    say.push(most > now.right ? `No way is clearly better. One got one question more right, which can be chance. What is in use now got ${now.right} of ${n}.` : `No other way did better than what is in use now: ${now.right} of ${questions(n)} right.`)
  }
  if (n < ENOUGH) say.push(`${n === 1 ? 'One question is' : `${n} questions are`} few, so take this as a hint. From about ${ENOUGH} real questions the numbers begin to tell something.`)
  return say
}

/** Whether a model that sorts the passages again could help, or whether the one that was asked did. */
export function sorting(r: Compared): string[] {
  const now = r.ways.find((w) => w.current)
  const tried = r.ways.find((w) => w.rerank)
  const plain = tried ? r.ways.find((w) => !w.rerank && sameSearch(w, tried)) : now
  if (!plain) return []
  const open = (i: number) => !r.questions[i]!.documents.length
  const wrong = plain.places.flatMap((p, i) => (p ? [] : [i]))
  const low = wrong.filter((i) => !open(i) && plain.reachable[i]).length
  const loud = wrong.filter(open).length
  const absent = wrong.length - low - loud
  const say: string[] = []
  if (tried) {
    const { won, lost } = between(plain, tried)
    const change = won || lost ? `${questions(won)} became right and ${lost} wrong` : 'it changed no question'
    say.push(won - lost >= CLEAR ? `Sorting again by ${tried.rerank} helps here: ${change}.` : lost - won >= CLEAR ? `Sorting again by ${tried.rerank} makes it worse here: ${change}.` : `Sorting again by ${tried.rerank} makes no clear difference: ${change}.`)
  } else if (low + loud === 0) {
    say.push(wrong.length ? 'A model that sorts the passages again cannot help with what is wrong here.' : 'Everything is right already, so a model that sorts the passages again has nothing to add.')
  } else {
    const why = [low ? `for ${low} the right passage is found, but too far down` : '', loud ? `for ${loud} passages are given although no document answers` : ''].filter(Boolean).join(', and ')
    say.push(`A model that sorts the passages again could help with at most ${low + loud} of ${questions(r.questions.length)}: ${why}. Whether it does, only a try can tell.`)
  }
  if (absent) say.push(`For ${questions(absent)} the right passage is not found at all, and no sorting changes that. Another way of cutting, search by meaning or a line of context can.`)
  return say
}
