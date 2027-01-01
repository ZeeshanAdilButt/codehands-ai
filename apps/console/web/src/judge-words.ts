import { isObj, labelOf } from './readable-value'
import type { Spot } from './review-fields'

/** What judges and people say about a run, in the words of the screens. No component and no request, so it can be tested alone. */

export type Verdict = 'pass' | 'fail' | 'unsure'
export type Mark = 'pass' | 'fail' | 'cannot tell'
/** Names of icons.tsx, which this file does not load. */
type Sign = 'checkCircle' | 'xCircle' | 'help' | 'minus' | 'alertTriangle'
export interface Look { word: string; icon: Sign; tone?: 'bad' | 'warn' }

/** Good work gets no colour, as everywhere in the console: trouble is the first thing seen. */
export const SAID: Record<Verdict | Mark, Look> = {
  pass: { word: 'Good', icon: 'checkCircle' },
  fail: { word: 'Bad', icon: 'xCircle', tone: 'bad' },
  unsure: { word: 'Not sure', icon: 'help', tone: 'warn' },
  'cannot tell': { word: 'Cannot tell', icon: 'help' },
}

export const REASONS = ['wrong fact', 'missing point', 'tone', 'unsafe', 'only my taste'] as const
export type Reason = (typeof REASONS)[number]

export interface Question { id: string; question: string; must: boolean; origin?: 'person' | 'model'; needsQuote?: boolean }
export interface Answer { id: string; answer: 'yes' | 'no' | 'does not apply' | 'cannot tell'; quote: string; reason: string; proof: 'found' | 'none' | 'not in the text' | 'not shown'; agree?: number }
export interface Claim { id: string; claim: string; from: string; answer: 'supported' | 'contradicted' | 'not mentioned'; passage: string; quote: string; reason: string; proof: 'found' | 'none' | 'not in the passage'; supported: boolean }
export const isClaim = (a: Answer | Claim): a is Claim => 'claim' in a
export interface Graded {
  verdict: Verdict; reason: string | null; cached: boolean; version: number; confidence: number | null; votes: Verdict[]
  decidedBy: string[]; warnings: string[]; answers: (Answer | Claim)[] | null
}

/** How one answer looks. An answer whose quote is not in the text does not count, whatever it says, and neither does a yes that had to be shown and was not. */
export function answerLook(a: Answer, must: boolean): Look {
  if (a.proof === 'not in the text' || a.proof === 'not shown' || a.answer === 'cannot tell') return { word: 'Not sure', icon: 'help', tone: 'warn' }
  if (a.answer === 'yes') return { word: 'Yes', icon: 'checkCircle' }
  if (a.answer === 'does not apply') return { word: 'Does not apply', icon: 'minus' }
  return must ? { word: 'No', icon: 'xCircle', tone: 'bad' } : { word: 'No, a warning', icon: 'alertTriangle', tone: 'warn' }
}
export const claimLook = (c: Claim): Look => (c.supported ? { word: 'In the sources', icon: 'checkCircle' }
  : c.answer === 'contradicted' && c.proof === 'found' ? { word: 'The sources say otherwise', icon: 'xCircle', tone: 'bad' }
  : c.answer === 'not mentioned' ? { word: 'Not in the sources', icon: 'xCircle', tone: 'bad' }
  : { word: 'Not sure', icon: 'help', tone: 'warn' })

/** What to say about the words an answer rests on, when they are missing or not where it says. */
export function proofNote(a: Answer | Claim): string | undefined {
  if (isClaim(a)) return a.proof === 'not in the passage' ? 'These words are not in the source, so the answer does not count.' : undefined
  if (a.proof === 'not in the text') return 'These words are not in the text, so the answer does not count.'
  if (a.proof === 'not shown') return 'It said yes without words of the text that show it, and this question needs them, so the answer does not count.'
  return a.proof === 'none' && a.answer === 'yes' ? 'It quoted no words of the text for this yes, so nothing shows it.' : undefined
}

