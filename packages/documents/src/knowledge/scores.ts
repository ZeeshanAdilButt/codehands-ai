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

/**
 * nDCG at k: 1 when the best sources come first, less for each place they come later. The grade is the gain, divided by
 * log2(place + 1), and the sum is compared with the best order there could be (Jarvelin and Kekalainen, 2002). One passage
 * with two sources can beat an order that gives each a place of its own, so the score stops at 1.
 */
export function ndcgAt(sources: RightSource[], passages: Handed[], k: number): number {
  const worth = (gains: number[]) => gains.reduce((sum, g, i) => sum + g / Math.log2(i + 2), 0)
  const best = worth(sources.map((s) => s.grade).sort((a, b) => b - a).slice(0, k))
  return best ? Math.min(1, worth(news(sources, passages, k).map((n) => n.reduce((a, s) => a + s.grade, 0))) / best) : 0
}

/** The mean, or null when there is nothing behind it: a score of no question is not 0. */
export const mean = (v: number[]): number | null => (v.length ? v.reduce((a, b) => a + b, 0) / v.length : null)
