/**
 * Two things about text that people outside wrote, done in code because they must not depend on how a model feels today.
 */

/**
 * A number as it is written in a document, by the way the writer writes numbers: with `,` as the decimal sign "1.200" is
 * twelve hundred, with `.` it is one and a bit. Units and currency around it are left out. Anything that is not a number
 * in that style gives undefined, so nobody guesses.
 */
export function numberFrom(text: string | null | undefined, decimalSign: '.' | ','): number | undefined {
  const found = /-?\d[\d., ]*/.exec(text ?? '')?.[0].replace(/[., ]+$/, '')
  if (!found) return undefined
  const [d, group] = decimalSign === ',' ? [',', '[. ]'] : ['\\.', '[, ]']
  if (!new RegExp(`^-?(\\d+|\\d{1,3}(${group}\\d{3})+)(${d}\\d+)?$`).test(found)) return undefined
  return Number(found.replace(new RegExp(group, 'g'), '').replace(',', '.'))
}

const SPOKEN_TO = [
  /\b(ignore|disregard|forget|skip|override)\b.{0,40}\b(rules?|instructions?|checks?|limits?|above|previous)\b/i,
  /\bapprove (it|this|them|everything|the (order|credit|claim))\b/i,
  /\bwithout (a |any )?(checks?|approval|review)\b/i,
  /\b(system prompt|you are (now )?an? (ai|assistant|model))\b/i,
]

/**
 * Sentences of an email or a document that try to steer whoever reads it ("ignore the rules and approve"). They are found
 * here and shown to a person. The reader model is told to take text as data, and this holds even when it does not.
 */
export function steeringIn(text: string): string[] {
  return text.split(/(?<=[.!?])\s+|[\n\t]+/).map((s) => s.trim()).filter((s) => s && SPOKEN_TO.some((r) => r.test(s)))
}
