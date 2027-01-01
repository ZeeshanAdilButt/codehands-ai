import { CHECKLIST_SYSTEM, checklistAnswerSchema, checklistPrompt, checklistSchema, type Check } from '@ap/core'
import { CLAIMS_SCHEMA, CLAIMS_SYSTEM, SUPPORT_SCHEMA, SUPPORT_SYSTEM } from './claims.ts'
import { MOST_EXAMPLES, type JudgeExample } from './examples.ts'
import { COMPARE_SCHEMA, COMPARE_SYSTEM } from './pairwise.ts'
import { QualityError, iso } from './util.ts'

/**
 * `plain`: one prompt, pass or fail. `checklist`: small yes or no questions. `sources`: every claim of the text against the
 * passages the run kept.
 */
export type JudgeKind = 'plain' | 'checklist' | 'sources'

export interface JudgeCheck extends Check {
  /** Who wrote it. A question of a person cannot be dropped in silence while it catches something no other one does. */
  origin: 'person' | 'model'
}

/** What a new version can say. Exactly one of `prompt`, `checks` and `passages`, which also decides the kind. */
export interface VersionInput {
  prompt?: string
  checks?: { id: string; question: string; must?: boolean; needsQuote?: boolean; origin?: 'person' | 'model' }[]
  /** Where the run keeps the passages the text was written from, such as `input.articles` or `nodes.find.passages`. */
  passages?: string
  /** The text to judge: `output` or a place in it, such as `output.body`. */
  text?: string
  /** What the text answers or has to fit. `input` when left out; null for none. */
  about?: string | null
  /** Whose eyes to read it with, such as "a customer who is new to this". */
  as?: string
  model?: string
  /** More models to ask. The votes go round the judge's model and these. */
  otherModels?: string[]
  votes?: number
  /** With several votes: the share that has to agree before the judge decides. Below it the result is unsure. */
  minConfidence?: number
  /** How many runs that people marked to show as examples, half of them good and half bad. */
  examples?: number
  /** Keep a version that is only a new prompt as a draft too. */
  draft?: boolean
}

export interface VersionSettings {
  text: string
  about: string | null
  passages: string | null
  as: string | null
  otherModels: string[]
  votes: number
  minConfidence: number | null
}

/** One question to the model, as it was worded when the version was made. */
export interface Ask {
  step: 'judge' | 'claims' | 'compare'
  system: string
  schema: unknown
}

export interface JudgeVersion {
  version: number
  kind: JudgeKind
  prompt: string
  checks: JudgeCheck[]
  model: string
  asks: Ask[]
  settings: VersionSettings
  examples: JudgeExample[]
  /** Not in use yet: a person has to use it. */
  draft: boolean
  createdBy: string | null
  createdAt: string
  usedBy: string | null
  usedAt: string | null
}

export const DEFAULT_JUDGE_SYSTEM =
  'You are a strict reviewer of one step of an automated workflow. Decide whether the step output is correct for its input. ' +
  'Answer with JSON: {"verdict": "pass" or "fail", "reason": "one short sentence"}.'
const PLAIN_SCHEMA = { type: 'object', properties: { verdict: { enum: ['pass', 'fail'] }, reason: { type: 'string' } }, required: ['verdict'] }
const PLAIN_ASKS: Ask[] = [{ step: 'judge', system: DEFAULT_JUDGE_SYSTEM, schema: PLAIN_SCHEMA }]

