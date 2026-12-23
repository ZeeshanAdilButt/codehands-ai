import { describe, it, expect, afterAll, beforeAll } from 'vitest'
import { parseClientTables } from '@ap/core'
import { BUILD_SYSTEM } from '@ap/builder'
import { createPgliteDatabase, dumpLogical, restoreLogical } from '@ap/adapters'
import { createPlatform, migrateAll, type Platform } from '@ap/control-api'
import { ClientTableService } from '@ap/services'
import { defineComponent, tools } from '@ap/components'
import { z } from 'zod'
import { deploy, manual, miniPlatform, runOnce, T } from './helpers.ts'

const ORDERS = `
tables:
  orders:
    columns:
      order_no: text
      customer: text
      total: number
      lines: json
      due: date
      seen_at: timestamp
    key: [order_no]
    required: [customer]
`
const declared = parseClientTables(ORDERS)
const FOLDER = 'clients/a/shop'

describe('tables.yaml', () => {
  it('reads names, typed columns and keys', () => {
    expect(declared).toEqual([{ name: 'orders', columns: { order_no: 'text', customer: 'text', total: 'number', lines: 'json', due: 'date', seen_at: 'timestamp' }, key: ['order_no'], required: ['customer'] }])
  })

  it('says what is wrong with a declaration', () => {
    const bad = (body: string, why: RegExp) => expect(() => parseClientTables(body), body).toThrow(why)
    bad('tables: { Orders: { columns: { a: text }, key: [a] } }', /Orders/)
    bad('tables: { orders: { columns: { a: money }, key: [a] } }', /columns\.a/)
    bad('tables: { orders: { columns: { a: text }, key: [] } }', /key/)
    bad('tables: { orders: { columns: { a: text }, key: [b] } }', /"b"/)
    bad('tables: { orders: { columns: { a: text }, key: [a], required: [b] } }', /"b"/)
    bad('tables: { orders: { columns: { a: text, tenant_id: text }, key: [a] } }', /tenant_id/)
    bad('tables: { orders: { columns: { a: text, env: text }, key: [a] } }', /env/)
    bad('tables: { orders: { columns: { a: json }, key: [a] } }', /key/)
    bad('tables: { orders: { columns: { a: text }, key: [a], indexes: [a] } }', /indexes/)
    bad('tables: { "a\\"b": { columns: { a: text }, key: [a] } }', /a"b/)
    bad('tables: [', /yaml|YAML|flow|end/i)
    expect(parseClientTables('')).toEqual([])
  })
})

describe('client data tables', () => {
  let p: Platform
  let tables: ClientTableService
  const apply = async (tenant: string, folder: string, yaml: string) => {
    const t = parseClientTables(yaml)
    const plan = await tables.plan(tenant, folder, t)
    return tables.apply(tenant, folder, t, { hash: plan.hash, by: 'owner@test' })
  }
  const physical = async (tenant: string) => (await tables.applied(tenant)).find((x) => x.name === 'orders')!.physical

  beforeAll(async () => {
    p = await createPlatform()
    for (const t of ['a', 'b']) await p.services.admin.ensureTenant(t)
    tables = p.services.clientTables
  }, 60000)
  afterAll(async () => {
    await p.close()
  })

  it('shows the exact SQL first and changes nothing until it is applied', async () => {
    const plan = await tables.plan('a', FOLDER, declared)
    expect(plan.refused).toEqual([])
    expect(plan.changes).toEqual([{ table: 'orders', text: 'create the table' }])
    const sql = plan.statements.join('\n')
    expect(sql).toMatch(/create table "ct_[0-9a-f]{12}_orders"/)
    expect(sql).toContain('enable row level security')
    expect(sql).toContain('create policy tenant_isolation')
    expect(sql).toContain('grant select, insert, update on')
    await expect(p.root.query(`select 1 from "ct_${'0'.repeat(12)}_orders"`)).rejects.toThrow()
    expect(await tables.applied('a')).toEqual([])
    await expect(tables.rows('a', 'live').find('orders')).rejects.toThrow(/no data table "orders"/)
  })

  it('refuses a plan hash that is not the one on screen, then applies and records exactly the SQL shown', async () => {
    await expect(tables.apply('a', FOLDER, declared, { hash: 'something else', by: 'x' })).rejects.toThrow(/changed/)
    expect(await tables.applied('a')).toEqual([])

    const plan = await tables.plan('a', FOLDER, declared)
    await tables.apply('a', FOLDER, declared, { hash: plan.hash, by: 'owner@test' })
    expect(Object.keys((await tables.applied('a'))[0].definition.columns)).toEqual(Object.keys(declared[0].columns))
    const [change] = await tables.history('a', FOLDER)
    expect(change).toMatchObject({ table: 'orders', by: 'owner@test', statements: plan.statements })
    const after = await tables.plan('a', FOLDER, declared)
    expect(after).toMatchObject({ changes: [], statements: [], refused: [] })
    // kept apart from the core migrations
    expect((await p.root.query(`select count(*)::int as n from schema_migrations where name like '%orders%'`))[0].n).toBe(0)
  })

  it('inserts, finds and updates rows, and hands them back as plain JSON', async () => {
    const t = tables.rows('a', 'live')
    const row = { order_no: 'A-1', customer: 'Northwind', total: 12.5, lines: [{ sku: 'X', qty: 2 }], due: '2026-03-01', seen_at: '2026-03-01T09:30:00Z' }
    expect(await t.insert('orders', row)).toEqual({ inserted: true })
    // a retried box inserts the same key again: nothing is doubled and nothing is overwritten
    expect(await t.insert('orders', { ...row, customer: 'Someone else' })).toEqual({ inserted: false })
    const { rows } = await t.find('orders', { where: { order_no: 'A-1' } })
    expect(rows).toHaveLength(1)
    expect(rows[0]).toMatchObject({ order_no: 'A-1', customer: 'Northwind', total: 12.5, lines: [{ sku: 'X', qty: 2 }], due: '2026-03-01' })
    expect(new Date(rows[0].seen_at as string).toISOString()).toBe('2026-03-01T09:30:00.000Z')
    expect(Object.keys(rows[0])).not.toContain('tenant_id')

    expect(await t.update('orders', { order_no: 'A-1' }, { total: 20, due: null })).toEqual({ updated: true })
    expect(await t.update('orders', { order_no: 'nope' }, { total: 1 })).toEqual({ updated: false })
    expect((await t.find('orders', { where: { due: null } })).rows.map((r) => r.total)).toEqual([20])
  })

  it('refuses values, columns and filters that do not fit the declaration', async () => {
    const t = tables.rows('a', 'live')
    await expect(t.insert('orders', { order_no: 'B', customer: 'c', total: 'much' })).rejects.toThrow(/total/)
    await expect(t.insert('orders', { order_no: 'B', customer: 'c', due: '2026-02-30' })).rejects.toThrow(/due/)
    await expect(t.insert('orders', { order_no: 'B', customer: 'c', seen_at: '2026-01-01 10:00' })).rejects.toThrow(/seen_at/)
    await expect(t.insert('orders', { order_no: 'B' })).rejects.toThrow(/customer/)
    await expect(t.insert('orders', { customer: 'c' })).rejects.toThrow(/order_no/)
    await expect(t.insert('orders', { order_no: 'B', customer: 'c', tenant_id: 'b' })).rejects.toThrow(/tenant_id/)
    await expect(t.insert('orders', { order_no: 'B', customer: 'c', 'x") values (1); --': 1 })).rejects.toThrow(/no column/)
    await expect(t.find('orders', { where: { 'constructor': 'x' } })).rejects.toThrow(/no column/)
    await expect(t.find('orders"; drop table runs; --')).rejects.toThrow(/no data table/)
    await expect(t.update('orders', {}, { total: 1 })).rejects.toThrow(/key/)
    await expect(t.update('orders', { customer: 'Northwind' }, { total: 1 })).rejects.toThrow(/key/)
    await expect(t.update('orders', { order_no: 'A-1' }, {})).rejects.toThrow(/nothing to change/)
    await expect(t.update('orders', { order_no: 'A-1' }, { order_no: 'A-2' })).rejects.toThrow(/key/)
    await expect(t.update('orders', { order_no: 'A-1' }, { customer: null })).rejects.toThrow(/customer/)
    expect((await t.find('orders')).rows).toHaveLength(1)
  })

  it('keeps test rows and live rows apart', async () => {
    const draft = tables.rows('a', 'staging')
    expect((await draft.find('orders')).rows).toEqual([])
    await draft.insert('orders', { order_no: 'A-1', customer: 'Test run' })
    expect((await draft.find('orders')).rows.map((r) => r.customer)).toEqual(['Test run'])
    expect((await tables.rows('a', 'live').find('orders')).rows.map((r) => r.customer)).toEqual(['Northwind'])
  })

  it('does not let a second workspace read, change or add the rows, even going straight at the table', async () => {
    const name = await physical('a')
    const b = p.root.forTenant('b')
    expect((await p.root.query(`select count(*)::int as n from "${name}"`))[0].n).toBeGreaterThan(0)
    expect(await b.query(`select * from "${name}"`)).toEqual([])
    expect(await b.query(`update "${name}" set customer = 'mine' returning order_no`)).toEqual([])
    await expect(b.query(`insert into "${name}" (tenant_id, env, order_no, customer) values ('a', 'live', 'Z', 'z')`)).rejects.toThrow(/row-level security/)
    await expect(b.query(`delete from "${name}"`)).rejects.toThrow(/permission denied/)
    expect((await p.root.forTenant('a').query(`select order_no from "${name}"`)).length).toBeGreaterThan(0)
    // through the port there is no such table for b at all
    await expect(tables.rows('b', 'live').find('orders')).rejects.toThrow(/no data table/)
    expect(await tables.history('b')).toEqual([])
    expect(await b.query('select * from client_table_changes')).toEqual([])

    // the same name in another workspace is another table with other columns
    await apply('b', 'clients/b/shop', 'tables: { orders: { columns: { id: integer }, key: [id] } }')
    expect(await physical('b')).not.toBe(name)
    await tables.rows('b', 'live').insert('orders', { id: 7 })
    expect((await tables.rows('b', 'live').find('orders')).rows).toEqual([{ id: 7 }])
    expect((await tables.rows('a', 'live').find('orders')).rows.map((r) => r.order_no)).toEqual(['A-1'])
  })

  it('refuses changes that would drop or rewrite data, and then applies none of the file', async () => {
    const refused = async (yaml: string, why: RegExp, folder = FOLDER) => {
      const t = parseClientTables(yaml)
      const plan = await tables.plan('a', folder, t)
      expect(plan.refused.join(' | '), yaml).toMatch(why)
      expect(plan.statements).toEqual([])
      await expect(tables.apply('a', folder, t, { hash: plan.hash, by: 'x' })).rejects.toThrow(why)
    }
    await refused(ORDERS.replace('      total: number\n', ''), /column "total".*removed|removing.*"total"/i)
    await refused(ORDERS.replace('total: number', 'total: text'), /type of "total"/)
    await refused(ORDERS.replace('total: number', 'amount: number'), /"total"/)
    await refused(ORDERS.replace('key: [order_no]', 'key: [order_no, customer]'), /key/)
    await refused(ORDERS.replace('required: [customer]', 'required: [customer, total]'), /"total".*required/i)
    await refused(ORDERS.replace('      total: number\n', '      total: number\n      vat: number\n').replace('required: [customer]', 'required: [customer, vat]'), /"vat".*required/i)
    await refused('tables: {}', /removing the table "orders"/i)
    await refused(ORDERS.replace('orders:', 'order_list:'), /removing the table "orders"/i)
    await refused(ORDERS, /belongs to clients\/a\/shop/, 'clients/a/other')
    expect(await tables.history('a', FOLDER)).toHaveLength(1)
    expect((await tables.rows('a', 'live').find('orders')).rows).toHaveLength(1)
  })

  it('adds a column or table and relaxes a required column without touching the rows', async () => {
    const next = ORDERS.replace('      total: number\n', '      total: number\n      note: text\n').replace('required: [customer]', 'required: []') + '  customers:\n    columns: { code: text }\n    key: [code]\n'
    const plan = await tables.plan('a', FOLDER, parseClientTables(next))
    expect(plan.refused).toEqual([])
    expect(plan.changes.map((c) => c.text)).toEqual(['let "customer" be empty', 'add the column "note" (text)', 'create the table'])
    expect(plan.statements.join('\n')).not.toMatch(/\bdrop (table|column)\b|\btype\b/i)
    await apply('a', FOLDER, next)
    const t = tables.rows('a', 'live')
    expect((await t.find('orders')).rows[0]).toMatchObject({ order_no: 'A-1', total: 20, note: null })
    await t.insert('orders', { order_no: 'A-3' })
    await t.insert('customers', { code: 'N' })
    expect((await t.find('orders', { limit: 1 })).rows).toHaveLength(1)
  })

  it('survives a logical backup and restore', async () => {
    const dump = await dumpLogical(p.root)
    const fresh = await createPgliteDatabase()
    await migrateAll(fresh)
    await restoreLogical(fresh, dump)
    const there = new ClientTableService(fresh)
    expect((await there.rows('a', 'live').find('orders')).rows.map((r) => r.order_no)).toEqual(['A-1', 'A-3'])
    expect((await there.rows('b', 'live').find('orders')).rows).toEqual([{ id: 7 }])
    expect(await there.history('a', FOLDER)).toHaveLength((await tables.history('a', FOLDER)).length)
    const name = (await there.applied('a')).find((x) => x.name === 'orders')!.physical
    expect(await fresh.forTenant('b').query(`select * from "${name}"`)).toEqual([])
    await fresh.close()
  }, 60000)
})

describe('column names that read like parts of the platform SQL', () => {
  // `t` is what the statements call the table, `row` is what find calls its answer
  const YAML = `
tables:
  notes:
    columns: { id: text, t: text }
    key: [id]
  blobs:
    columns: { id: text, t: json }
    key: [id]
  ranks:
    columns: { a: text, row: integer }
    key: [row]
`
  const rows = {
    notes: [{ id: '1', t: 'hello' }],
    blobs: [{ id: '1', t: { secret: 'x' } }],
    ranks: [{ a: 'b', row: 1 }, { a: 'a', row: 2 }],
  }
  let p: Platform
  const find = async (tables: ClientTableService, name: string) => (await tables.rows('a', 'live').find(name)).rows

  beforeAll(async () => {
    p = await createPlatform()
    await p.services.admin.ensureTenant('a')
    const t = p.services.clientTables
    const declared = parseClientTables(YAML)
    await t.apply('a', FOLDER, declared, { hash: (await t.plan('a', FOLDER, declared)).hash, by: 'owner' })
    for (const [name, list] of Object.entries(rows)) for (const row of [...list].reverse()) await t.rows('a', 'live').insert(name, row)
  }, 60000)
  afterAll(async () => {
    await p.close()
  })

  it('finds whole rows from a table with a column called t', async () => {
    expect(await find(p.services.clientTables, 'notes')).toEqual(rows.notes)
    expect(await find(p.services.clientTables, 'blobs')).toEqual(rows.blobs)
  })

  it('orders by a key column called row', async () => {
    expect(await find(p.services.clientTables, 'ranks')).toEqual(rows.ranks)
  })

  it('backs up and restores whole rows', async () => {
    const dump = await dumpLogical(p.root)
    const fresh = await createPgliteDatabase()
    await migrateAll(fresh)
    await restoreLogical(fresh, dump)
    for (const [name, list] of Object.entries(rows)) expect(await find(new ClientTableService(fresh), name)).toEqual(list)
    await fresh.close()
  }, 60000)
})

describe('a box and client data tables', () => {
  it('tells the code writing AI about every table tool, and that there is no SQL', () => {
    const names = tools.map((t) => t.name).filter((n) => n.startsWith('table-'))
    expect(names).toHaveLength(3)
    for (const n of [...names, 'tables.yaml']) expect(BUILD_SYSTEM).toContain(n)
  })

  const save = defineComponent({
    kind: 'action',
    name: 'actions/save-order',
    config: z.object({}),
    input: z.object({ n: z.number() }),
    output: z.object({ inserted: z.boolean(), found: z.number() }),
    tools: ['table-insert', 'table-find', 'table-update'],
    async run({ input, ctx }) {
      const { inserted } = await ctx.tools.call<{ inserted: boolean }>('table-insert', { table: 'orders', row: { order_no: `N-${input.n}`, customer: 'c' } })
      await ctx.tools.call('table-update', { table: 'orders', key: { order_no: `N-${input.n}` }, set: { total: input.n } })
      const { rows } = await ctx.tools.call<{ rows: unknown[] }>('table-find', { table: 'orders', where: { order_no: `N-${input.n}` } })
      return { inserted, found: rows.length }
    },
  })
  const WF = `
workflow: keep-orders
nodes:
  start: { use: triggers/manual }
  keep: { use: actions/save-order, in: { n: $.trigger.n } }
edges:
  - start -> keep
`

  it('can be tried on an input with no recorded run: the writes get a stand-in answer and nothing is written', async () => {
    // what scoring a hand written test case does
    const keepOnly = defineComponent({
      kind: 'action',
      name: 'actions/keep-only',
      config: z.object({}),
      input: z.object({ n: z.number() }),
      output: z.object({ inserted: z.boolean(), updated: z.boolean() }),
      tools: ['table-insert', 'table-update'],
      async run({ input, ctx }) {
        const { inserted } = await ctx.tools.call<{ inserted: boolean }>('table-insert', { table: 'orders', row: { order_no: `N-${input.n}`, customer: 'c' } })
        const { updated } = await ctx.tools.call<{ updated: boolean }>('table-update', { table: 'orders', key: { order_no: `N-${input.n}` }, set: { total: input.n } })
        return { inserted, updated }
      },
    })
    const p = await miniPlatform([manual, keepOnly])
    const t = p.services.clientTables
    const plan = await t.plan(T, FOLDER, declared)
    await t.apply(T, FOLDER, declared, { hash: plan.hash, by: 'owner' })
    const bundle = await deploy(p, WF.replace('actions/save-order', 'actions/keep-only'))

    const tried = await p.engine.replayInput({ tenantId: T, workflow: 'keep-orders', input: { n: 3 }, bundleId: bundle.id })
    expect(tried.status).toBe('finished')
    const name = (await t.applied(T))[0].physical
    expect((await p.root.query(`select count(*)::int as n from "${name}"`))[0].n).toBe(0)
    await p.close()
  }, 60000)

  it('writes through the tools, a draft run writes test rows only, and a replay writes nothing', async () => {
    const p = await miniPlatform([manual, save])
    const t = p.services.clientTables
    const plan = await t.plan(T, FOLDER, declared)
    await t.apply(T, FOLDER, declared, { hash: plan.hash, by: 'owner' })
    const bundle = await deploy(p, WF)

    const live = await runOnce(p, 'keep-orders', { n: 1 })
    expect(live.run.status).toBe('finished')
    expect((live.run.output as any).nodes.keep).toEqual({ inserted: true, found: 1 })
    expect((await t.rows(T, 'live').find('orders')).rows).toMatchObject([{ order_no: 'N-1', total: 1 }])

    await p.services.deployments.setLabel(T, 'keep-orders', 'draft', bundle.id, { by: 'test' })
    const { runId } = await p.engine.createRun({ tenantId: T, workflow: 'keep-orders', input: { n: 2 }, triggerKind: 'api', label: 'draft' })
    await p.engine.process(T, runId)
    expect((await t.rows(T, 'staging').find('orders')).rows.map((r) => r.order_no)).toEqual(['N-2'])
    expect((await t.rows(T, 'live').find('orders')).rows.map((r) => r.order_no)).toEqual(['N-1'])

    const name = (await t.applied(T))[0].physical
    await p.root.query(`delete from "${name}"`)
    const replay = await p.engine.replay({ tenantId: T, sourceRunId: live.run.id })
    expect(replay.status).toBe('finished')
    expect((await p.root.query(`select count(*)::int as n from "${name}"`))[0].n).toBe(0)
    await p.close()
  }, 60000)
})
