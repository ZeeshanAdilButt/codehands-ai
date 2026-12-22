import { describe, it, expect } from 'vitest'
import { allMigrations, createPgliteDatabase, migrate } from '@ap/adapters'

describe('postgres adapter and row level security', () => {
  it('migrates and isolates tenants', async () => {
    const root = await createPgliteDatabase()
    const applied = await migrate(root)
    expect(applied).toEqual(allMigrations().map((m) => m.id))
    expect(await migrate(root)).toEqual([])
    await root.query(`insert into tenants (id, name) values ('a','A'),('b','B')`)
    const a = root.forTenant('a')
    const b = root.forTenant('b')
    await a.query(`insert into prompts (tenant_id, key) values ('a','k1')`)
    await b.query(`insert into prompts (tenant_id, key) values ('b','k2')`)
    expect((await a.query('select key from prompts')).map((r) => r.key)).toEqual(['k1'])
    expect((await b.query('select key from prompts')).map((r) => r.key)).toEqual(['k2'])
    await expect(a.query(`insert into prompts (tenant_id, key) values ('b','x')`)).rejects.toThrow()
    await a.transaction(async (tx) => {
      await tx.query(`insert into prompts (tenant_id, key) values ('a','k3')`)
      expect((await tx.query('select key from prompts')).length).toBe(2)
    })
    await root.close()
  })
})
