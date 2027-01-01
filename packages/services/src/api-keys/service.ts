import { BadRequestError, NotFoundError } from '@ap/core'
import type { Clock, DatabaseRoot } from '@ap/ports'
import { hashToken, newAccountId, newToken, safeEqual } from '../accounts/tokens.ts'

/** What a key may be allowed to do on the routes for other products. A route names the one it needs. */
export const KEY_SCOPES = ['documents.read', 'documents.write', 'settings.read', 'settings.write', 'chat'] as const
export type KeyScope = (typeof KEY_SCOPES)[number]

/** How much of an assistant's reply a key gets: what a customer may see, or what the client's own people see. */
export const KEY_VIEWS = ['customer', 'admin'] as const
export type KeyView = (typeof KEY_VIEWS)[number]

/** Every key starts with this, so the guard can tell it from a session (`jfs_`) or a webhook token (`jfw_`). */
export const KEY_PREFIX = 'chk_'

/** A key as it is stored and shown. Never the key itself and never its hash. */
export interface ApiKey {
  id: string
  tenantId: string
  name: string
  /** The beginning of the key, to tell keys apart in a list. */
  start: string
  scopes: KeyScope[]
  /** The one customer this key speaks for, or null when the other product names the customer itself. */
  customer: string | null
  view: KeyView
  /** The assistants this key reaches. null means every assistant that is open to other products. */
  assistants: string[] | null
  /** The collections this key reaches. null means every collection that is open to other products. */
  bases: string[] | null
  /** Chat turns a day (the day in UTC). null means no limit. */
  turnsPerDay: number | null
  createdBy: string
  createdAt: string
  lastUsedAt: string | null
  expiresAt: string | null
  revokedAt: string | null
}

export interface NewApiKey {
  name: string
  scopes: readonly string[]
  customer?: string | null
  view?: string
  assistants?: readonly string[] | null
  bases?: readonly string[] | null
  turnsPerDay?: number | null
  /** A date and time after which the key stops working. */
  expiresAt?: string | null
}

export interface ApiKeyDeps {
  root: DatabaseRoot
  /** Time for expiry, last use and the day of the turn count. Tests pass a fixed clock. */
  clock?: Clock
}

/** The columns a key is read with. The hash is not among them: only `check` reads it, to compare. */
const COLUMNS = 'id, tenant_id, name, start, scopes, customer, view, assistants, bases, turns_per_day, created_by, created_at, last_used_at, expires_at, revoked_at'
/** The same rule as the guard has for a workspace id: it ends up in a row level security setting. */
const WORKSPACE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,62}$/
const KEY_ID = /^key_[A-Za-z0-9_-]{1,40}$/
const SECRET = /^[A-Za-z0-9_-]{20,200}$/
/** A day as the turn count keeps it. */
const DAY = /^\d{4}-\d{2}-\d{2}$/
/** What an unknown key is compared with, so that it takes the same steps as a known one. */
const NO_HASH = hashToken('no such key')
/** A busy key writes its last use once in this time, not on every call. */
const USED_EVERY_MS = 60_000
/** Day counts older than this are of no use to anybody. */
const KEEP_DAYS = 35

const iso = (d: unknown): string | null => (d ? new Date(d as string).toISOString() : null)
const bad = (message: string) => new BadRequestError(message)

function toKey(r: Record<string, any>): ApiKey {
  return {
    id: r.id, tenantId: r.tenant_id, name: r.name, start: r.start, scopes: r.scopes, customer: r.customer, view: r.view,
    assistants: r.assistants, bases: r.bases, turnsPerDay: r.turns_per_day, createdBy: r.created_by,
    createdAt: iso(r.created_at)!, lastUsedAt: iso(r.last_used_at), expiresAt: iso(r.expires_at), revokedAt: iso(r.revoked_at),
  }
}

/** The three parts of `chk_<workspace>.<id>.<secret>`, or nothing when it is not written like a key. */
export function parseApiKey(key: string): { tenantId: string; id: string } | undefined {
  if (typeof key !== 'string' || !key.startsWith(KEY_PREFIX) || key.length > 400) return undefined
  const parts = key.slice(KEY_PREFIX.length).split('.')
  if (parts.length !== 3) return undefined
  const [tenantId, id, secret] = parts as [string, string, string]
  if (!WORKSPACE.test(tenantId) || !KEY_ID.test(id) || !SECRET.test(secret)) return undefined
  return { tenantId, id }
}

function names(list: readonly string[] | null | undefined, what: string): string[] | null {
  if (list === null || list === undefined) return null
  if (!Array.isArray(list) || list.length > 200) throw bad(`${what} must be a list of up to 200 names, or left out for all`)
  const out = [...new Set(list.map((n) => (typeof n === 'string' ? n.trim() : '')))]
  if (out.some((n) => !n || n.length > 200)) throw bad(`${what} must be names of 1 to 200 characters`)
  return out
}

