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
