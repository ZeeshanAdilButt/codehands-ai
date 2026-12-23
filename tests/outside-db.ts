/**
 * Runs the test files on a real Postgres server instead of the embedded one. Set AP_TEST_ON_POSTGRES to a login that
 * may create databases and has the role ap_app, and is neither superuser nor BYPASSRLS, so row level security really
 * applies. tools/postgres-tests.sh does this. Every place a test asks for an embedded database gets its own database
 * on that server; one with a data folder writes the database's name
 * into it, so the same folder (also after it was moved) gets the same database again. Without the variable
 * nothing changes. The databases are left behind: use a server that is thrown away.
 */
import { randomBytes } from 'node:crypto'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { vi } from 'vitest'

const url = process.env.AP_TEST_ON_POSTGRES

if (url) {
  vi.doMock('../packages/adapters/src/postgres/pglite.ts', async () => {
    const { default: pg } = await import('pg')
    const { createPgDatabase } = await import('../packages/adapters/src/postgres/pg.ts')
    return {
      createPgliteDatabase: async (o: { dataDir?: string } = {}) => {
        const marker = o.dataDir ? join(o.dataDir, 'outside-db-name') : undefined
        let name: string | undefined
        try {
          if (marker) name = readFileSync(marker, 'utf8')
        } catch {
          // a new folder
        }
        name ??= `ap_t_${randomBytes(12).toString('hex')}`
        if (marker) {
          mkdirSync(o.dataDir!, { recursive: true })
          writeFileSync(marker, name)
        }
        const admin = new pg.Client({ connectionString: url })
        await admin.connect()
        try {
          await admin.query(`create database ${name}`)
        } catch (e) {
          if ((e as { code?: string }).code !== '42P04') throw e // it exists: the data folder was used before
        } finally {
          await admin.end()
        }
        const target = new URL(url)
        target.pathname = `/${name}`
        return createPgDatabase(target.href)
      },
    }
  })
}
