import { createHash } from 'node:crypto'
import { BadRequestError, ConflictError, stableHash, type ClientTableDef, type ColumnType } from '@ap/core'
import type { ClientTables, Database, DatabaseRoot, TableRow } from '@ap/ports'

/**
 * A workspace's own database tables. A client folder declares them (tables.yaml), this works out the SQL, the owner
 * applies it, and boxes reach the rows only through `rows()`. No SQL ever comes from a box or from generated code:
 * the only names that go into a statement are the ones of an applied declaration, which are checked when it is read.
 *
 * Each workspace gets its own physical table, with the workspace id and row level security. Rows written by a test run
 * (draft and staging) and by live runs are kept apart by the `env` column.
 */

export interface AppliedTable {
  name: string
  /** The client folder that declared it. No other folder of the workspace may declare the same name. */
  folder: string
  /** The name of the table in the database. */
  physical: string
  definition: ClientTableDef
}
export interface TablePlan {
  changes: { table: string; text: string }[]
  /** Exactly what `apply` runs, in order. Empty when something is refused. */
  statements: string[]
  /** Changes that would drop or rewrite data. One of them means nothing is applied. */
  refused: string[]
  /** Names this plan, so `apply` runs only what was looked at. */
  hash: string
}
export interface TableChange {
  table: string
  statements: string[]
  by: string | null
  at: string
}

const SQL_TYPE: Record<ColumnType, string> = { text: 'text', integer: 'bigint', number: 'numeric', boolean: 'boolean', date: 'date', timestamp: 'timestamptz', json: 'jsonb' }
const ENVS = ['live', 'staging'] as const

const q = (name: string) => `"${name.replace(/"/g, '""')}"`
const physicalName = (tenantId: string, table: string) => `ct_${createHash('sha256').update(tenantId).digest('hex').slice(0, 12)}_${table}`
const isRequired = (d: ClientTableDef, column: string) => d.key.includes(column) || d.required.includes(column)

function createStatements(physical: string, d: ClientTableDef): string[] {
  const t = q(physical)
  const lines = [
    `"tenant_id" text not null`,
    `"env" text not null check ("env" in (${ENVS.map((e) => `'${e}'`).join(', ')}))`,
    ...Object.entries(d.columns).map(([c, type]) => `${q(c)} ${SQL_TYPE[type]}${isRequired(d, c) ? ' not null' : ''}`),
    `primary key (${['tenant_id', 'env', ...d.key].map(q).join(', ')})`,
  ]
  const own = `"tenant_id" = current_setting('app.tenant_id', true)`
  return [
    `create table ${t} (\n  ${lines.join(',\n  ')}\n)`,
    `alter table ${t} enable row level security`,
    `create policy tenant_isolation on ${t} using (${own}) with check (${own})`,
    `grant select, insert, update on ${t} to ap_app`,
  ]
}

/** What it takes to get from the applied declaration to the new one without losing or rewriting anything. */
function alterations(physical: string, was: ClientTableDef, now: ClientTableDef) {
  const changes: string[] = []
  const statements: string[] = []
  const refused: string[] = []
  const t = q(physical)
  const at = `table "${now.name}"`
  for (const [c, type] of Object.entries(was.columns)) {
    if (!Object.hasOwn(now.columns, c)) refused.push(`${at}: removing the column "${c}" would delete its data`)
    else if (now.columns[c] !== type) refused.push(`${at}: changing the type of "${c}" from ${type} to ${now.columns[c]} would rewrite its data`)
  }
  if (was.key.join() !== now.key.join()) refused.push(`${at}: the key cannot change (it is ${was.key.join(', ')})`)
  for (const [c, type] of Object.entries(now.columns)) {
    if (!Object.hasOwn(was.columns, c)) {
      if (isRequired(now, c)) refused.push(`${at}: the new column "${c}" cannot be required, the rows already there have no value for it`)
      else {
        changes.push(`add the column "${c}" (${type})`)
        statements.push(`alter table ${t} add column ${q(c)} ${SQL_TYPE[type]}`)
      }
    } else if (!isRequired(was, c) && isRequired(now, c)) refused.push(`${at}: "${c}" cannot become required, a row already there may be empty`)
    else if (isRequired(was, c) && !isRequired(now, c)) {
      changes.push(`let "${c}" be empty`)
      statements.push(`alter table ${t} alter column ${q(c)} drop not null`)
    }
  }
  return { changes, statements, refused }
}

export class ClientTableService {
  constructor(private root: DatabaseRoot) {}

