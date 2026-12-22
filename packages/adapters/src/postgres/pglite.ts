import { PGlite } from '@electric-sql/pglite'
import type { DatabaseRoot } from '@ap/ports'
import { createRoot, type SqlDriver } from './database.ts'

/** Embedded Postgres. `dataDir` omitted means in memory; a folder path means it survives restarts. */
export async function createPgliteDatabase(opts: { dataDir?: string } = {}): Promise<DatabaseRoot> {
  const pg = await PGlite.create(opts.dataDir)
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
    close: () => pg.close(),
  }
  return createRoot(driver)
}
