import type { Database } from '@ap/ports'
import type { DriverContext } from './fetch.ts'

export type SqlDialect = 'postgres' | 'mysql' | 'mssql'

export class SqlRefused extends Error {
  readonly fatal = true
}

/** Removes comments and quoted text so keywords inside strings and names do not count. Dialect aware. */
export function stripSql(sql: string, d: SqlDialect): string {
  let s = sql.replace(/\/\*[\s\S]*?\*\//g, ' ').replace(/--[^\n]*/g, ' ')
  if (d === 'mysql') s = s.replace(/#[^\n]*/g, ' ')
  s = s.replace(/'(?:[^'\\]|\\.|'')*'/g, "''")
  s = s.replace(/"(?:[^"]|"")*"/g, '""')
  if (d === 'mysql') s = s.replace(/`[^`]*`/g, '``')
  if (d === 'mssql') s = s.replace(/\[[^\]]*\]/g, '[]')
  if (d === 'postgres') s = s.replace(/\$([A-Za-z_]*)\$[\s\S]*?\$\1\$/g, "''")
  return s
}

const ALWAYS_DENY = /\b(insert|update|delete|merge|truncate|alter|drop|create|grant|revoke|call|exec|execute|kill|shutdown|dbcc|waitfor|openrowset|opendatasource|openquery|bulk)\b/i
const DENY_BY_DIALECT: Record<SqlDialect, RegExp> = {
  postgres: /\b(nextval|setval|pg_sleep\w*|pg_advisory\w*|pg_read_\w+|pg_ls_\w+|pg_terminate_backend|pg_cancel_backend|lo_\w+|dblink\w*|set_config|pg_reload_conf|copy)\b/i,
  mysql: /\b(sleep|benchmark|load_file|get_lock|release_lock|master_pos_wait)\s*\(|\binto\s+(outfile|dumpfile)\b|\block\s+in\s+share\s+mode\b/i,
  mssql: /\b(xp_\w+|sp_\w+|fn_get_audit_file|sys\.sp_\w+)\b/i,
}

/**
 * True when the text is exactly one statement that only reads. Conservative on purpose: it can refuse a harmless
 * query, never the other way round for the shapes it knows. It is the first of two layers; the second is the
 * database itself (a read-only transaction on Postgres and MySQL, a read-only login on SQL Server).
 */
export function checkReadOnlySql(sql: string, d: SqlDialect): { ok: true } | { ok: false; reason: string } {
  const clean = stripSql(sql, d).trim().replace(/;\s*$/, '')
  if (!clean) return { ok: false, reason: 'empty statement' }
  if (clean.includes(';')) return { ok: false, reason: 'more than one statement' }
  const first = /^\(*\s*([a-z]+)/i.exec(clean)?.[1]?.toLowerCase()
  const allowed = ['select', 'with', 'show', 'describe', 'desc', 'explain', 'values', 'table']
  if (!first || !allowed.includes(first)) return { ok: false, reason: `starts with "${first ?? '?'}", only reads are allowed` }
  if (first === 'table' && d !== 'postgres') return { ok: false, reason: 'TABLE is Postgres only' }
  if (first === 'show' && d === 'mssql') return { ok: false, reason: 'SHOW is not SQL Server' }
  if (first === 'explain' && /\banalyze\b|\banalyse\b/i.test(clean)) return { ok: false, reason: 'EXPLAIN ANALYZE runs the statement' }
  const bad = ALWAYS_DENY.exec(clean) ?? DENY_BY_DIALECT[d].exec(clean)
  if (bad) return { ok: false, reason: `contains "${bad[0].trim()}"` }
  if (/\bfor\s+(update|share|no\s+key\s+update|key\s+share)\b/i.test(clean)) return { ok: false, reason: 'row locking read' }
  if (/\binto\b/i.test(clean) && first !== 'explain') return { ok: false, reason: 'SELECT INTO writes' }
  return { ok: true }
}

/** Rewrites `$1, $2` placeholders (the platform style) into the dialect's own style, skipping text in quotes. */
export function bindParams(sql: string, params: unknown[], d: SqlDialect): { sql: string; params: unknown[] } {
  if (d === 'postgres') return { sql, params }
  const out: unknown[] = []
  let result = ''
  let i = 0
  while (i < sql.length) {
    const ch = sql[i]
    if (ch === "'" || ch === '"' || (ch === '`' && d === 'mysql')) {
      const q = ch
      let j = i + 1
      while (j < sql.length) {
        if (sql[j] === q && sql[j + 1] === q) j += 2
        else if (sql[j] === q) break
        else j++
      }
      result += sql.slice(i, j + 1)
      i = j + 1
      continue
    }
    const m = ch === '$' ? /^\$(\d+)/.exec(sql.slice(i)) : null
    if (m) {
      const n = Number(m[1])
      if (n < 1 || n > params.length) throw new SqlRefused(`placeholder $${n} has no value`)
      if (d === 'mysql') {
        out.push(params[n - 1])
        result += '?'
      } else result += `@p${n}`
      i += m[0].length
      continue
    }
    result += ch
    i++
  }
  return { sql: result, params: d === 'mysql' ? out : params }
}