const PLACE = /^(?:input|output|nodes\.[A-Za-z0-9_-]+)(?:[.[].+)?$/
const MOST_VOTES = 5

/** Everything of a version but its number, its examples and who made it. Throws with what has to be changed. */
export function readVersion(v: VersionInput, fallbackModel: string): Pick<JudgeVersion, 'kind' | 'prompt' | 'checks' | 'model' | 'asks' | 'settings'> {
  const bad = (why: string): never => { throw new QualityError(400, why) }
  const given = [v.prompt !== undefined, v.checks !== undefined, v.passages !== undefined].filter(Boolean).length
  if (given !== 1) bad('give a judge one of these: a prompt, a list of checks, or the place of the passages')
  const kind: JudgeKind = v.checks ? 'checklist' : v.passages !== undefined ? 'sources' : 'plain'

  const otherModels = v.otherModels ?? []
  const votes = v.votes ?? Math.max(1, otherModels.length + 1)
  if (!Number.isInteger(votes) || votes < 1 || votes > MOST_VOTES) bad(`votes is a whole number from 1 to ${MOST_VOTES}`)
  if (votes < otherModels.length + 1) bad(`${votes} ${votes === 1 ? 'vote does' : 'votes do'} not reach all ${otherModels.length + 1} models`)
  if (v.minConfidence !== undefined && !(v.minConfidence > 0 && v.minConfidence <= 1)) bad('minConfidence is a share of the votes, above 0 and at most 1')
  if (v.minConfidence !== undefined && votes < 2) bad('minConfidence needs more than one vote')
  const examples = v.examples ?? 0
  if (!Number.isInteger(examples) || examples < 0 || examples > MOST_EXAMPLES || examples % 2) bad(`examples is an even number up to ${MOST_EXAMPLES}, half of them good and half bad`)
  if (kind === 'sources' && (votes > 1 || examples)) bad('a judge that checks claims against passages asks once and takes no examples')
  if (kind === 'plain' && (v.text || v.about || v.as)) bad('text, about and as belong to a judge with checks; a prompt shows {{input}} and {{output}} itself')

  const settings: VersionSettings = {
    text: v.text?.trim() || 'output', about: v.about === null ? null : v.about?.trim() || 'input', passages: v.passages?.trim() ?? null,
    as: v.as?.trim() || null, otherModels, votes, minConfidence: v.minConfidence ?? null,
  }
  for (const [name, place] of [['about', settings.about], ['passages', settings.passages]] as const) {
    if (place !== null && !PLACE.test(place)) bad(`${name} is a place in the run: input, output or nodes.<step>, such as "input.articles"`)
  }
  if (!/^output(?:[.[].+)?$/.test(settings.text)) bad('text is output or a place in it, such as "output.body"')

  const base = { kind, model: v.model?.trim() || fallbackModel, settings }
  if (kind === 'plain') {
    if (!/\{\{\s*(output|input)/.test(v.prompt!)) bad('the judge prompt must show the judge the box output ({{output}}) and usually the input ({{input}})')
    return { ...base, prompt: v.prompt!, checks: [], asks: PLAIN_ASKS }
  }
  // the prompt of the other kinds is made from their parts; this copy is for reading, and for an older version of the program
  if (kind === 'sources') {
    return {
      ...base, checks: [], prompt: 'Does everything that the output claims follow from the input?\nInput: {{input}}\nOutput: {{output}}',
      asks: [{ step: 'claims', system: CLAIMS_SYSTEM, schema: CLAIMS_SCHEMA }, { step: 'judge', system: SUPPORT_SYSTEM, schema: SUPPORT_SCHEMA }],
    }
  }
  const read = checklistSchema.safeParse(v.checks)
  if (!read.success) return bad(`these checks cannot be used: ${read.error.issues.map((i) => `${i.path.length ? `check ${Number(i.path[0]) + 1}: ` : ''}${i.message}`).join('; ')}`)
  const checks = read.data.map((c, i): JudgeCheck => ({ ...c, origin: v.checks![i]!.origin === 'model' ? 'model' : 'person' }))
  return {
    ...base, checks, prompt: checklistPrompt({ checks, text: '{{output}}', about: '{{input}}' }),
    asks: [
      { step: 'judge', system: settings.as ? `${CHECKLIST_SYSTEM}\nRead the text as ${settings.as} would.` : CHECKLIST_SYSTEM, schema: checklistAnswerSchema(checks) },
      { step: 'compare', system: COMPARE_SYSTEM, schema: COMPARE_SCHEMA },
    ],
  }
}

/** Only another text for a judge that is only a text: the one change that is in use at once, as it always was. */
export const isOnlyPrompt = (v: VersionInput) => v.prompt !== undefined && !v.draft && Object.entries(v).every(([k, x]) => k === 'prompt' || x === undefined || x === false)
export const wasOnlyPrompt = (v: JudgeVersion) => v.kind === 'plain' && v.settings.votes === 1 && !v.examples.length

/** A row of `judge_versions`. One from before versions kept more than a prompt reads as what it was asked with then. */
export function toVersion(r: Record<string, any>, judgeModel: string): JudgeVersion {
  return {
    version: r.version, kind: r.kind, prompt: r.prompt, checks: r.checks ?? [], model: r.model ?? judgeModel, asks: r.asks ?? PLAIN_ASKS,
    settings: { text: 'output', about: 'input', passages: null, as: null, otherModels: [], votes: 1, minConfidence: null, ...(r.settings ?? {}) },
    examples: r.examples ?? [], draft: r.draft === true, createdBy: r.created_by ?? null, createdAt: iso(r.created_at)!, usedBy: r.used_by ?? null, usedAt: iso(r.used_at),
  }
}
