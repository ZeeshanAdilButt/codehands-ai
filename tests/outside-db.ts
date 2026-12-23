/**
 * Runs the test files on a real Postgres server instead of the embedded one. Set AP_TEST_ON_POSTGRES to a login that
 * may create databases and has the role ap_app, and is neither superuser nor BYPASSRLS, so row level security really
 * applies. tools/postgres-tests.sh does this. Every place a test asks for an embedded database gets its own database
 * on that server; one with a data folder gets the same database again, like the folder would. Without the variable
 * nothing changes. The databases are left behind: use a server that is thrown away.
 */
import { createHash, randomBytes } from 'node:crypto'
import { vi } from 'vitest'

const url = process.env.AP_TEST_ON_POSTGRES

if (url) {
  vi.doMock('../packages/adapters/src/postgres/pglite.ts', async () => {
    const { default: pg } = await import('pg')
    const { createPgDatabase } = await import('../packages/adapters/src/postgres/pg.ts')
    return {
      createPgliteDatabase: async (o: { dataDir?: string } = {}) => {
        const name = `ap_t_${o.dataDir ? createHash('sha256').update(o.dataDir).digest('hex').slice(0, 24) : randomBytes(12).toString('hex')}`
        const admin = new pg.Client({ connectionString: url })
        await admin.connect()
        try {
          await admin.query(`create database ${name}`)
        } catch (e) {
          if ((e as { code?: string }).code !== '42P04') throw e // it exists: the same data folder as before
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
