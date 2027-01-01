import type { ServiceMigration } from '../assistants/migrations.ts'

/** Keys that let another product call the routes under /v1/x. Ids 325 and 326 are kept for this list. */
export const KEY_MIGRATIONS: ServiceMigration[] = []
