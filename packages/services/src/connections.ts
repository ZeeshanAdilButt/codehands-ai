import { stableHash, BadRequestError, NotFoundError } from '@ap/core'
import type { Clock, ConnectionFactory, Database, DatabaseRoot, Http, Vault } from '@ap/ports'

export interface ConnectionRow {
  name: string
  env: string
  kind: string
  settings: Record<string, any>
  readOnly: boolean
  secretRef?: string | null
  rateLimitPerMin?: number | null
}

export interface DriverContext {
  settings: Record<string, any>
  secret?: string
}
/** Adapters are plugged in by the app (this layer never imports them). */
export interface Drivers {
  database: Record<string, (c: DriverContext) => Promise<Database>>
  http: Record<string, (c: DriverContext) => Promise<Http>>
}

/** A secret kept in the server environment for a connection is named with this in front. */
export const CONNECTION_SECRET_PREFIX = 'AP_CONNECTION_'

/** Names that hold what the platform itself runs on. Case is ignored because environment names are on Windows. */
const PLATFORM_SECRETS = /^(AP_(?!CONNECTION_)|DATABASE_URL$|POSTGRES_|PG(HOST|PORT|USER|PASSWORD|DATABASE|PASSFILE|SERVICE)$|SMTP_(URL|FROM|HELO)$|JIFFY_|ANTHROPIC_|OPENAI_|DEEPSEEK_|COMPATIBLE_|CLAUDE_)/i

/**
 * The one rule for which secret a connection may name, used when it is saved and every time the secret is read.
 * Nothing is allowed unless it is meant for connections: the secret typed for this very connection, a name with
 * the prefix, or (`stored`) the ordinary name this connection was already saved with before the prefix existed.
 * Returns why not, or nothing when the name may be used.
 */
function secretRefusal(ref: string, at: { tenantId: string; name: string; env: string; stored: boolean }): string | undefined {
  if (ref === `ws/${at.tenantId}/${at.name}/${at.env}`) return undefined
  // other places in the vault (`ws/...`, `mcp:...`) belong to something else
  if (!/[/:]/.test(ref) && !PLATFORM_SECRETS.test(ref) && (at.stored || ref.startsWith(CONNECTION_SECRET_PREFIX))) return undefined
  return `connection "${at.name}" may not use the secret "${ref}". Type the secret into the connection, or set it in the server environment under a name that starts with ${CONNECTION_SECRET_PREFIX} and give that name.`
}

const WRITE_WORDS = /\b(insert|update|delete|merge|truncate|alter|drop|create|grant|revoke|copy|vacuum|reindex|call|do|set|reset)\b/i

/** Strips comments and quoted text so keywords inside strings do not count. */
function stripSql(sql: string): string {
  return sql
    .replace(/--[^\n]*/g, ' ')
    .replace(/\/\*[\s\S]*?\*\//g, ' ')
    .replace(/'(?:[^']|'')*'/g, "''")
    .replace(/"(?:[^"]|"")*"/g, '""')
    .replace(/\$\$[\s\S]*?\$\$/g, "''")
}

/** True when every statement only reads. A conservative check; Postgres read-only transactions back it up. */
export function isReadOnlySql(sql: string): boolean {
  const clean = stripSql(sql).trim()
  const statements = clean.split(';').map((s) => s.trim()).filter(Boolean)
  if (!statements.length) return false
  for (const st of statements) {
    const first = /^[a-z]+/i.exec(st)?.[0].toLowerCase()
    if (!first || !['select', 'with', 'show', 'explain', 'values', 'table'].includes(first)) return false
    if (WRITE_WORDS.test(st)) return false
    if (/\bfor\s+(update|share|no\s+key\s+update|key\s+share)\b/i.test(st)) return false
    if (/\binto\b/i.test(st) && first !== 'explain') return false
  }
  return true
}

export class ReadOnlyViolation extends Error {
  readonly fatal = true
  constructor(name: string, sql: string) {
    super(`connection "${name}" is read-only; refused: ${sql.slice(0, 80)}`)
  }
}
export class RateLimited extends Error {}

export function readOnlyDatabase(name: string, inner: Database, o: { dryRunWrites?: boolean } = {}): Database {
  return {
    async query(sql, params) {
      if (!isReadOnlySql(sql)) {
        if (o.dryRunWrites) return []
        throw new ReadOnlyViolation(name, sql)
      }
      // the SQL connectors do the next step themselves, in the way of their own database, and refuse any other transaction
      if (inner.readOnly) return inner.query(sql, params)
      // defence in depth: the database itself also refuses writes inside this transaction
      return inner.transaction(async (tx) => {
        await tx.exec('set transaction read only')
        return tx.query(sql, params)
      })
    },
    async exec(sql) {
      if (o.dryRunWrites) return
      throw new ReadOnlyViolation(name, sql)
    },
    transaction() {
      throw new ReadOnlyViolation(name, 'transaction')
    },
  }
}