/** Whether the reason has to stand above the answers: nothing below it says why. Split votes are such a case, a question nobody can tell is not. */
export const needsReason = (g: Pick<Graded, 'verdict' | 'answers' | 'decidedBy'>) =>
  !g.answers || (g.verdict === 'unsure' && !g.answers.some((a) => (isClaim(a) ? claimLook(a) : g.decidedBy.includes(a.id) ? answerLook(a, true) : undefined)?.word === 'Not sure'))

// ---- how far to trust a judge ----------------------------------------------------------------------------------

export interface People { alpha: number | null; people: number; sharedRuns: number; sameMark: number; cannotTell: number; note: string }
export interface QuestionRow { id: string; question: string; must: boolean; noOnPassed: string[]; noOnFailed: string[]; onlyCatch: string[] }
export interface Calibration {
  id: string; version: number; samples: number; agreement: number | null; kappa: number | null; warning: boolean; createdAt: string
  confusion: { pass_pass: number; pass_fail: number; fail_pass: number; fail_fail: number }
  disagreements: { runId: string; human: 'pass' | 'fail'; judge: 'pass' | 'fail'; reason: string | null }[]
  unsure: number; coverage: number | null; unread: number; olderCriteria: boolean
  details: {
    unsureRuns: { runId: string; human: 'pass' | 'fail'; reason: string | null }[]; unreadRuns: { runId: string; why: string }[]
    examplesLeftOut: number; askWhy: number; questions: QuestionRow[]; people: People; trust: { note: string } | null
  } | null
}
export interface Judged { minAgreement: number; minSamples: number; currentVersion: number; latest?: Calibration | null }

/** With fewer bad runs than this, nothing shows that the judge would catch one. */
export const FEWEST_BAD = 3
/** The chance we accept of trusting a judge that is not good enough, as in `trustThreshold` of packages/quality. */
const RISK = 0.1
/** A judge that decides fewer than this share of the marked runs is not said to agree with people: the rest is not known. */
export const LEAST_DECIDED = 0.5

/** Whether `wrong` mistakes in `n` runs show an agreement of `need` or more: the exact binomial bound, not the plain share. */
export function shown(wrong: number, n: number, need: number): boolean {
  if (need <= 0) return true
  if (need >= 1) return n > 0 && wrong === 0
  let term = need ** n
  let sum = term
  for (let i = 1; i <= wrong; i++) sum += term *= ((n - i + 1) / i) * ((1 - need) / need)
  return sum <= RISK
}

/** How many more marked runs the judge has to get right before its agreement is shown. */
export function runsMissing(wrong: number, n: number, j: Pick<Judged, 'minAgreement' | 'minSamples'>): number {
  let more = 0
  while (more < 500 && (n + more < j.minSamples || !shown(wrong, n + more, j.minAgreement))) more++
  return more
}

const runs = (n: number, kind = '') => `${n.toLocaleString()} ${kind ? `${kind} ` : ''}${n === 1 ? 'run' : 'runs'}`