/** What each real driver implements. Thin on purpose: the policy lives in `createSqlDatabase`. */
export interface SqlSession {
  /** Runs inside a transaction the driver opened as read only when `readOnly` is set. */
  run(sql: string, params: unknown[]): Promise<Record<string, any>[]>
}
export interface SqlDriver {
  dialect: SqlDialect
  /** One transaction. The driver sets read only (Postgres, MySQL) and the statement timeout. */
  withTransaction<T>(o: { readOnly: boolean; timeoutMs: number }, fn: (s: SqlSession) => Promise<T>): Promise<T>
  close(): Promise<void>
}

export interface SqlOptions {
  /** Defaults to true. A read-write connection must be asked for. */
  readOnly?: boolean
  maxRows?: number
  timeoutMs?: number
}

/** A `Database` port over any dialect, with read-only enforced in the text check and in the transaction. */
export function createSqlDatabase(driver: SqlDriver, o: SqlOptions = {}): Database {
  const readOnly = o.readOnly !== false
  const maxRows = o.maxRows ?? 10_000
  const timeoutMs = o.timeoutMs ?? 30_000
  const d = driver.dialect
  const db: Database = {
    readOnly,
    async query<T = Record<string, any>>(sql: string, params: unknown[] = []): Promise<T[]> {
      if (readOnly) {
        const c = checkReadOnlySql(sql, d)
        if (!c.ok) throw new SqlRefused(`read-only connection refused the query: ${c.reason}`)
      }
      const b = bindParams(sql, params, d)
      const rows = await driver.withTransaction({ readOnly, timeoutMs }, (s) => s.run(b.sql, b.params))
      if (rows.length > maxRows) throw new SqlRefused(`the query returned more than ${maxRows} rows; add a limit or a filter`)
      return rows as T[]
    },
    async exec(sql: string) {
      if (readOnly) throw new SqlRefused('read-only connection refused exec')
      const b = bindParams(sql, [], d)
      await driver.withTransaction({ readOnly: false, timeoutMs }, (s) => s.run(b.sql, b.params))
    },
    async transaction<T>(fn: (tx: Database) => Promise<T>): Promise<T> {
      if (readOnly) throw new SqlRefused('read-only connection refused a transaction')
      return driver.withTransaction({ readOnly: false, timeoutMs }, (s) =>
        fn({
          query: async (sql, params = []) => {
            const b = bindParams(sql, params, d)
            return (await s.run(b.sql, b.params)) as any
          },
          exec: async (sql) => void (await s.run(sql, [])),
          transaction: () => {
            throw new Error('nested transactions are not supported')
          },
        }),
      )
    },
  }
  return Object.assign(db, { close: () => driver.close() })
}

// ---- real drivers (each loads its library only when used; never run in tests against a real server) ----

