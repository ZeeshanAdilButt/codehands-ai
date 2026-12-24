import { describe, it, expect, afterAll } from 'vitest'
import { createPgliteDatabase, dumpLogical, restoreLogical } from '@ap/adapters'
import { AccountService } from '@ap/services'
import { migrateAll } from '@ap/control-api'
import { T, basicLib, deploy, miniPlatform, runOnce } from './helpers.ts'

const WF = `
workflow: double-it
nodes:
  start: { use: triggers/manual }
  twice: { use: code/double, in: { n: $.trigger.n } }
edges:
  - start -> twice
`
const COST = { N: 16, r: 8, p: 1 }
const PW = 'correct horse battery'
const closers: (() => Promise<unknown>)[] = []
afterAll(() => Promise.all(closers.map((c) => c())))

describe('logical backup and restore', () => {
  it('copies every table into a fresh database: accounts, runs, events; sign-in and isolation still work', async () => {
    const a = await miniPlatform(basicLib, { accountCost: COST })
    closers.push(() => a.close())
    await deploy(a, WF)
    await runOnce(a, 'double-it', { n: 4 })
    await a.accounts.createUser({ email: 'o@x.test', password: PW, role: 'agency-owner' })
    await a.accounts.createWorkspace({ id: 'other', name: 'Other' }, 'o')
    await a.accounts.createUser({ email: 'c@x.test', password: PW, role: 'client-staff', tenantId: T })
    const signedIn = await a.accounts.login('o@x.test', PW)

    const dump = await dumpLogical(a.root)
    expect(dump.tables.sessions).toBeUndefined() // sign-ins are not carried over
    expect(JSON.stringify(dump)).not.toContain(signedIn.token)
    expect(dump.tables.users).toHaveLength(2)

    const b = await createPgliteDatabase()
    closers.push(() => b.close())
    await migrateAll(b)
    const res = await restoreLogical(b, JSON.parse(JSON.stringify(dump))) // through JSON, as a file would
    expect(res.rows).toBeGreaterThan(20)

    // same row counts everywhere
    const again = await dumpLogical(b)
    for (const [t, rows] of Object.entries(dump.tables)) expect(again.tables[t]?.length, t).toBe(rows.length)

    // the restored copy works: password sign-in, the run is there, tenants stay apart, ids continue
    const acc = new AccountService(b, { cost: COST })
    expect((await acc.login('c@x.test', PW)).principal.memberships[0]).toMatchObject({ role: 'client-staff', tenantId: T })
    expect((await b.forTenant(T).query('select status from runs'))[0].status).toBe('finished')
    expect(await b.forTenant('other').query('select id from runs')).toEqual([])
    await b.forTenant(T).query(`insert into audit_log (tenant_id, actor, action) values ($1,'t','after-restore')`, [T])
    await b.forTenant(T).query(`insert into events (tenant_id, run_id, seq, type, ts) values ($1,'r',1,'x',now())`, [T])
  })

  it('restores a file made before a column existed: the new column gets its default', async () => {
    const a = await miniPlatform(basicLib, { accountCost: COST })
    closers.push(() => a.close())
    await a.reviewNotices.save(T, { enabled: true, emails: ['desk@x.test'] })
    const dump = await dumpLogical(a.root)
    // what an install from before the answer links writes: no such columns, and not their migration
    for (const row of dump.tables.review_notice_settings) {
      delete row.answer_links
      delete row.link_hours
    }
    dump.migrations = dump.migrations.filter((id) => id !== 40)

    const b = await createPgliteDatabase()
    closers.push(() => b.close())
    await migrateAll(b)
    await restoreLogical(b, JSON.parse(JSON.stringify(dump)))
    expect((await b.forTenant(T).query('select answer_links, link_hours, enabled from review_notice_settings'))[0]).toEqual({ answer_links: false, link_hours: 72, enabled: true })
  })

  it('refuses to restore into a database that already has data, or one that is behind on migrations', async () => {
    const a = await miniPlatform(basicLib, { accountCost: COST })
    closers.push(() => a.close())
    const dump = await dumpLogical(a.root)
    await expect(restoreLogical(a.root, dump)).rejects.toThrow(/not empty/)
    const raw = await createPgliteDatabase()
    closers.push(() => raw.close())
    await raw.exec('create table schema_migrations (id int primary key, name text, at timestamptz default now())')
    await expect(restoreLogical(raw, dump)).rejects.toThrow(/lacks migrations/)
    await expect(restoreLogical(raw, { ...dump, format: 'other' as any })).rejects.toThrow(/not a Code Hands AI/)
  })
})