/** `yes`: it can be relied on. `few`: nobody can know yet. `no`: the marks speak against it. */
export interface TrustWords { level: 'yes' | 'few' | 'no'; word: string; icon: Sign; says: string; next?: string }
export function trustOf(j: Judged): TrustWords {
  const few = (word: string, says: string, next?: string): TrustWords => ({ level: 'few', word, icon: 'help', says, next })
  const no = (word: string, says: string, next?: string): TrustWords => ({ level: 'no', word, icon: 'alertTriangle', says, next })
  const c = j.latest
  if (!c) return few('Not checked yet', 'Nobody has compared this judge with what people say.', 'Mark some runs, good and bad ones, then check it.')
  if (c.olderCriteria) return few('Check it again', `The numbers are of version ${c.version}. Version ${j.currentVersion} is in use now.`, 'Check it again to see how the new version does.')
  if (!c.samples) {
    return c.unsure ? few('Not sure about any run', `It could not decide on ${c.unsure === 1 ? 'the one marked run' : `any of ${c.unsure} marked runs`}.`, 'Word the questions more clearly.')
      : few('No marked runs', 'There was no marked run to compare it with.', 'Mark some runs, good and bad ones, then check it.')
  }
  const wrong = c.confusion.pass_fail + c.confusion.fail_pass
  const bad = c.confusion.fail_pass + c.confusion.fail_fail
  // the runs it was not sure about are no agreement, so they stand in the same sentence
  const says = c.unsure ? `It agreed with people on ${c.samples - wrong} of the ${runs(c.samples, 'marked')} it decided. It was not sure about ${c.unsure === 1 ? 'one' : c.unsure.toLocaleString()} more.` : `It agreed with people on ${c.samples - wrong} of ${runs(c.samples, 'marked')}.`
  const openBad = c.details?.unsureRuns.filter((u) => u.human === 'fail').length ?? 0
  if (c.warning) return no('Do not rely on it', says, `It has to agree on ${Math.round(j.minAgreement * 100)}% or more. Look at the runs where it differs, then change the questions.`)
  if (bad >= FEWEST_BAD && c.confusion.fail_fail * 2 < bad) return no('Misses bad work', `${says} But it caught only ${c.confusion.fail_fail} of ${runs(bad, 'bad')}.`, 'Look at the bad runs it let through, then add a question that catches them.')
  const more = runsMissing(wrong, c.samples, j)
  if (more) return few('Too few marks', says, `That is too few to trust it. It needs at least ${more} more marked ${more === 1 ? 'run' : 'runs'} that it gets right.`)
  if (c.samples < (c.samples + c.unsure) * LEAST_DECIDED) return few('Decides too few runs', says, 'It decided fewer than half of the marked runs, so its agreement says little about the rest. Look at the runs it was not sure about, then word the questions more clearly.')
  if (bad < FEWEST_BAD) {
    if (openBad) {
      const open = bad
        ? `Only ${bad === 1 ? 'one of the runs it decided is' : `${bad} of the runs it decided are`} bad, and it was not sure about ${openBad === 1 ? 'one more bad run' : `${openBad} more bad runs`}.`
        : `None of the runs it decided is bad: people marked ${runs(openBad, 'bad')}, and it was not sure about ${openBad === 1 ? 'it' : 'any of them'}.`
      return few('Too few bad runs', `${says} ${open}`, 'Look at the bad runs it was not sure about and word the questions so that it can decide, or nobody knows whether it would catch one.')
    }
    return few('Too few bad runs', `${says} ${bad ? `Only ${bad === 1 ? 'one of them is' : `${bad} of them are`} bad.` : 'None of them is bad.'}`, 'Mark a few bad runs too, or nobody knows whether it would catch one.')
  }
  return { level: 'yes', word: 'Agrees with people', icon: 'checkCircle', says }
}

/**
 * The agreement with luck taken out, in a sentence. There is none when every mark and every verdict is of one kind: luck
 * alone gives full agreement then, and nothing is left to measure. Older checks stored 1 for that case.
 */
export function kappaWords(c: Calibration): string | undefined {
  const oneKind = c.samples > 0 && (c.confusion.pass_pass === c.samples || c.confusion.fail_fail === c.samples)
  return c.kappa === null || oneKind ? undefined : `With luck taken out (kappa) its agreement is ${c.kappa.toFixed(2)}. 1 is perfect, 0 is guessing.`
}

/** Below this, people agree too little for anything to be built on their marks. The usual lowest limit for Krippendorff's alpha. */
const PEOPLE_AGREE = 2 / 3
const FEWEST_SHARED = 5

/** How well people agree with each other. `low` is a reason to talk before the judge is blamed. */
export function peopleWords(p: People): { says: string; low?: boolean } {
  if (!p.people) return { says: 'There are no marks to compare yet.' }
  if (p.people === 1) return { says: 'One person marked these runs, so whether others would agree is not known. Ask a second person to mark some of the same runs.' }
  if (!p.sharedRuns) return { says: `${p.people} people marked runs, but never the same one. Mark some of the same runs to see whether you agree.` }
  const same = `${p.people} people gave the same mark on ${p.sameMark} of ${runs(p.sharedRuns)} that two or more of them marked.`
  if (p.sharedRuns < FEWEST_SHARED) return { says: `${same} That is too few to say much.` }
  if (p.alpha === null) return { says: `${same} All were the same kind, so share some of the other kind too.` }
  return p.alpha < PEOPLE_AGREE ? { says: `${same} That is little. Agree on what good means first: no judge can do better than people do with each other.`, low: true } : { says: same }
}

