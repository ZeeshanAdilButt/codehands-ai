/** The shape of a migration outside the core list (the same as `ExtraMigration` of the connectors package). */
export interface ServiceMigration {
  id: number
  name: string
  /** Tables that get row level security for `tenant_id`. */
  tables: string[]
  sql: string
}

/** Assistants, conversations and their turns. Ids 320 to 323 are kept for this list. */
export const ASSISTANT_MIGRATIONS: ServiceMigration[] = []
