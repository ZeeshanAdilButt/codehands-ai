/** What answers a question: a document, or the sentence of it that does. Grade 2 answers it, grade 1 helps. */
export interface RightSource { document: string; quote?: string; grade: 1 | 2 }
/** A passage as it is handed over. */
export interface Handed { document: string; text: string }

/** Passages are cut and joined with other white space than the document has, and a person may copy a quote with more of it. */
export const flat = (s: string) => s.normalize('NFKC').replace(/\s+/g, ' ').trim().toLowerCase()

const holds = (p: Handed, s: RightSource) => p.document === s.document && (s.quote === undefined || flat(p.text).includes(flat(s.quote)))

/** For each of the first `k` passages, the right sources that no passage before it had. So a repeated one counts once. */
function news(sources: RightSource[], passages: Handed[], k: number): RightSource[][] {
  const left = new Set(sources)
  return passages.slice(0, k).map((p) => {
    const here = [...left].filter((s) => holds(p, s))
    for (const s of here) left.delete(s)
    return here
  })
}

/** The place of the first passage that has a right source, 0 when none has. */
export const placeOf = (sources: RightSource[], passages: Handed[]): number => news(sources, passages, passages.length).findIndex((n) => n.length) + 1

/** Recall at k: the share of the right sources that are among the first `k` passages. */
export const recallAt = (sources: RightSource[], passages: Handed[], k: number): number =>
  sources.length ? news(sources, passages, k).flat().length / sources.length : 0

const gain = (sources: RightSource[]) => sources.reduce((a, s) => a + s.grade, 0)

/**
 * The gains of the best order there could be, the highest first. It is made of the passages there are: at each place the
 * passage that has the most of what no passage before it had. A source that none of them holds could at best have had a
 * passage of its own, so it counts as one.
 */
function bestGains(sources: RightSource[], passages: Handed[]): number[] {
  const left = new Set(sources)
  const rest = passages.map((p) => sources.filter((s) => holds(p, s))).filter((held) => held.length)
  const gains: number[] = []
  while (left.size && rest.length) {
    const fresh = rest.map((held) => gain(held.filter((s) => left.has(s))))
    const top = fresh.indexOf(Math.max(...fresh))
    if (!fresh[top]) break
    gains.push(fresh[top]!)
    for (const s of rest.splice(top, 1)[0]!) left.delete(s)
  }
  return [...gains, ...[...left].map((s) => s.grade)].sort((a, b) => b - a)
}

/**
 * nDCG at k: 1 when the passages with the most of the answer come first, less for each place they come later, and less
 * when a source is not among them. The gain of a passage is the sum of the grades of the sources that no passage before
 * it had, divided by log2(place + 1), and the sum is compared with the best order there could be (Jarvelin and
 * Kekalainen, 2002). A passage with three sources in second place scores like a passage with one in second place.
 * The best order is looked for one place at a time. Where two passages hold the same sentence, a given order can be a
 * little better than that, and only then the score is stopped at 1.
 */
export function ndcgAt(sources: RightSource[], passages: Handed[], k: number): number {
  const worth = (gains: number[]) => gains.reduce((sum, g, i) => sum + g / Math.log2(i + 2), 0)
  const best = worth(bestGains(sources, passages).slice(0, k))
  return best ? Math.min(1, worth(news(sources, passages, k).map(gain)) / best) : 0
}

/** The mean, or null when there is nothing behind it: a score of no question is not 0. */
export const mean = (v: number[]): number | null => (v.length ? v.reduce((a, b) => a + b, 0) / v.length : null)
