import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { randomBytes } from 'node:crypto'
import { dirname } from 'node:path'
import { openState, sealState } from '@ap/ports'
import type { Database } from '@ap/ports'

/**
 * Hidden run values are sealed with one key. Another key opens none of them, and a new one made without a word would
 * seal new values that the old key cannot open either. So before a key is made, and at every start, the database is
 * asked: it holds a check value made with the key in use, and on an older database the sealed values themselves.
 */

/** One setting to go on without the values sealed with a key that is gone. */
export const ACCEPT_NEW_KEY = 'AP_ACCEPT_NEW_EXECUTION_KEY'

export class ExecutionKeyError extends Error {}

type Row = Record<string, any>
/** Every place a sealed value is kept, with what it was bound to when it was sealed. */
const SEALED: [table: string, column: string, scope: (r: Row) => string[]][] = [
  ['runs', 'private_input', (r) => [r.tenant_id, r.id, 'input']],
  ['runs', 'private_output', (r) => [r.tenant_id, r.id, 'output']],
  ['runs', 'private_customer', (r) => [r.tenant_id, r.id, 'customer']],
  ['runs', 'active_state', (r) => [r.tenant_id, r.id]],
  ['node_runs', 'private_input', (r) => [r.tenant_id, r.run_id, r.node_id, String(r.visit), 'input']],
  ['node_runs', 'private_output', (r) => [r.tenant_id, r.run_id, r.node_id, String(r.visit), 'output']],
  ['events', 'private_data', (r) => [r.tenant_id, r.run_id, r.type, r.node_id ?? '']],
  ['reviews', 'private_data', (r) => [r.tenant_id, r.id, 'data']],
  ['reviews', 'pending_answer', (r) => [r.tenant_id, r.run_id, 'resume']],
  ['review_votes', 'private_comment', (r) => [r.tenant_id, r.review_id, r.voter, 'comment']],
  ['run_messages', 'private_payload', (r) => [r.tenant_id, r.message_key, 'payload']],
  ['run_waits', 'private_result', (r) => [r.tenant_id, r.id, 'result']],
  ['test_cases', 'private_expected', (r) => [r.tenant_id, r.id, 'expected']],
  ['checkpoints', 'checkpoint', (r) => [r.tenant_id, r.thread_id, r.ns, r.checkpoint_id, 'cp']],
  ['checkpoint_writes', 'value', (r) => [r.tenant_id, r.thread_id, r.ns, r.checkpoint_id, r.task_id, String(r.idx)]],
  ['queue_messages', "payload->>'state'", (r) => [r.tenant_id, r.payload.runId, 'resume']],
]
const CHECK = ['execution-key-check']

/** A database that is not migrated yet has nothing sealed in the tables it lacks. */
async function rows(db: Database, sql: string): Promise<Row[]> {
  try {
    return await db.query(sql)
  } catch (e) {
    if (['42P01', '42703'].includes((e as { code?: string }).code ?? '')) return []
    throw e
  }
}

const recorded = async (db: Database) => (await rows(db, 'select value from execution_key_check where id = 1'))[0]?.value as string | undefined

async function samples(db: Database) {
  const found: { scope: string[]; value: string }[] = []
  for (const [table, column, scope] of SEALED) {
    for (const r of await rows(db, `select *, ${column} as sealed_value from ${table} where ${column} like 'sealed1:%' limit 3`)) found.push({ scope: scope(r), value: r.sealed_value })
  }
  return found
}

function opens(key: Buffer, scope: string[], value: string): boolean {
  try {
    openState(scope, value, key)
    return true
  } catch {
    return false
  }
}

/** Stops the start when the key cannot open what this database holds. Records the key once it is known to be right. */
export async function checkExecutionKey(db: Database, key: Buffer, accept: boolean, from = 'AP_EXECUTION_KEY'): Promise<void> {
  const wrong = () => new ExecutionKeyError(`The key in ${from} is not the one the hidden run values in this database were sealed with. Put the right key back (it is kept apart from the database backup). To go on without the old values, set ${ACCEPT_NEW_KEY}=1 for one start.`)
  const check = await recorded(db)
  if (check && opens(key, CHECK, check)) return
  if (!check) {
    const found = await samples(db)
    if (!found.length) return
    if (!accept && !found.some((s) => opens(key, s.scope, s.value))) throw wrong()
  } else if (!accept) throw wrong()
  await db.query(`insert into execution_key_check (id, value) values (1, $1) on conflict (id) do ${accept ? 'update set value = excluded.value' : 'nothing'}`, [sealState(CHECK, 'ok', key)])
  // the API and a worker may start together: whoever came first decides
  const now = await recorded(db)
  if (now && !opens(key, CHECK, now)) throw wrong()
}

/** The key kept in `file`, made there on first use, but never over a database that already holds sealed values. */
export async function keyFromFile(db: Database, file: string, accept: boolean): Promise<string> {
  if (!existsSync(file)) {
    if (!accept && ((await recorded(db)) || (await samples(db)).length)) {
      throw new ExecutionKeyError(`The key file ${file} is missing and this database holds hidden run values that only that key opens. Put the file back from your backup. To go on without the old values, set ${ACCEPT_NEW_KEY}=1 for one start.`)
    }
    mkdirSync(dirname(file), { recursive: true })
    try {
      writeFileSync(file, randomBytes(32).toString('hex'), { flag: 'wx', mode: 0o600 })
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'EEXIST') throw e
    }
  }
  return readFileSync(file, 'utf8').trim()
}
