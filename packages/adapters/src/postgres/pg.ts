import pg from 'pg'
import type { DatabaseRoot } from '@ap/ports'
import { createLogger } from '../log.ts'
import { createRoot, type SqlDriver } from './database.ts'

/** Real Postgres through DATABASE_URL. The tests run on it with tools/postgres-tests.sh. */
export function createPgDatabase(connectionString: string, o: { connectTimeoutMs?: number } = {}): DatabaseRoot {
  // without a limit, a server that accepts the connection and then says nothing hangs the caller for ever
  const timeout = o.connectTimeoutMs ?? 10_000
  // a worker's jobs each need a connection or two, and the rest of the process needs some
  const jobs = Number(process.env.AP_WORKER_CONCURRENCY) || 4
  const pool = new pg.Pool({ connectionString, max: Math.max(10, jobs * 2 + 4), connectionTimeoutMillis: timeout, keepAlive: true })
  const explain = (e: unknown): never => {
    if (!/timeout exceeded when trying to connect|due to connection timeout|timeout expired/i.test((e as Error)?.message ?? '')) throw e
    throw new Error(`the database did not answer within ${timeout / 1000} s: check DATABASE_URL, that the server is running and reachable, and that it has a free connection`)
  }
  // A restarted server or a dropped network closes connections. Without listeners that ends the process, and the error
  // object carries the whole client, password included: log only the code. The pool connects again on the next query.
  const log = createLogger()
  pool.on('error', (e: Error & { code?: string }) => log.warn('database connection lost', { code: e.code }))
  pool.on('connect', (client) => client.on('error', () => {}))
  const driver: SqlDriver = {
    async query(sql, params) {
      return (await pool.query(sql, params as any[]).catch(explain)).rows
    },
    async exec(sql) {
      await pool.query(sql).catch(explain)
    },
    async tx(fn) {
      const c = await pool.connect().catch(explain)
      try {
        await c.query('begin')
        const out = await fn({
          query: async (sql, params) => (await c.query(sql, params as any[])).rows,
          exec: async (sql) => {
            await c.query(sql)
          },
        })
        await c.query('commit')
        return out
      } catch (e) {
        await c.query('rollback').catch(() => {})
        throw e
      } finally {
        c.release()
      }
    },
    close: () => pool.end(),
    stats: () => ({ total: pool.totalCount, idle: pool.idleCount, waiting: pool.waitingCount, max: 10 }),
  }
  return createRoot(driver)
}
