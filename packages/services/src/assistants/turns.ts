import type { AssistantHistoryTurn, AssistantReply, Conversation, ConversationTurn, HumanAnswer, TurnCost } from '@ap/ports'

/** The small rules about turns that need no database: what a row is, what the model is shown, what counts as a miss. */

const iso = (d: unknown) => new Date(d as string).toISOString()

export function turnOf(r: Record<string, any>): ConversationTurn {
  return {
    id: r.id, conversation: r.conversation, n: r.n, role: r.role, text: r.text, status: r.status, at: iso(r.created_at),
    ...(r.run_id ? { runId: r.run_id as string } : {}),
    ...(r.reply ? { reply: r.reply as AssistantReply } : {}),
    ...(r.cost ? { cost: r.cost as TurnCost } : {}),
    ...(r.by ? { by: r.by as string } : {}),
    ...(r.handover ? { handover: r.handover as 'open' | 'closed' } : {}),
    ...(r.error ? { error: r.error as string } : {}),
  }
}

export function conversationOf(r: Record<string, any>): Conversation {
  return {
    id: r.id, assistant: r.assistant, ...(r.customer ? { customer: r.customer as string } : {}), status: r.status, turns: Number(r.turns ?? 0),
    startedBy: r.started_by, createdAt: iso(r.created_at), updatedAt: iso(r.updated_at),
  }
}

/** The earlier turns the model is shown: the last `limit` that have words, oldest first. A turn that failed or still waits has none. */
export function historyOf(turns: ConversationTurn[], limit: number): AssistantHistoryTurn[] {
  const said = turns.filter((t) => t.status === 'done' && t.text.trim() !== '')
  return (limit > 0 ? said.slice(-limit) : []).map((t) => ({ role: t.role, text: t.text }))
}

/**
 * How many answers in a row found nothing, counted back from the newest. An answer that found something ends the
 * count, and so does a turn that went to a person or the answer of a person: after a handover the count starts
 * again. A turn that failed or still waits is passed over.
 */
export function missesInARow(turns: ConversationTurn[]): number {
  let n = 0
  for (const t of [...turns].reverse()) {
    if (t.role === 'customer' || t.status !== 'done') continue
    if (t.role === 'person' || !t.reply || t.reply.handover || t.reply.found !== false) break
    n++
  }
  return n
}

/**
 * What a person who answered a handover wants the customer to be told: the field `answer` when they changed it,
 * else their comment. `told` is what the customer was told when the turn was handed over (the field as the person
 * first saw it). Nothing of either means the person said nothing to the customer.
 */
export function personWords(answer: HumanAnswer | null | undefined, told: string): string {
  const changed = answer?.changes?.answer
  if (typeof changed === 'string' && changed.trim() !== '' && changed.trim() !== told.trim()) return changed.trim()
  return typeof answer?.comment === 'string' ? answer.comment.trim() : ''
}

/** Whether a value has the shape of what the assistant box gives back. */
export function isReply(v: unknown): v is AssistantReply {
  const r = v as Partial<AssistantReply> | null
  return !!r && typeof r === 'object' && typeof r.answer === 'string' && typeof r.found === 'boolean' && Array.isArray(r.sources) && Array.isArray(r.cites) && Array.isArray(r.steps)
}
