import pg from 'pg'
import type { DatabaseRoot } from '@ap/ports'
import { createRoot, type SqlDriver } from './database.ts'

/** Real Postgres through DATABASE_URL. Not exercised by the tests (no server on the test machine). */
export function createPgDatabase(connectionString: string): DatabaseRoot {
  const pool = new pg.Pool({ connectionString, max: 10 })
  const driver: SqlDriver = {
    async query(sql, params) {
      return (await pool.query(sql, params as any[])).rows
    },
    async exec(sql) {
      await pool.query(sql)
    },
    async tx(fn) {
      const c = await pool.connect()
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
  }
  return createRoot(driver)
}