// ---- the text a judge reads ------------------------------------------------------------------------------------

/** A value as the judge reads it (`readable` in packages/quality), so that its quotes are found in what is shown. */
export function asRead(value: unknown, name = ''): string {
  if (value === null || value === undefined) return ''
  if (typeof value !== 'object') return name ? `${name}: ${value}` : String(value)
  return Object.entries(value).map(([k, v]) => asRead(v, [name, Array.isArray(value) ? Number(k) + 1 : k].filter((x) => x !== '').join(' '))).filter(Boolean).join('\n')
}

/** The value at `output.reply` or `input.order.lines[0]`. Undefined when it is not there, or belongs to another step. */
export function atPlace(box: { input: unknown; output: unknown }, place: string): unknown {
  const [root, ...rest] = place.match(/[^.[\]]+/g) ?? []
  if (root !== 'input' && root !== 'output') return undefined
  return rest.reduce<any>((v, k) => (v === null || v === undefined ? undefined : v[k]), box[root])
}

export interface Place { place: string; label: string; sample: string }
/** The parts of a value that can be read on their own, as places a judge understands. The whole value comes first. */
export function placesIn(value: unknown, root: 'input' | 'output'): Place[] {
  const out: Place[] = [{ place: root, label: root === 'output' ? 'All of it' : 'All that came in', sample: asRead(value) }]
  const walk = (v: unknown, place: string, name: string[]) => {
    if (!isObj(v) || name.length > 2) return
    for (const [k, x] of Object.entries(v)) {
      if (!/^[A-Za-z_][A-Za-z0-9_-]*$/.test(k) || x === null || x === undefined) continue
      const label = [...name, name.length ? labelOf(k).toLowerCase() : labelOf(k)]
      out.push({ place: `${place}.${k}`, label: label.join(', '), sample: asRead(x) })
      walk(x, `${place}.${k}`, label)
    }
  }
  walk(value, root, [])
  return out
}
/** The longest text in an output is nearly always the one that was written. */
export const longestText = (value: unknown): string => {
  const texts = placesIn(value, 'output').filter((p) => typeof atPlace({ input: null, output: value }, p.place) === 'string')
  return texts.sort((a, b) => b.sample.length - a.sample.length)[0]?.place ?? 'output'
}
/** A place in words: "output.reply" is "reply". */
export const placeWords = (place: string) => {
  const [root, ...rest] = place.split('.')
  if (root === 'nodes') return `${rest.slice(1).map((x) => labelOf(x).toLowerCase()).join(', ') || 'the result'} of the step ${rest[0]}`
  return rest.map((x) => labelOf(x).toLowerCase()).join(', ')
}