/**
 * Keys with scopes for other products. A key is `chk_<workspace>.<id>.<secret>`: the workspace in it says whose rows to
 * read, so row level security stays on for the table. Only a hash is stored. See "API keys" in docs/api.md.
 */
export class ApiKeyService {
  constructor(private d: ApiKeyDeps) {}

  private now(): Date {
    return this.d.clock?.now() ?? new Date()
  }

  /** Makes a key. The answer is the only place the whole key is ever given. */
  async create(tenantId: string, k: NewApiKey, by: string): Promise<ApiKey & { key: string }> {
    const name = typeof k.name === 'string' ? k.name.trim() : ''
    if (!name || name.length > 100) throw bad('give the key a name of 1 to 100 characters')
    if (!Array.isArray(k.scopes) || !k.scopes.length) throw bad(`name at least one scope: ${KEY_SCOPES.join(', ')}`)
    const unknown = k.scopes.filter((s) => !(KEY_SCOPES as readonly string[]).includes(s))
    if (unknown.length) throw bad(`unknown scope ${unknown.map((s) => `"${s}"`).join(', ')}. The scopes are: ${KEY_SCOPES.join(', ')}`)
    const scopes = KEY_SCOPES.filter((s) => k.scopes.includes(s))
    const view = k.view ?? 'customer'
    if (!(KEY_VIEWS as readonly string[]).includes(view)) throw bad('view must be customer or admin')
    const customer = typeof k.customer === 'string' ? k.customer.trim() : null
    if (customer !== null && (!customer || customer.length > 200)) throw bad('customer must be the id of one customer, 1 to 200 characters')
    const assistants = names(k.assistants, 'assistants')
    const bases = names(k.bases, 'bases')
    const turnsPerDay = k.turnsPerDay ?? null
    if (turnsPerDay !== null && (!Number.isInteger(turnsPerDay) || turnsPerDay < 0 || turnsPerDay > 1_000_000)) throw bad('turnsPerDay must be a whole number from 0 to 1000000, or left out for no limit')
    const now = this.now()
    let expiresAt: string | null = null
    if (k.expiresAt !== null && k.expiresAt !== undefined) {
      const at = new Date(k.expiresAt)
      if (typeof k.expiresAt !== 'string' || Number.isNaN(at.getTime())) throw bad('expiresAt must be a date and time, for example 2027-01-31T00:00:00Z')
      if (at.getTime() <= now.getTime()) throw bad('expiresAt must be in the future')
      expiresAt = at.toISOString()
    }

    const id = newAccountId('key')
    const secret = newToken()
    const key = `${KEY_PREFIX}${tenantId}.${id}.${secret}`
    if (!parseApiKey(key)) throw bad(`a key cannot be made for the workspace "${tenantId}"`)
    const start = key.slice(0, key.length - secret.length + 4)
    return this.d.root.forTenant(tenantId).transaction(async (tx) => {
      const [r] = await tx.query(
        `insert into api_keys (id, tenant_id, name, hash, start, scopes, customer, view, assistants, bases, turns_per_day, created_by, created_at, expires_at)
         values ($1,$2,$3,$4,$5,$6::jsonb,$7,$8,$9::jsonb,$10::jsonb,$11,$12,$13::timestamptz,$14::timestamptz) returning ${COLUMNS}`,
        [id, tenantId, name, hashToken(key), start, JSON.stringify(scopes), customer, view, JSON.stringify(assistants), JSON.stringify(bases), turnsPerDay, by, now.toISOString(), expiresAt],
      )
      // what the key may do is written down, nothing of the key itself
      await tx.query('insert into audit_log (tenant_id, actor, action, target, detail) values ($1,$2,$3,$4,$5::jsonb)', [tenantId, by, 'api_key.created', id, JSON.stringify({ name, scopes, view, customer, assistants, bases, turnsPerDay, expiresAt })])
      return { ...toKey(r!), key }
    })
  }

  /** Every key of the workspace, the newest first, with the turns it has used today. Revoked ones stay in the list. */
  async list(tenantId: string): Promise<(ApiKey & { turnsToday: number })[]> {
    const rows = await this.d.root.forTenant(tenantId).query(
      `select ${COLUMNS.split(', ').map((c) => `k.${c}`).join(', ')}, coalesce(d.turns, 0) as turns_today
         from api_keys k left join api_key_days d on d.tenant_id = k.tenant_id and d.key_id = k.id and d.day = $2::date
        where k.tenant_id = $1 order by k.created_at desc, k.id`,
      [tenantId, this.day()],
    )
    return rows.map((r) => ({ ...toKey(r), turnsToday: Number(r.turns_today) }))
  }

