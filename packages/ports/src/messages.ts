import { hasRedaction, privateValues, recording, workingValue } from './recording.ts'
import type { Database } from './index.ts'

/**
 * The emails of runs that wait for a reply (table `run_messages`). The engine writes the message a box sent, the
 * services write what came back. It sits here for the same reason as the waits: neither may import the other.
 */
export type MessageDirection = 'out' | 'in'
/** What became of a message. `early`: it came before its run waited for it. */
export type MessageOutcome = 'sent' | 'woke' | 'automatic' | 'early' | 'late' | 'other sender'

/** A message id as it is compared: mail programs wrap it in brackets, break it over lines or leave the brackets out. */
export const plainMessageId = (id: string) => id.replace(/[\s<>]/g, '')
export const messageKey = (direction: MessageDirection, id: string) => `${direction}:${plainMessageId(id)}`

/** The bare addresses in what a mail header or a box input says, in lower case. */
export function addressesOf(v: unknown): string[] {
  const texts = (Array.isArray(v) ? v : [v]).filter((x): x is string => typeof x === 'string')
  // a name in front of an address may hold an address of its own ("a@b.example" <c@d.example>): what is in the brackets counts
  return texts.flatMap((t) => (t.includes('<') ? [...t.matchAll(/<([^<>]*)>/g)].map((m) => m[1]!) : t.split(/[,;]/))).map((a) => a.trim().toLowerCase()).filter((a) => a.includes('@'))
}

const scope = (tenantId: string, key: string) => [tenantId, key, 'payload']

export interface StoredMessage {
  tenantId: string
  key: string
  runId: string
  nodeId?: string
  visit?: number
  waitId?: string
  direction: MessageDirection
  outcome: MessageOutcome
  about?: string
  thread?: string
  payload: unknown
  /** What is needed to start a run of its own from it later. */
  intake?: unknown
}

/** Writes a message down once. False when it was there already. */
export async function writeMessage(db: Database, m: StoredMessage, key?: Buffer): Promise<boolean> {
  const shown = (await recording(db, m.tenantId)).json(m.payload)
  const rows = await db.query(
    `insert into run_messages (tenant_id, message_key, run_id, node_id, visit, wait_id, direction, outcome, about, thread_key, payload, private_payload, intake)
     values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11::jsonb,$12,$13::jsonb) on conflict (tenant_id, message_key) do nothing returning message_key`,
    [m.tenantId, m.key, m.runId, m.nodeId ?? null, m.visit ?? null, m.waitId ?? null, m.direction, m.outcome, m.about ?? null, m.thread ?? null, shown, privateValues(scope(m.tenantId, m.key), m.payload, shown, key), m.intake === undefined ? null : JSON.stringify(m.intake)],
  )
  return rows.length > 0
}

/** What a message said. Undefined when it is gone (deleted by the retention rule) or holds a value that is never stored. */
export function messagePayload(tenantId: string, r: { message_key?: string; payload?: unknown; private_payload?: string | null }, key?: Buffer): any {
  if (r.payload === null || r.payload === undefined) return undefined
  const v = workingValue(scope(tenantId, r.message_key!), r.payload, r.private_payload, key)
  return hasRedaction(v) ? undefined : v
}
