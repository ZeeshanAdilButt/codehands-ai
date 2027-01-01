import { allMigrations } from '@ap/adapters'
import { CONNECTOR_MIGRATIONS } from '@ap/connectors'
import { DOCUMENT_MIGRATIONS } from '@ap/documents'
import { QUALITY_MIGRATIONS } from '@ap/quality'
import { ASSISTANT_MIGRATIONS, KEY_MIGRATIONS } from '@ap/services'
import type { Database } from '@ap/ports'
import { APP_VERSION } from './version.ts'

/** How the database compares with the migrations this version knows. */
export interface SchemaState {
  /** `schema_migrations`: how many are recorded, and which this version needs that are not. */
  applied: number
  missing: number[]
  missingQuality: number[]
  /** Recorded ids this version does not know: a newer version made them. Both tables. */
  unknown: { id: number; name: string }[]
  /** Those of them named `breaking: ...`, which this version cannot live with. */
  breaking: number[]
}

export class NewerDatabaseError extends Error {
  constructor(migration: number) {
    super(`This database was upgraded by a newer Code Hands AI (migration ${migration}). Version ${APP_VERSION} cannot use it. Install the newer version, or restore the backup taken before the upgrade.`)
  }
}

/** A table that does not exist yet holds nothing; any other failure is thrown. */
async function recorded(db: Database, table: 'schema_migrations' | 'quality_migrations') {
  try {
    return await db.query<{ id: number; name: string }>(`select id, name from ${table} order by id`)
  } catch (e) {
    if ((e as { code?: string }).code === '42P01') return []
    throw e
  }
}

/** Every migration of this version, by the table it is recorded in. */
export const knownMigrations = () => ({
  core: [...allMigrations(), ...CONNECTOR_MIGRATIONS, ...DOCUMENT_MIGRATIONS, ...ASSISTANT_MIGRATIONS, ...KEY_MIGRATIONS].map((m) => ({ id: m.id, name: m.name })),
  quality: QUALITY_MIGRATIONS.map((m) => ({ id: m.id, name: m.name })),
})

export async function schemaState(db: Database): Promise<SchemaState> {
  // by the set of ids, never the highest one: the lists have their own ranges with gaps
  const compare = (rows: { id: number; name: string }[], known: { id: number }[]) => {
    const have = new Set(rows.map((r) => r.id))
    const want = new Set(known.map((m) => m.id))
    return { missing: [...want].filter((id) => !have.has(id)), unknown: rows.filter((r) => !want.has(r.id)) }
  }
  const rows = await recorded(db, 'schema_migrations')
  const core = compare(rows, knownMigrations().core)
  const quality = compare(await recorded(db, 'quality_migrations'), knownMigrations().quality)
  const unknown = [...core.unknown, ...quality.unknown]
  return {
    applied: rows.length, missing: core.missing, missingQuality: quality.missing, unknown,
    breaking: unknown.filter((r) => r.name.startsWith('breaking:')).map((r) => r.id),
  }
}

/** For a command that reads or writes workflows but does not migrate: the tables must be the ones this version knows. */
export async function requireSchema(db: Database): Promise<void> {
  const s = await schemaState(db)
  if (s.breaking.length) throw new NewerDatabaseError(s.breaking[0]!)
  if (s.missing.length || s.missingQuality.length) throw new Error('The database is missing migrations. Run: pnpm ops migrate')
}
