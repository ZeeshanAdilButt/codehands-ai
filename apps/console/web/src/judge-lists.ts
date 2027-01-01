import type { Question, Version } from './judge-words'

/** Ready checklists for open texts, and what the form sends. Each question is worded so that yes is the good answer. */

export interface ReadyList { id: string; name: string; about: string; checks: Omit<Question, 'id'>[] }

export const READY_LISTS: ReadyList[] = [
  {
    id: 'lesson', name: 'Lesson', about: 'A text that teaches somebody something',
    checks: [
      { question: 'Does it say near the start what the reader will be able to do?', must: true },
      { question: 'Is every new word explained where it is first used?', must: true },
      { question: 'Is there at least one worked example?', must: true },
      { question: 'Can each step be followed with only what was explained before it?', must: true },
      { question: 'Is there something for the reader to do or to answer?', must: false },
    ],
  },
  {
    id: 'reply', name: 'Customer reply', about: 'An answer to somebody who wrote in',
    checks: [
      { question: 'Does it answer everything the customer asked?', must: true },
      { question: 'Is everything it promises backed by what came in?', must: true },
      { question: 'Is it free of notes and words that are only meant for colleagues?', must: true },
      { question: 'Does it say what happens next?', must: true },
      { question: 'Is the tone friendly and calm?', must: false },
    ],
  },
  {
    id: 'report', name: 'Report', about: 'Findings that somebody will act on',
    checks: [
      { question: 'Does it start with the main finding?', must: true },
      { question: 'Does every finding come with a number, a source or an example?', must: true },
      { question: 'Do the numbers in the text fit each other?', must: true },
      { question: 'Does it say what is not known or was not checked?', must: true },
      { question: 'Does it say what to do next?', must: false },
    ],
  },
  {
    id: 'summary', name: 'Summary', about: 'A short version of a longer text',
    checks: [
      { question: 'Is everything it says also in the original?', must: true },
      { question: 'Does it have the main point of the original?', must: true },
      { question: 'Does it keep the decisions, dates and amounts that matter?', must: true },
      { question: 'Can somebody who did not read the original understand it?', must: true },
      { question: 'Is it much shorter than the original?', must: false },
    ],
  },
]

export const PLAIN_PROMPT = 'Input:\n{{input}}\n\nOutput:\n{{output}}\n\nIs the output correct? Answer pass or fail with a short reason.'

/** The next id that no question had yet, in this list or in any version: an old id with another question would mix up what was counted. */
export function nextId(taken: Iterable<string>): string {
  const ids = new Set(taken)
  let n = 1
  while (ids.has(`q${n}`)) n++
  return `q${n}`
}
export const withIds = (checks: Omit<Question, 'id'>[]): Question[] => checks.map((c, i) => ({ ...c, id: `q${i + 1}` }))

export interface Form { kind: 'checklist' | 'plain'; checks: Question[]; prompt: string; model: string; text: string; about: string | null; as: string; votes: number; examples: number }

export const emptyForm = (list?: ReadyList): Form => ({ kind: 'checklist', checks: list ? withIds(list.checks) : [{ id: 'q1', question: '', must: true }], prompt: PLAIN_PROMPT, model: '', text: 'output', about: 'input', as: '', votes: 1, examples: 0 })
export const formOf = (v: Version): Form => ({
  kind: v.kind === 'plain' ? 'plain' : 'checklist', checks: v.checks.map((c) => ({ ...c })), prompt: v.prompt, model: v.model,
  text: v.settings.text, about: v.settings.about, as: v.settings.as ?? '', votes: v.settings.votes, examples: v.examples.length,
})

/** What is still missing, by field, in words. Empty when the form can be sent. */
export function problemsOf(f: Form): { checks?: string; prompt?: string; model?: string } {
  const filled = f.checks.filter((c) => c.question.trim())
  return {
    ...(!f.model ? { model: 'Pick the model that answers the questions.' } : {}),
    ...(f.kind === 'plain' && !/\{\{\s*output\s*\}\}/.test(f.prompt) ? { prompt: 'The prompt has to contain {{output}}, or the judge does not see the result.' } : {}),
    ...(f.kind !== 'checklist' ? {}
      : !filled.length ? { checks: 'Write at least one question.' }
      : filled.some((c) => c.question.trim().length < 3) ? { checks: 'One question is too short to be understood.' }
      : !filled.some((c) => c.must) ? { checks: 'At least one question must be met, or nothing could ever be bad.' } : {}),
  }
}

/**
 * What the server is sent for a version. Settings the form does not show are taken over from the version that was edited,
 * because the server keeps nothing of it. A question a person reworded is theirs from then on.
 */
export function versionBody(f: Form, from?: Version): Record<string, unknown> {
  const others = from?.settings.otherModels ?? []
  const votes = Math.max(f.votes, others.length + 1)
  const shared = {
    model: f.model, ...(votes > 1 ? { votes } : {}), ...(others.length ? { otherModels: others } : {}),
    ...(votes > 1 && from?.settings.minConfidence ? { minConfidence: from.settings.minConfidence } : {}), ...(f.examples ? { examples: f.examples } : {}),
  }
  if (f.kind === 'plain') return { ...shared, prompt: f.prompt }
  const old = new Map(from?.checks.map((c) => [c.id, c]))
  const checks = f.checks.filter((c) => c.question.trim()).map((c) => {
    const question = c.question.trim()
    const was = old.get(c.id)
    // the form has no field for it yet, so a question keeps what it was made with
    return { id: c.id, question, must: c.must, ...(c.needsQuote ? { needsQuote: true } : {}), origin: was && was.question === question ? was.origin ?? 'person' : 'person' }
  })
  return { ...shared, checks, text: f.text, about: f.about, ...(f.as.trim() ? { as: f.as.trim() } : {}) }
}