const SAME: [RegExp, string][] = [[/["\u201C\u201D\u201E\u201F\u00AB\u00BB\u2033]/, '["\u201C\u201D\u201E\u201F\u00AB\u00BB\u2033]'], [/['\u2018\u2019\u201A\u201B\u2039\u203A\u2032`\u00B4]/, "['\u2018\u2019\u201A\u201B\u2039\u203A\u2032`\u00B4]"]]
/** Where quoted words stand in a text. Spaces, line breaks and the style of quotation marks may differ, as on the server. */
export function quoteSpot(text: string, quote: string): Spot | undefined {
  const find = (q: string): Spot | undefined => {
    if (!/[\p{L}\p{N}]/u.test(q)) return undefined
    const words = q.trim().split(/\s+/).map((w) => [...w].map((c) => SAME.find(([is]) => is.test(c))?.[1] ?? c.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join(''))
    const edge = (c: string, side: '<!' | '!') => (/[\p{L}\p{N}]/u.test(c) ? `(?${side}[\\p{L}\\p{N}])` : '')
    const m = new RegExp(edge(q.trim()[0]!, '<!') + words.join('\\s+') + edge(q.trim().at(-1)!, '!'), 'u').exec(text)
    return m ? [m.index, m.index + m[0].length] : undefined
  }
  return find(quote.normalize('NFC')) ?? find(/^\s*["'\u201C\u2018](.*)["'\u201D\u2019]\s*$/s.exec(quote.normalize('NFC'))?.[1] ?? '')
}

// ---- versions --------------------------------------------------------------------------------------------------

export interface Version {
  version: number; kind: 'plain' | 'checklist' | 'sources'; prompt: string; checks: Question[]; model: string; draft: boolean
  settings: { text: string; about: string | null; passages: string | null; as: string | null; otherModels: string[]; votes: number; minConfidence: number | null }
  examples: { runId: string }[]; createdBy: string | null; createdAt: string; usedBy: string | null; usedAt: string | null
}

const count = (n: number, what: string) => `${n} ${what}${n === 1 ? '' : 's'}`
/** What one version has that the one before did not, in a few words. */
export function changedWords(was: Version | undefined, is: Version): string {
  if (!was) return is.kind === 'checklist' ? count(is.checks.length, 'question') : is.kind === 'plain' ? 'The first prompt' : 'The first version'
  const old = new Map(was.checks.map((c) => [c.id, c]))
  const kept = is.checks.filter((c) => old.has(c.id))
  const added = is.checks.length - kept.length
  const gone = was.checks.filter((c) => !is.checks.some((x) => x.id === c.id)).length
  const reworded = kept.filter((c) => old.get(c.id)!.question !== c.question).length
  const weight = kept.filter((c) => old.get(c.id)!.must !== c.must).length
  const parts = [
    was.kind !== is.kind && 'Another kind of judge',
    added && `${count(added, 'question')} added`, gone && `${count(gone, 'question')} removed`, reworded && `${count(reworded, 'question')} reworded`,
    weight && `${count(weight, 'question')} ${weight === 1 ? 'counts' : 'count'} differently`,
    is.kind === 'plain' && was.kind === 'plain' && was.prompt !== is.prompt && 'another prompt',
    (was.model !== is.model || was.settings.otherModels.join() !== is.settings.otherModels.join()) && 'another model',
    (was.settings.text !== is.settings.text || was.settings.about !== is.settings.about || was.settings.passages !== is.settings.passages) && 'reads something else',
    was.settings.as !== is.settings.as && 'reads it as someone else',
    was.settings.votes !== is.settings.votes && `asks ${is.settings.votes === 1 ? 'once' : `${is.settings.votes} times`}`,
    was.examples.length !== is.examples.length && `${count(is.examples.length, 'example')} shown`,
  ].filter((x): x is string => !!x)
  const line = parts.join(', ')
  return line ? line[0]!.toUpperCase() + line.slice(1) : 'Nothing changed'
}

/** The reason of a checklist judge, in which the server writes each answer small after its question. */
export const reasonWords = (reason: string) => reason.replace(/\? (yes|no|does not apply|cannot tell)\./g, (_, a: string) => `? ${a === 'cannot tell' ? 'Not sure' : a[0]!.toUpperCase() + a.slice(1)}.`)

/** The runs an answer of the server names, so a screen can link to them. */
export const runsNamed = (message: string): string[] => [...new Set(message.match(/\brun_[A-Za-z0-9]+/g) ?? [])]

/**
 * Why the server would not put a version in use: the bad runs that lose every question that caught them, and whether a
 * question goes that no version was tried with on a bad run. Undefined when it refused for another reason.
 */
export function refusedUse(message: string): { runs: string[]; untried: boolean } | undefined {
  const [runs, untried] = [runsNamed(message), /no version was tried with/.test(message)]
  return runs.length || untried ? { runs, untried } : undefined
}