  /** The tables of a workspace as they were last applied. */
  async applied(tenantId: string, db: Database = this.root): Promise<AppliedTable[]> {
    const rows = await db.query('select distinct on (table_name) table_name, folder, physical_name, definition from client_table_changes where tenant_id = $1 order by table_name, id desc', [tenantId])
    return rows.map((r) => ({ name: r.table_name, folder: r.folder, physical: r.physical_name, definition: r.definition }))
  }

  /** Every applied change of the workspace (or of one folder), newest first. */
  async history(tenantId: string, folder?: string): Promise<TableChange[]> {
    const rows = await this.root.forTenant(tenantId).query('select table_name, statements, applied_by, applied_at from client_table_changes where ($1::text is null or folder = $1) order by id desc', [folder ?? null])
    return rows.map((r) => ({ table: r.table_name, statements: r.statements, by: r.applied_by, at: new Date(r.applied_at).toISOString() }))
  }

  async plan(tenantId: string, folder: string, declared: ClientTableDef[], db: Database = this.root): Promise<TablePlan> {
    return this.work(tenantId, folder, declared, await this.applied(tenantId, db))
  }

  private work(tenantId: string, folder: string, declared: ClientTableDef[], applied: AppliedTable[]) {
    const have = new Map(applied.map((t) => [t.name, t]))
    const changes: TablePlan['changes'] = []
    const refused: string[] = []
    const steps: { table: string; physical: string; definition: ClientTableDef; statements: string[] }[] = []
    for (const d of declared) {
      const was = have.get(d.name)
      if (!was) {
        const physical = physicalName(tenantId, d.name)
        changes.push({ table: d.name, text: 'create the table' })
        steps.push({ table: d.name, physical, definition: d, statements: createStatements(physical, d) })
      } else if (was.folder !== folder) {
        refused.push(`table "${d.name}" belongs to ${was.folder} in this workspace; give this one another name`)
      } else {
        const a = alterations(was.physical, was.definition, d)
        refused.push(...a.refused)
        changes.push(...a.changes.map((text) => ({ table: d.name, text })))
        if (a.statements.length) steps.push({ table: d.name, physical: was.physical, definition: d, statements: a.statements })
      }
    }
    for (const t of applied) {
      if (t.folder === folder && !declared.some((d) => d.name === t.name)) refused.push(`removing the table "${t.name}" from the file would delete its data; put it back`)
    }
    const statements = refused.length ? [] : steps.flatMap((s) => s.statements)
    return { changes, statements, refused, hash: stableHash({ tenantId, folder, statements, refused }), steps }
  }

  /** Runs exactly the statements of the plan named by `hash`, all or none, and records them. */
  async apply(tenantId: string, folder: string, declared: ClientTableDef[], o: { hash: string; by?: string }): Promise<TablePlan> {
    return this.root.transaction(async (tx) => {
      // two clicks or two consoles at once: the second one waits, then sees what the first one did
      await tx.query('select pg_advisory_xact_lock(hashtext($1))', [`client-tables:${tenantId}`])
      const { steps, ...plan } = this.work(tenantId, folder, declared, await this.applied(tenantId, tx))
      if (plan.refused.length) throw new ConflictError(`Nothing was changed. ${plan.refused.join('. ')}`)
      if (plan.hash !== o.hash) throw new ConflictError('The tables changed since this SQL was shown. Look at it again, then apply.')
      for (const s of steps) {
        for (const statement of s.statements) await tx.exec(statement)
        await tx.query('insert into client_table_changes (tenant_id, folder, table_name, physical_name, definition, statements, applied_by) values ($1,$2,$3,$4,$5::json,$6::jsonb,$7)', [
          tenantId, folder, s.table, s.physical, JSON.stringify(s.definition), JSON.stringify(s.statements), o.by ?? null,
        ])
      }
      return plan
    })
  }