  /** From now on the key opens nothing. Asking twice is fine: the first time stays the time of it. */
  async revoke(tenantId: string, id: string, by: string): Promise<ApiKey> {
    return this.d.root.forTenant(tenantId).transaction(async (tx) => {
      const [before] = await tx.query(`select ${COLUMNS} from api_keys where tenant_id = $1 and id = $2 for update`, [tenantId, id])
      if (!before) throw new NotFoundError(`there is no key "${id}"`)
      if (before.revoked_at) return toKey(before)
      const [r] = await tx.query(`update api_keys set revoked_at = $3::timestamptz where tenant_id = $1 and id = $2 returning ${COLUMNS}`, [tenantId, id, this.now().toISOString()])
      await tx.query('insert into audit_log (tenant_id, actor, action, target, detail) values ($1,$2,$3,$4,$5::jsonb)', [tenantId, by, 'api_key.revoked', id, JSON.stringify({ name: before.name })])
      return toKey(r!)
    })
  }

  /**
   * The key's record when the key is good, else nothing. Unknown, revoked, expired and badly written keys all get the
   * same answer, so a caller learns nothing about which it was. The secret is compared by its hash in constant time.
   */
  async check(key: string): Promise<ApiKey | undefined> {
    const parts = parseApiKey(key)
    if (!parts) return undefined
    const db = this.d.root.forTenant(parts.tenantId)
    const [r] = await db.query(`select ${COLUMNS}, hash from api_keys where tenant_id = $1 and id = $2`, [parts.tenantId, parts.id])
    const same = safeEqual(hashToken(key), r ? (r.hash as string) : NO_HASH)
    if (!r || !same) return undefined
    const now = this.now()
    if (r.revoked_at || (r.expires_at && new Date(r.expires_at).getTime() <= now.getTime())) return undefined
    const last = r.last_used_at ? new Date(r.last_used_at).getTime() : undefined
    if (last === undefined || now.getTime() - last >= USED_EVERY_MS) {
      const at = now.toISOString()
      // the rule is in the statement too: of two processes that see an old time, one writes
      await db
        .query(`update api_keys set last_used_at = $3::timestamptz where tenant_id = $1 and id = $2 and (last_used_at is null or last_used_at <= $3::timestamptz - interval '1 minute')`, [parts.tenantId, parts.id, at])
        // a call is not refused because the time of it could not be written
        .then(() => void (r.last_used_at = at), () => undefined)
    }
    return toKey(r)
  }

  /**
   * Counts one chat turn for the key on a day. False when the turns of that day are used up (or the key does not
   * exist): the caller then refuses the turn. One statement, so two calls at once cannot both take the last turn.
   * A caller that may give the turn back reads `day()` first and passes it here and to `untake`, so the turn goes
   * back to the day it was counted on, also when midnight passes in between.
   */
  async take(tenantId: string, keyId: string, day: string = this.day()): Promise<boolean> {
    if (!DAY.test(day)) throw bad('the day of a turn is a date such as 2027-01-31')
    const db = this.d.root.forTenant(tenantId)
    const [r] = await db.query(
      `insert into api_key_days (tenant_id, key_id, day, turns)
       select k.tenant_id, k.id, $3::date, 1 from api_keys k where k.tenant_id = $1 and k.id = $2 and (k.turns_per_day is null or k.turns_per_day > 0)
       on conflict (tenant_id, key_id, day) do update set turns = api_key_days.turns + 1
         where coalesce(api_key_days.turns < (select turns_per_day from api_keys where id = excluded.key_id), true)
       returning turns`,
      [tenantId, keyId, day],
    )
    if (!r) return false
    // the first turn of a day clears away days long past
    if (Number(r.turns) === 1) await db.query(`delete from api_key_days where tenant_id = $1 and key_id = $2 and day < $3::date - ${KEEP_DAYS}`, [tenantId, keyId, day]).catch(() => undefined)
    return true
  }

  /**
   * Gives back a turn that `take` counted for a message that was then refused. `day` is the day it was counted on,
   * which is not always the day of the refusal: a turn taken a moment before midnight is given back to the day
   * before. The count of a day never goes below nothing.
   */
  async untake(tenantId: string, keyId: string, day: string): Promise<void> {
    if (!DAY.test(day)) throw bad('the day of a turn is a date such as 2027-01-31')
    await this.d.root.forTenant(tenantId).query('update api_key_days set turns = turns - 1 where tenant_id = $1 and key_id = $2 and day = $3::date and turns > 0', [tenantId, keyId, day])
  }

  /** The day a turn counts for when it is taken now: the date in UTC. */
  day(): string {
    return this.now().toISOString().slice(0, 10)
  }
}