/** Postgres through `pg`. Read only transactions: `BEGIN READ ONLY`. */
export async function postgresDriver(connectionString: string): Promise<SqlDriver> {
  const { default: pg } = await import('pg')
  const pool = new pg.Pool({ connectionString, max: 4 })
  // the pool is kept: a connection the server drops while idle must not end the process. The next call connects again.
  pool.on('error', () => {})
  return pgDriverFromPool(pool)
}
export function pgDriverFromPool(pool: { connect(): Promise<{ query(sql: string, p?: unknown[]): Promise<{ rows: any[] }>; release(): void }>; end(): Promise<void> }): SqlDriver {
  return {
    dialect: 'postgres',
    async withTransaction({ readOnly, timeoutMs }, fn) {
      const c = await pool.connect()
      try {
        await c.query(readOnly ? 'BEGIN READ ONLY' : 'BEGIN')
        await c.query(`SET LOCAL statement_timeout = ${Math.floor(timeoutMs)}`)
        const r = await fn({ run: async (sql, p) => (await c.query(sql, p)).rows })
        await c.query('COMMIT')
        return r
      } catch (e) {
        await c.query('ROLLBACK').catch(() => {})
        throw e
      } finally {
        c.release()
      }
    },
    close: () => pool.end(),
  }
}

/** MySQL (and MariaDB) through `mysql2`. `START TRANSACTION READ ONLY` is in the MySQL reference manual. */
export async function mysqlDriver(uri: string): Promise<SqlDriver> {
  const mysql = await import('mysql2/promise')
  const pool = mysql.createPool({ uri, connectionLimit: 4 })
  return mysqlDriverFromPool(pool as any)
}
export function mysqlDriverFromPool(pool: { getConnection(): Promise<{ query(o: any, p?: unknown[]): Promise<[any, any]>; release(): void }>; end(): Promise<void> }): SqlDriver {
  return {
    dialect: 'mysql',
    async withTransaction({ readOnly, timeoutMs }, fn) {
      const c = await pool.getConnection()
      try {
        await c.query(readOnly ? 'START TRANSACTION READ ONLY' : 'START TRANSACTION')
        const r = await fn({
          run: async (sql, p) => {
            const [rows] = await c.query({ sql, timeout: timeoutMs }, p)
            return Array.isArray(rows) ? rows : []
          },
        })
        await c.query('COMMIT')
        return r
      } catch (e) {
        await c.query('ROLLBACK').catch(() => {})
        throw e
      } finally {
        c.release()
      }
    },
    close: () => pool.end(),
  }
}

/**
 * SQL Server through `mssql`. SQL Server has no read-only transaction, so read-only rests on the text check
 * plus a login that only has db_datareader. The docs for the connection say so.
 */
export async function mssqlDriver(connectionString: string): Promise<SqlDriver> {
  const mssql = await import('mssql')
  const pool = await new mssql.ConnectionPool(connectionString).connect()
  // as for Postgres: the pool is kept, and an error on an idle connection must not end the process
  pool.on('error', () => {})
  return mssqlDriverFromPool(pool as any)
}
export function mssqlDriverFromPool(pool: { request(): { input(n: string, v: unknown): unknown; query(sql: string): Promise<{ recordset?: any[] }> }; close(): Promise<void> }): SqlDriver {
  return {
    dialect: 'mssql',
    async withTransaction({ timeoutMs }, fn) {
      void timeoutMs
      return fn({
        run: async (sql, p) => {
          const req = pool.request()
          p.forEach((v, i) => req.input(`p${i + 1}`, v))
          return (await req.query(sql)).recordset ?? []
        },
      })
    },
    close: () => pool.close(),
  }
}

/** Database driver for connection kinds `postgres-sql`, `mysql`, `mssql`. The secret is the connection string. */
export function sqlDriver(dialect: SqlDialect) {
  return async ({ settings, secret }: DriverContext): Promise<Database> => {
    if (!secret) throw new Error(`${dialect} connection needs a secret (a connection string in the vault)`)
    const driver = dialect === 'postgres' ? await postgresDriver(secret) : dialect === 'mysql' ? await mysqlDriver(secret) : await mssqlDriver(secret)
    return createSqlDatabase(driver, { readOnly: settings.readOnly !== false, maxRows: settings.maxRows, timeoutMs: settings.timeoutMs })
  }
}
