import { parseClientTables, TABLES_FILE, type ClientTableDef } from './client-tables.ts'
import { stableHash } from './ids.ts'

/**
 * The custom code a deployment carries: the sources of its own components, every local file they import, and the folder's tables.yaml. A worker
 * runs a deployment from this alone, so the folder it was built in can change, move or be missing.
 */
export interface BundleCode {
  version: 1
  /** Component name (`folder/name`) -> its file in `files`. */
  components: Record<string, string>
  /** Path under the workspace's folder, with forward slashes -> the text of the file. */
  files: Record<string, string>
}

/** Stays the same through the database, which does not keep the order of keys. */
export const bundleCodeHash = (code: BundleCode): string => stableHash(code)

/** `<client>/tables.yaml`, where a deployment keeps the declaration of its data tables. */
export const isTablesFile = (path: string) => path.split('/').length === 2 && path.endsWith(`/${TABLES_FILE}`)

/** The data tables a deployment was made with, or undefined when it holds no tables.yaml. */
export function bundleTables(code: BundleCode | null | undefined): ClientTableDef[] | undefined {
  const file = Object.entries(code?.files ?? {}).find(([f]) => isTablesFile(f))
  return file && parseClientTables(file[1])
}
