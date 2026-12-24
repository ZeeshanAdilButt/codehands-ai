import type { Database, DatabaseRoot } from '@ap/ports'

export interface LogicalDump {
  format: 'jiffy-logical-v1'
  createdAt: string
  migrations: number[]
  tables: Record<string, Record<string, unknown>[]>
}

/** Rows that only mean something while a person is signed in or a flow is half done. They are not worth carrying to another machine. */
// mail_outbox holds invitation and reset links that still work: a new one is made where it is needed
const SKIP = new Set(['schema_migrations', 'quality_migrations', 'sessions', 'sign_in_challenges', 'oauth_states', 'mail_outbox', 'heartbeats', 'operator_alerts'])

const q = (name: string) => `"${name.replace(/"/g, '""')}"`

/** Tables in an order that satisfies foreign keys: a table comes after every table it points at. */
async function tableOrder(root: Database): Promise<string[]> {
  const tables = (await root.query(`select table_name from information_schema.tables where table_schema = 'public' and table_type = 'BASE TABLE'`)).map((r) => r.table_name as string).filter((t) => !SKIP.has(t))
  const fks = await root.query(
    `select c.conrelid::regclass::text as child, c.confrelid::regclass::text as parent from pg_constraint c
     where c.contype = 'f' and c.connamespace = 'public'::regnamespace`,
  )
  const deps = new Map<string, Set<string>>(tables.map((t) => [t, new Set()]))
  for (const f of fks) if (deps.has(f.child) && deps.has(f.parent) && f.child !== f.parent) deps.get(f.child)!.add(f.parent)
  const out: string[] = []
  const left = new Set(tables)
  while (left.size) {
    const ready = [...left].filter((t) => [...deps.get(t)!].every((d) => !left.has(d))).sort()
    if (!ready.length) throw new Error('circular foreign keys between tables: ' + [...left].join(', '))
    for (const t of ready) {
      out.push(t)
      left.delete(t)
    }
  }
  return out
}

/**
 * Reads every table into one JSON document. Meant for small installations, for moving between machines and for
 * testing a restore without Postgres tools. The file holds password hashes and every client's data: keep it private.
 * Big or production databases should use `pg_dump` (see deploy/backup.sh).
 */
export async function dumpLogical(root: DatabaseRoot): Promise<LogicalDump> {
  const tables: LogicalDump['tables'] = {}
  // `t.*`, not `t`: a table with a column called t would otherwise be dumped as that column alone
  for (const t of await tableOrder(root)) tables[t] = (await root.query(`select coalesce(jsonb_agg(to_jsonb(t.*)), '[]'::jsonb) as rows from ${q(t)} t`))[0].rows
  const migrations = (await root.query<{ id: number }>('select id from schema_migrations order by id')).map((r) => r.id)
  return { format: 'jiffy-logical-v1', createdAt: new Date().toISOString(), migrations, tables }
}

/** Loads a dump into a database that has been migrated and is empty. Refuses otherwise, so it can never mix two installations. */
export async function restoreLogical(root: DatabaseRoot, dump: LogicalDump): Promise<{ tables: number; rows: number }> {
  if (dump.format !== 'jiffy-logical-v1') throw new Error('this is not a Code Hands AI logical backup')
  const have = new Set((await root.query<{ id: number }>('select id from schema_migrations')).map((r) => r.id))
  const missing = dump.migrations.filter((id) => !have.has(id))
  if (missing.length) throw new Error(`the target database lacks migrations ${missing.join(', ')}; run the migrate command first`)
  for (const t of await tableOrder(root)) {
    if (Number((await root.query(`select count(*)::int as n from ${q(t)}`))[0].n) > 0) throw new Error(`table ${t} is not empty; restore only into a fresh database`)
  }
  let rows = 0
  let order: string[] = []
  await root.transaction(async (tx) => {
    // the client data tables are not made by a migration: make them again from the SQL that was applied, then fill them
    const changes = (dump.tables.client_table_changes ?? []) as { id: number; statements: string[] }[]
    for (const change of [...changes].sort((a, b) => a.id - b.id)) for (const statement of change.statements) await tx.exec(statement)
    order = await tableOrder(tx)
    for (const t of order) {
      const data = dump.tables[t] ?? []
      if (!data.length) continue
      // only the columns the file has are named, so a column added since the backup was made gets its default
      const inFile = new Set(data.flatMap((row) => Object.keys(row)))
      const columns = (await tx.query(`select column_name from information_schema.columns where table_schema = 'public' and table_name = $1 order by ordinal_position`, [t]))
        .map((c) => c.column_name as string)
        .filter((c) => inFile.has(c))
        .map(q)
        .join(', ')
      await tx.query(`insert into ${q(t)} (${columns}) select ${columns} from jsonb_populate_recordset(null::${q(t)}, $1::jsonb)`, [JSON.stringify(data)])
      rows += data.length
    }
    // serial columns must continue after the highest restored id
    const serials = await tx.query(
      `select table_name, column_name from information_schema.columns where table_schema = 'public' and column_default like 'nextval(%'`,
    )
    for (const s of serials) {
      if (SKIP.has(s.table_name)) continue
      await tx.query(`select setval(pg_get_serial_sequence($1, $2), greatest((select coalesce(max(${q(s.column_name)}), 0) from ${q(s.table_name)}), 1))`, [q(s.table_name), s.column_name])
    }
  })
  return { tables: order.length, rows }
}
