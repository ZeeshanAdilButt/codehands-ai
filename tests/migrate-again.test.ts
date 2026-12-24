import { describe, expect, it } from 'vitest'
import { createPgliteDatabase } from '@ap/adapters'
import { migrateAll } from '@ap/control-api'

/**
 * What restoring a dump taken before an upgrade over the running database leaves behind: the newer tables and their
 * policies are still there, but the list of applied migrations is the old one. Migrating again must get through.
 */
describe('migrating a database that already has the tables of a later migration', () => {
  it('applies the security policies again instead of stopping at one that exists', async () => {
    const db = await createPgliteDatabase()
    await migrateAll(db)
    const policies = async () => (await db.query<{ n: number }>('select count(*)::int as n from pg_policies'))[0]!.n
    const before = await policies()
    await db.query('delete from schema_migrations where id in (5, 8, 10, 101) or id between 15 and 99')
    await db.query('delete from quality_migrations where id = 2')
    await migrateAll(db)
    expect(await policies()).toBe(before)
    await db.close()
  })
})
