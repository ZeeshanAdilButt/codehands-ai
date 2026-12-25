import { addressesOf, endWait, messageKey, messagePayload, writeMessage, type Database, type DatabaseRoot, type MessageOutcome, type RawEmail } from '@ap/ports'

/** The facts of an email that say which one it answers. */
export type ReplyFacts = Pick<RawEmail, 'messageId' | 'from' | 'inReplyTo' | 'references' | 'threadId' | 'automatic'>

export interface TakenReply {
  /** The run that asked. */
  runId: string
  outcome: MessageOutcome
  waitId?: string
  key: string
}

/** Whether the run still goes on after this message, or the message has to start a run of its own. */
export const startsOwnRun = (o: MessageOutcome) => o === 'late' || o === 'other sender'

/** The message a run sent that this one answers: by the ids it names, the nearest first, or else by its conversation. */
async function answered(db: Database, tenantId: string, m: ReplyFacts) {
  const ids = [...(m.inReplyTo?.split(/\s+/) ?? []), ...[...(m.references ?? [])].reverse()].filter(Boolean).map((id) => messageKey('out', id))
  const columns = 'message_key, run_id, node_id, payload, private_payload'
  const [byId] = ids.length ? await db.query(`select ${columns} from run_messages where tenant_id = $1 and message_key = any($2::text[]) order by array_position($2::text[], message_key) limit 1`, [tenantId, ids]) : []
  if (byId || !m.threadId) return byId
  return (await db.query(`select ${columns} from run_messages where tenant_id = $1 and thread_key = $2 and direction = 'out' order by created_at desc limit 1`, [tenantId, m.threadId]))[0]
}

/**
 * Looks whether an email answers one that a run sent and waits for. Undefined when it does not: then it is an email like
 * any other. It never guesses by the subject or an order number. The row of the message and the end of the wait are
 * written together, so a stop in between leaves neither, and the same mail delivered again finds its row.
 *
 * Whose answer counts: the address that was asked. An answer from a colleague starts a run of its own, linked to this
 * one. To let more people of a customer answer, add their addresses to `asked` below.
 */
export async function takeReply(root: DatabaseRoot, tenantId: string, m: ReplyFacts, payload: unknown, intake: unknown, key?: Buffer): Promise<TakenReply | undefined> {
  const db = root.forTenant(tenantId)
  const out = await answered(db, tenantId, m)
  if (!out) return undefined
  const mine = messageKey('in', m.messageId)
  return db.transaction(async (tx) => {
    // the run first: while it is held, its wait box cannot start to wait without seeing this message
    const [run] = await tx.query('select status from runs where id = $1 for update', [out.run_id])
    const [had] = await tx.query('select run_id, outcome, wait_id from run_messages where tenant_id = $1 and message_key = $2', [tenantId, mine])
    if (had) return { runId: had.run_id, outcome: had.outcome, waitId: had.wait_id ?? undefined, key: mine }
    let outcome: MessageOutcome
    let waitId: string | undefined
    if (m.automatic) outcome = 'automatic'
    else if (!run || ['finished', 'failed', 'cancelled'].includes(run.status)) outcome = 'late'
    else {
      const asked = addressesOf(messagePayload(tenantId, out, key)?.to)
      if (!addressesOf(m.from).some((a) => asked.includes(a))) outcome = 'other sender'
      else {
        const [w] = await tx.query(`select id from run_waits where run_id = $1 and for_message = $2 order by state = 'open' desc, created_at desc limit 1`, [out.run_id, out.message_key])
        if (!w) outcome = 'early'
        else if (await endWait(tx, tenantId, w.id, { state: 'answered', result: payload }, key)) { outcome = 'woke'; waitId = w.id }
        else outcome = 'late'
      }
    }
    await writeMessage(tx, {
      tenantId, key: mine, runId: out.run_id, nodeId: out.node_id ?? undefined, waitId, direction: 'in', outcome, about: out.message_key, thread: m.threadId, payload,
      ...(outcome === 'early' || startsOwnRun(outcome) ? { intake } : {}),
    }, key)
    return { runId: out.run_id as string, outcome, waitId, key: mine }
  })
}

const iso = (d: unknown) => new Date(d as any).toISOString()

/** The emails of a run as the run page shows them, and the run that this one's email was a reply to. */
export async function messagesOf(db: Database, runId: string) {
  const rows = await db.query('select message_key, run_id, node_id, visit, wait_id, direction, outcome, about, payload, started_run_id, created_at from run_messages where run_id = $1 or started_run_id = $1 order by created_at, message_key', [runId])
  return {
    messages: rows.filter((r) => r.run_id === runId).map((r) => ({
      id: r.message_key as string, nodeId: r.node_id as string | null, direction: r.direction as 'in' | 'out', outcome: r.outcome as MessageOutcome,
      /** The sent message a reply is about. */
      about: (r.about ?? null) as string | null,
      from: (r.payload?.from ?? null) as string | null, to: (r.payload?.to ?? null) as string | null, subject: (r.payload?.subject ?? null) as string | null, body: (r.payload?.body ?? null) as string | null,
      at: iso(r.created_at),
      /** The run it started, when it was not an answer to this one. */
      startedRunId: (r.started_run_id ?? null) as string | null,
    })),
    /** The run that sent the email this run's own email answers. */
    replyToRunId: (rows.find((r) => r.started_run_id === runId)?.run_id ?? null) as string | null,
  }
}
