import { readdirSync, readFileSync } from 'node:fs'
import { DatabaseSync, type SQLInputValue } from 'node:sqlite'
import { fileURLToPath } from 'node:url'
import type { Database, Statement } from '../src/d1.ts'

/** D1 is SQLite. This gives Node's own SQLite the same few calls, for tests and for working on this computer. */
export function openDatabase(file = ':memory:'): Database & { close(): void } {
  const db = new DatabaseSync(file)
  const folder = fileURLToPath(new URL('../migrations/', import.meta.url))
  const done = (db.prepare('PRAGMA user_version').get() as { user_version: number }).user_version
  readdirSync(folder).filter((f) => f.endsWith('.sql')).sort().slice(done).forEach((f, i) => db.exec(`BEGIN; ${readFileSync(folder + f, 'utf8')}; PRAGMA user_version = ${done + i + 1}; COMMIT`))

  const statement = (sql: string, values: SQLInputValue[] = []): Statement & { now(): { meta: { changes: number } } } => {
    // node:sqlite takes ?1 by name and ? by place
    const args = (): [Record<string, SQLInputValue>] | SQLInputValue[] => (/\?\d/.test(sql) ? [Object.fromEntries(values.map((v, i) => [`?${i + 1}`, v]))] : values)
    const run = () => ({ meta: { changes: Number(db.prepare(sql).run(...(args() as SQLInputValue[])).changes) } })
    return {
      bind: (...v) => statement(sql, v),
      all: async <T>() => ({ results: db.prepare(sql).all(...(args() as SQLInputValue[])) as T[] }),
      first: async <T>() => (db.prepare(sql).get(...(args() as SQLInputValue[])) as T | undefined) ?? null,
      run: async () => run(),
      now: run,
    }
  }
  return {
    prepare: (sql) => statement(sql),
    async batch(list) {
      db.exec('BEGIN')
      try {
        const out = list.map((s) => (s as ReturnType<typeof statement>).now())
        db.exec('COMMIT')
        return out
      } catch (e) { db.exec('ROLLBACK'); throw e }
    },
    close: () => db.close(),
  }
}
