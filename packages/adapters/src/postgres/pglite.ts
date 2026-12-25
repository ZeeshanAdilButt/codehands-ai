import { existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { PGlite } from '@electric-sql/pglite'
import type { DatabaseRoot } from '@ap/ports'
import { createRoot, type SqlDriver } from './database.ts'

const pidFile = (dataDir: string) => `${dataDir}.pid`

/**
 * The process that has the embedded database open, or undefined. Two at once damage it, and it has no lock of its own,
 * so a command that writes looks here first.
 */
export function embeddedDatabaseUser(dataDir: string): number | undefined {
  if (!existsSync(pidFile(dataDir))) return undefined
  const pid = Number(readFileSync(pidFile(dataDir), 'utf8'))
  if (!pid || pid === process.pid) return undefined
  try {
    process.kill(pid, 0) // sends nothing, only asks whether it is there
    return pid
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === 'EPERM' ? pid : undefined
  }
}

/** Embedded Postgres. `dataDir` omitted means in memory; a folder path means it survives restarts. */
export async function createPgliteDatabase(opts: { dataDir?: string; analyzeMs?: number } = {}): Promise<DatabaseRoot> {
  const pg = await PGlite.create(opts.dataDir)
  // the embedded build has no autovacuum: without table statistics the planner picks plans that block the whole process
  let analyzing = false
  let closed = false
  const analyze = async () => {
    if (analyzing || closed) return
    analyzing = true
    try {
      await pg.exec('analyze')
    } catch {
      /* ignore */
    } finally {
      analyzing = false
    }
  }
  await analyze()
  const timer = setInterval(() => void analyze(), opts.analyzeMs ?? 5 * 60_000)
  timer.unref()
  // once more soon after the start: a first day fills the tables long before the first interval is over
  const first = setTimeout(() => void analyze(), Math.min(opts.analyzeMs ?? 30_000, 30_000))
  first.unref()
  // the first one in keeps the note
  const noted = opts.dataDir && !embeddedDatabaseUser(opts.dataDir) ? pidFile(opts.dataDir) : undefined
  if (noted) writeFileSync(noted, String(process.pid))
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
    close: async () => {
      closed = true
      clearInterval(timer)
      clearTimeout(first)
      await pg.close()
      if (noted) rmSync(noted, { force: true })
    },
  }
  return createRoot(driver)
}
