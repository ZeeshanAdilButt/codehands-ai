import type { Entry, LongRunState, PlanStep } from './types.ts'

/** A rough count that is good enough to decide when to compact: four characters to a token. */
export const estimateTokens = (text: string) => Math.ceil(text.length / 4)

const clip = (s: string, n: number) => (s.length > n ? s.slice(0, n - 3) + '...' : s)
const one = (v: unknown) => clip(typeof v === 'string' ? v : JSON.stringify(v), 300)

export function renderPlan(plan: PlanStep[], currentId?: string): string {
  if (!plan.length) return '(no plan yet)'
  return plan
    .map((s) => `[${s.status === 'done' ? 'x' : s.status === 'failed' ? '!' : ' '}] ${s.id}: ${s.title}${s.id === currentId ? '   <- current' : ''}${s.summary ? `\n      result: ${clip(s.summary, 200)}` : ''}`)
    .join('\n')
}

export function renderFacts(facts: Record<string, unknown>): string {
  const keys = Object.keys(facts)
  return keys.length ? keys.map((k) => `${k}: ${one(facts[k])}`).join('\n') : '(none yet)'
}

export function renderEntries(entries: Entry[]): string {
  return entries.map((e) => `#${e.n} ${e.kind}${e.stepId ? ` ${e.stepId}` : ''}: ${clip(e.text, 400)}`).join('\n')
}

export interface PackOptions {
  currentId?: string
  definitionOfDone: string[]
  /** Progress entries that are not yet summarised. */
  entries: Entry[]
  keepRecent?: number
  feedback?: string[]
}

/**
 * The context a model call gets: the goal, what done means, the whole plan, the facts, a summary of older work,
 * the newest entries word for word, and the current step. This is all an agent knows; it carries no hidden memory.
 */
export function buildPack(st: LongRunState, o: PackOptions): string {
  const recent = o.entries.filter((e) => e.n > st.compacted.upTo)
  const parts = [
    `GOAL\n${st.goal}${st.context ? `\n\nBACKGROUND\n${st.context}` : ''}`,
    `DEFINITION OF DONE (every item must pass)\n${o.definitionOfDone.length ? o.definitionOfDone.map((d) => `- ${d}`).join('\n') : '- the plan is finished'}`,
    `PLAN\n${renderPlan(st.plan, o.currentId)}`,
    `FACTS\n${renderFacts(st.facts)}`,
    ...(st.compacted.text ? [`EARLIER WORK (summary)\n${st.compacted.text}`] : []),
    `RECENT PROGRESS\n${recent.length ? renderEntries(recent) : '(nothing yet)'}`,
  ]
  const step = st.plan.find((s) => s.id === o.currentId)
  if (step) parts.push(`CURRENT STEP\n${step.id}: ${step.title}\n${step.instruction}`)
  if (o.feedback?.length) parts.push(`WHY THE LAST TRY DID NOT COUNT\n${o.feedback.join('\n')}`)
  return parts.join('\n\n')
}

/**
 * The note a fresh agent reads to continue the work: what the task is, what is done, what is next, what is known.
 * Written to HANDOFF.md at every checkpoint.
 */
export function renderHandoff(st: LongRunState, entries: Entry[]): string {
  const next = st.plan.find((s) => s.status !== 'done')
  const tail = entries.slice(-12)
  return [
    `# Handoff`,
    ``,
    `Status: ${st.status}${st.stop ? ` (${st.stop.reason}: ${st.stop.detail})` : ''}`,
    `Checkpoint: ${st.checkpoint}. Model calls so far: ${st.usage.turns}. Cost so far: ${st.usage.costUsd.toFixed(4)} USD.`,
    ``,
    `## Goal`,
    st.goal,
    ``,
    `## Plan`,
    renderPlan(st.plan, next?.id),
    ``,
    `## Next`,
    next ? `${next.id}: ${next.title}. ${next.instruction}` : 'All steps are done. Check the definition of done.',
    ``,
    `## Facts`,
    renderFacts(st.facts),
    ...(st.compacted.text ? ['', '## Earlier work (summary)', st.compacted.text] : []),
    ``,
    `## Latest progress`,
    renderEntries(tail) || '(nothing yet)',
    ``,
  ].join('\n')
}