  /** The port boxes get (through tools). Every call runs as the workspace, so row level security applies on top. */
  rows(tenantId: string, env: (typeof ENVS)[number]): ClientTables {
    const db = this.root.forTenant(tenantId)
    const table = async (name: string) => {
      const rows = await db.query('select physical_name, definition from client_table_changes where table_name = $1 order by id desc limit 1', [name])
      if (!rows.length) throw new BadRequestError(`There is no data table "${name}" in this workspace. Declare it in tables.yaml and apply it on the client folder screen.`)
      const def = rows[0].definition as ClientTableDef
      return { def, sql: q(rows[0].physical_name) }
    }
    return {
      insert: async (name, row) => {
        const { def, sql } = await table(name)
        const given = values(def, row, 'row')
        for (const c of [...def.key, ...def.required]) if (!given.some((g) => g.column === c && g.value !== null)) throw new BadRequestError(`table "${def.name}": "${c}" is required`)
        const params: unknown[] = [tenantId, env, ...given.map((g) => g.value)]
        const cols = ['tenant_id', 'env', ...given.map((g) => g.column)].map(q)
        const marks = ['$1', '$2', ...given.map((g, i) => `$${i + 3}::${g.type}`)]
        const out = await db.query(`insert into ${sql} (${cols.join(', ')}) values (${marks.join(', ')}) on conflict (${['tenant_id', 'env', ...def.key].map(q).join(', ')}) do nothing returning 1 as ok`, params)
        return { inserted: out.length > 0 }
      },
      find: async (name, o = {}) => {
        const { def, sql } = await table(name)
        const params: unknown[] = [tenantId, env]
        const where = ['"tenant_id" = $1', '"env" = $2']
        for (const g of values(def, o.where ?? {}, 'where')) {
          if (g.value === null) where.push(`${q(g.column)} is null`)
          else where.push(`${q(g.column)} = $${params.push(g.value)}::${g.type}`)
        }
        const limit = o.limit ?? 100
        if (!Number.isInteger(limit) || limit < 1 || limit > 1000) throw new BadRequestError('limit is a whole number from 1 to 1000')
        // As JSON, so dates and numbers look the same from every database and in a replay. A column may be called `t`
        // or `row`: `t.*` is always the whole row, and `t.` in the order keeps a key from meaning the answer.
        const order = def.key.map((c) => `t.${q(c)}`).join(', ')
        const out = await db.query(`select to_jsonb(t.*) - 'tenant_id' - 'env' as "row" from ${sql} t where ${where.join(' and ')} order by ${order} limit ${limit}`, params)
        return { rows: out.map((r) => r.row as TableRow) }
      },
      update: async (name, key, set) => {
        const { def, sql } = await table(name)
        const by = values(def, key, 'key')
        if (by.length !== def.key.length || by.some((g) => !def.key.includes(g.column) || g.value === null)) throw new BadRequestError(`table "${def.name}": the key to update is exactly ${def.key.join(', ')}`)
        const changes = values(def, set, 'set')
        if (!changes.length) throw new BadRequestError(`table "${def.name}": there is nothing to change`)
        for (const g of changes) {
          if (def.key.includes(g.column)) throw new BadRequestError(`table "${def.name}": "${g.column}" is part of the key, which does not change`)
          if (g.value === null && def.required.includes(g.column)) throw new BadRequestError(`table "${def.name}": "${g.column}" is required`)
        }
        const params: unknown[] = [tenantId, env]
        const assign = changes.map((g) => `${q(g.column)} = $${params.push(g.value)}::${g.type}`)
        const where = ['"tenant_id" = $1', '"env" = $2', ...by.map((g) => `${q(g.column)} = $${params.push(g.value)}::${g.type}`)]
        const out = await db.query(`update ${sql} set ${assign.join(', ')} where ${where.join(' and ')} returning 1 as ok`, params)
        return { updated: out.length > 0 }
      },
    }
  }
}

const KIND: Record<ColumnType, [string, (v: unknown) => boolean]> = {
  text: ['text', (v) => typeof v === 'string'],
  integer: ['a whole number', (v) => Number.isSafeInteger(v)],
  number: ['a number', (v) => Number.isFinite(v)],
  boolean: ['true or false', (v) => typeof v === 'boolean'],
  date: ['a date such as 2026-01-31', (v) => typeof v === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(v) && realDay(v)],
  timestamp: ['a date and time with its zone, such as 2026-01-31T09:30:00Z', (v) => typeof v === 'string' && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:\d{2})$/.test(v) && realDay(v.slice(0, 10)) && !Number.isNaN(Date.parse(v))],
  json: ['any JSON value', () => true],
}
/** 2026-02-30 is shaped like a date and is not one. */
const realDay = (d: string) => {
  const t = new Date(`${d}T00:00:00Z`)
  return !Number.isNaN(t.getTime()) && t.toISOString().slice(0, 10) === d
}

/** Checks an object of column values from a box against the declaration. */
function values(def: ClientTableDef, given: unknown, what: string) {
  if (!given || typeof given !== 'object' || Array.isArray(given)) throw new BadRequestError(`table "${def.name}": ${what} is an object of column names and values`)
  return Object.entries(given as TableRow)
    .filter(([, v]) => v !== undefined)
    .map(([column, v]) => {
      if (!Object.hasOwn(def.columns, column)) throw new BadRequestError(`table "${def.name}" has no column "${column}"`)
      const type = def.columns[column]
      const [wanted, ok] = KIND[type]
      if (v !== null && !ok(v)) throw new BadRequestError(`table "${def.name}": "${column}" must be ${wanted}`)
      return { column, type: SQL_TYPE[type], value: v === null || type !== 'json' ? v : JSON.stringify(v) }
    })
}
