import { parse as parseYaml } from 'yaml'
import { z } from 'zod'

/**
 * The declaration of a client's own database tables: `clients/<workspace>/<client>/tables.yaml`, one file a person reviews.
 *
 *     tables:
 *       orders:
 *         columns:
 *           order_no: text
 *           total: number
 *         key: [order_no]
 *         required: [total]   # key columns are always required
 */
export const TABLES_FILE = 'tables.yaml'

export const COLUMN_TYPES = ['text', 'integer', 'number', 'boolean', 'date', 'timestamp', 'json'] as const
export type ColumnType = (typeof COLUMN_TYPES)[number]

export interface ClientTableDef {
  name: string
  columns: Record<string, ColumnType>
  /** The columns that tell rows apart. */
  key: string[]
  /** Columns outside the key that may not be empty. */
  required: string[]
}

/** Lower case letters, digits and underscores: safe to quote into SQL, and short enough for a prefix in front. */
const NAME = /^[a-z][a-z0-9_]{0,39}$/
/** Columns the platform adds, and names Postgres keeps for itself. */
const RESERVED = new Set(['tenant_id', 'env', 'ctid', 'xmin', 'xmax', 'cmin', 'cmax', 'tableoid'])

const Table = z.strictObject({
  columns: z.record(z.string(), z.enum(COLUMN_TYPES)),
  key: z.array(z.string()).min(1),
  required: z.array(z.string()).default([]),
})
const File = z.strictObject({ tables: z.record(z.string(), Table).default({}) })

/** Reads the text of a tables.yaml. Throws with every problem in one message. */
export function parseClientTables(text: string): ClientTableDef[] {
  const parsed = File.safeParse(parseYaml(text) ?? {})
  if (!parsed.success) throw new Error(parsed.error.issues.map((i) => `${i.path.join('.') || 'the file'}: ${i.message}`).join('; '))
  const problems: string[] = []
  const badName = (what: string, n: string) => problems.push(`${what} "${n}": use lower case letters, digits and _, starting with a letter, at most 40 characters`)
  const out = Object.entries(parsed.data.tables).map(([name, t]): ClientTableDef => {
    if (!NAME.test(name)) badName('table', name)
    for (const c of Object.keys(t.columns)) {
      if (!NAME.test(c)) badName(`column of ${name}`, c)
      if (RESERVED.has(c)) problems.push(`table ${name}: the column name "${c}" is used by the platform, pick another`)
    }
    for (const [list, names] of [['key', t.key], ['required', t.required]] as const) {
      for (const c of names) if (!Object.hasOwn(t.columns, c)) problems.push(`table ${name}: ${list} names "${c}", which is not one of its columns`)
      if (new Set(names).size !== names.length) problems.push(`table ${name}: ${list} names a column twice`)
    }
    for (const c of t.key) if (Object.hasOwn(t.columns, c) && t.columns[c] === 'json') problems.push(`table ${name}: a json column ("${c}") cannot be part of the key`)
    // a key column is required anyway, so naming it again changes nothing
    return { name, columns: t.columns, key: t.key, required: t.required.filter((c) => !t.key.includes(c)) }
  })
  if (problems.length) throw new Error(problems.join('; '))
  return out
}
