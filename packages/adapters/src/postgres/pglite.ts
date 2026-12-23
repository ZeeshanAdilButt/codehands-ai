import { PGlite } from '@electric-sql/pglite'
import type { DatabaseRoot } from '@ap/ports'
import { createRoot, type SqlDriver } from './database.ts'

/** Embedded Postgres. `dataDir` omitted means in memory; a folder path means it survives restarts. */
export async function createPgliteDatabase(opts: { dataDir?: string; analyzeMs?: number } = {}): Promise<DatabaseRoot> {
  const pg = await PGlite.create(opts.dataDir)
  // the embedded build has no autovacuum: without table statistics the planner picks plans that block the whole process
  const analyze = () => pg.exec('analyze').then(() => {}, () => {})
  await analyze()
  const timer = setInterval(() => void analyze(), opts.analyzeMs ?? 5 * 60_000)
  timer.unref()
  // once more soon after the start: a first day fills the tables long before the first interval is over
  const first = setTimeout(() => void analyze(), Math.min(opts.analyzeMs ?? 30_000, 30_000))
  first.unref()
  const driver: SqlDriver = {
    async query(sql, params) {
      const r = await pg.query(sql, params as any[])
      return r.rows as any[]
    },
    async exec(sql) {
      await pg.exec(sql)
    },
    async tx(fn) {
      return pg.transaction(async (t) =>
        fn({
          query: async (sql, params) => (await t.query(sql, params as any[])).rows as any[],
          exec: async (sql) => {
            await t.exec(sql)
          },
        }),
      )
    },
    close: () => {
      clearInterval(timer)
      clearTimeout(first)
      return pg.close()
    },
  }
  return createRoot(driver)
}
