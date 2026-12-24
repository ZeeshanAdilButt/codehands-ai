import type { BundleCode } from './bundle-code.ts'
import { stableHash } from './ids.ts'
import type { WorkflowIR } from './ir.ts'

export const PACKAGE_FORMAT = 'jiffy-workflow'
/** Raise it when an older import could not read a new package correctly. */
export const PACKAGE_VERSION = 1

/** One deployment as a file, to move it to another installation. Holds no secrets, run data or documents. */
export interface WorkflowPackage {
  format: typeof PACKAGE_FORMAT
  formatVersion: number
  workflow: string
  ir: WorkflowIR
  /** Box settings tuned after the workflow was written. */
  nodeConfig: Record<string, Record<string, unknown>>
  /** Prompt key -> its text. Version ids are left out: they differ between databases. */
  prompts: Record<string, string>
  /** Custom components, the files they import, and tables.yaml. */
  code: BundleCode | null
  /** What the other installation must have, by name only. */
  needs: { connections: string[]; models: string[]; tables: string[] }
  /** Finds damage. It does not prove who made the package. */
  hash: string
}

/** The hash of everything in the package but the hash itself. */
export function packageHash(pkg: Omit<WorkflowPackage, 'hash'>): string {
  const { hash: _, ...rest } = pkg as WorkflowPackage
  return stableHash(JSON.parse(JSON.stringify(rest)))
}