const MAX_POOLS = 100
/** A pool that was replaced is closed once nothing has used it for this long: a running box may still hold it. */
const RETIRE_MS = 5 * 60_000
interface Pool {
  stamp: string
  db: Promise<Database>
  /** Queries running on it now, and when the last one started or ended. */
  busy: number
  at: number
}
/** A database that could not be made, or cannot be closed cleanly, has nothing left to do for it. */
const closeDatabase = (db: Promise<Database>) => db.then((d) => (d as { close?: () => Promise<void> }).close?.()).catch(() => {})

class Bucket {
  private stamps: number[] = []
  constructor(private perMin: number, private clock: Clock) {}
  take(name: string) {
    const now = this.clock.now().getTime()
    this.stamps = this.stamps.filter((t) => now - t < 60_000)
    if (this.stamps.length >= this.perMin) throw new RateLimited(`connection "${name}" is over its limit of ${this.perMin} calls a minute`)
    this.stamps.push(now)
  }
}

/**
 * The connection factory. A box asks for a name; this finds the row for the tenant and environment,
 * fetches the secret from the vault (kept in memory only), picks the adapter by kind and wraps it:
 * read-only connections refuse writes, calls are rate limited, staging writes can be dry-run.
 * Recording of every call is done by the harness around what this returns.
 */
export class ConnectionService implements ConnectionFactory {
  private buckets = new Map<string, Bucket>()
  /** One client database (with its pool) per connection, made again when its row or secret changes. Least used first. */
  private pools = new Map<string, Pool>()
  /** Replaced pools that are not closed yet. */
  private retired = new Set<Pool>()
  constructor(private root: DatabaseRoot, private vault: Vault, private drivers: Drivers, private clock: Clock = { now: () => new Date() }, private retireMs = RETIRE_MS) {}

  async upsert(tenantId: string, c: ConnectionRow & { stagingTarget?: string }): Promise<void> {
    if (c.secretRef && /[\s=]/.test(c.secretRef)) throw new BadRequestError('secretRef is a name in the vault, not the secret itself')
    if (c.secretRef) {
      const before = await this.root.forTenant(tenantId).query('select secret_ref from connections where name = $1 and env = $2', [c.name, c.env])
      const refused = secretRefusal(c.secretRef, { tenantId, name: c.name, env: c.env, stored: before[0]?.secret_ref === c.secretRef })
      if (refused) throw new BadRequestError(refused)
    }
    await this.root.forTenant(tenantId).query(
      `insert into connections (tenant_id, name, env, kind, settings, read_only, secret_ref, rate_limit_per_min, staging_target)
       values ($1,$2,$3,$4,$5::jsonb,$6,$7,$8,$9)
       on conflict (tenant_id, name, env) do update set kind = excluded.kind, settings = excluded.settings, read_only = excluded.read_only,
         secret_ref = excluded.secret_ref, rate_limit_per_min = excluded.rate_limit_per_min, staging_target = excluded.staging_target`,
      [tenantId, c.name, c.env, c.kind, JSON.stringify(c.settings ?? {}), c.readOnly, c.secretRef ?? null, c.rateLimitPerMin ?? null, c.stagingTarget ?? null],
    )
  }

  /** What the Connections screen shows: names and settings, never secrets. */
  async list(tenantId: string): Promise<(ConnectionRow & { secretSet: boolean; secretRefused?: string })[]> {
    const rows = await this.root.forTenant(tenantId).query('select name, env, kind, settings, read_only, secret_ref, rate_limit_per_min from connections order by name, env')
    const out = []
    for (const r of rows) {
      const refused = r.secret_ref ? secretRefusal(r.secret_ref, { tenantId, name: r.name, env: r.env, stored: true }) : undefined
      out.push({ name: r.name, env: r.env, kind: r.kind, settings: r.settings, readOnly: r.read_only, secretRef: r.secret_ref, rateLimitPerMin: r.rate_limit_per_min, secretSet: r.secret_ref && !refused ? !!(await this.vault.get(r.secret_ref)) : false, ...(refused ? { secretRefused: refused } : {}) })
    }
    return out
  }

  private async row(tenantId: string, name: string, env: string) {
    const rows = await this.root.forTenant(tenantId).query('select * from connections where name = $1 and env = $2', [name, env])
    if (!rows.length) throw new NotFoundError(`no connection "${name}" for environment "${env}"`)
    return rows[0]
  }

  /** The secret of a stored row, if it may name one. The only place a connection secret is read for use. */
  private async secretOf(tenantId: string, r: Record<string, any>): Promise<string | undefined> {
    if (!r.secret_ref) return undefined
    const refused = secretRefusal(r.secret_ref, { tenantId, name: r.name, env: r.env, stored: true })
    if (refused) throw new Error(refused)
    const secret = await this.vault.get(r.secret_ref)
    if (!secret) throw new Error(`connection "${r.name}": secret "${r.secret_ref}" is not set in the vault`)
    return secret
  }

  private limit(tenantId: string, name: string, env: string, perMin?: number | null) {
    if (!perMin) return () => {}
    const key = `${tenantId}/${name}/${env}`
    let b = this.buckets.get(key)
    if (!b) this.buckets.set(key, (b = new Bucket(perMin, this.clock)))
    return () => b!.take(name)
  }

  private pooled(key: string, stamp: string, make: () => Promise<Database>): Pool {
    const had = this.pools.get(key)
    this.pools.delete(key)
    if (had?.stamp === stamp) {
      this.pools.set(key, had)
      return had
    }
    if (had) this.retire(had)
    const pool: Pool = { stamp, db: make(), busy: 0, at: Date.now() }
    this.pools.set(key, pool)
    pool.db.catch(() => {
      if (this.pools.get(key) === pool) this.pools.delete(key)
    })
    if (this.pools.size > MAX_POOLS) {
      const [oldest, entry] = this.pools.entries().next().value!
      this.pools.delete(oldest)
      this.retire(entry)
    }
    return pool
  }

  private retire(pool: Pool): void {
    this.retired.add(pool)
    pool.at = Date.now()
    const look = () => {
      if (!this.retired.has(pool)) return
      const left = pool.at + this.retireMs - Date.now()
      if (pool.busy || left > 0) return void setTimeout(look, Math.max(left, 20)).unref()
      this.retired.delete(pool)
      void closeDatabase(pool.db)
    }
    setTimeout(look, this.retireMs).unref()
  }

  /** The database of a pool, counting what runs on it, so that it is not closed under a query. */
  private async counted(pool: Pool): Promise<Database> {
    const db = await pool.db
    const during = async <T>(work: () => Promise<T>): Promise<T> => {
      pool.busy++
      pool.at = Date.now()
      try {
        return await work()
      } finally {
        pool.busy--
        pool.at = Date.now()
      }
    }
    return {
      readOnly: db.readOnly,
      query: <R,>(sql: string, params?: unknown[]) => during(() => db.query<R>(sql, params)),
      exec: (sql) => during(() => db.exec(sql)),
      transaction: (fn) => during(() => db.transaction(fn)),
    }
  }

  /** Closes every client database this service opened. */
  async close(): Promise<void> {
    const all = [...this.pools.values(), ...this.retired]
    this.pools.clear()
    this.retired.clear()
    await Promise.all(all.map((e) => closeDatabase(e.db)))
  }

  async database(tenantId: string, name: string, env: string): Promise<Database> {
    const r = await this.row(tenantId, name, env)
    const make = this.drivers.database[r.kind]
    if (!make) throw new Error(`connection "${name}": no database driver for kind "${r.kind}"`)
    const secret = await this.secretOf(tenantId, r)
    const context = { settings: r.settings, secret }
    // these two answer with an instance that somebody else registered and owns: nothing to keep or to close
    const inner = await (r.kind === 'pglite' || r.kind === 'fake' ? make(context) : this.counted(this.pooled(`${tenantId}/${name}/${env}`, stableHash({ kind: r.kind, ...context }), () => make(context))))
    const take = this.limit(tenantId, name, env, r.rate_limit_per_min)
    const guarded: Database = r.read_only ? readOnlyDatabase(name, inner, { dryRunWrites: env === 'staging' && !!r.settings?.dryRunWrites }) : inner
    return {
      query: async (sql, params) => (take(), guarded.query(sql, params)),
      exec: async (sql) => (take(), guarded.exec(sql)),
      transaction: (fn) => guarded.transaction(fn),
    }
  }

  async http(tenantId: string, name: string, env: string): Promise<Http> {
    const r = await this.row(tenantId, name, env)
    const make = this.drivers.http[r.kind]
    if (!make) throw new Error(`connection "${name}": no http driver for kind "${r.kind}"`)
    const secret = await this.secretOf(tenantId, r)
    const inner = await make({ settings: r.settings, secret })
    const take = this.limit(tenantId, name, env, r.rate_limit_per_min)
    return {
      request: async (req) => {
        take()
        if (r.read_only && !['GET', 'HEAD'].includes(req.method)) {
          if (env === 'staging' && r.settings?.dryRunWrites) return { status: 202, headers: {}, body: { dryRun: true } }
          throw new ReadOnlyViolation(name, `${req.method} ${req.url}`)
        }
        return inner.request(req)
      },
    }
  }
}
