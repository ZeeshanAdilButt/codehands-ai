import { z } from 'zod'
import { isTablesFile, type BundleCode } from './bundle-code.ts'
import { BadRequestError } from './errors.ts'
import { stableHash } from './ids.ts'
import { parseWorkflow, type WorkflowIR } from './ir.ts'

export const PACKAGE_FORMAT = 'jiffy-workflow'
/**
 * Raise it when an older import could not read a new package correctly. 2 adds `runWith`: an older import would leave it out
 * and the workflow would give practice answers, so a package that has one says 2 and any other still says 1.
 */
export const PACKAGE_VERSION = 2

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
  /** The model that answers for steps that name only a stand-in, when the deployment has one. */
  runWith?: string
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

const inPackage = z.object({
  workflow: z.string(),
  ir: z.unknown(),
  nodeConfig: z.record(z.string(), z.record(z.string(), z.unknown())),
  prompts: z.record(z.string().min(1), z.string()),
  runWith: z.string().min(1).optional(),
  code: z.object({ version: z.literal(1), components: z.record(z.string(), z.string()), files: z.record(z.string(), z.string()) }).nullable(),
  needs: z.object({ connections: z.array(z.string()), models: z.array(z.string()), tables: z.array(z.string()) }),
})

/** A path a deployment may hold: under a client folder, plain parts only, and a kind of file that components import. */
function safePath(path: string): boolean {
  const parts = path.split('/')
  // no backslash, drive, wildcard or control character, and no part such as "..", ".env" or "name."
  return parts.length > 1 && parts.every((x) => /^[^\\/:*?"<>|\u0000-\u001f]+$/.test(x) && !/^\.|[. ]$/.test(x)) && (/\.(tsx?|jsx?|json)$/.test(path) || isTablesFile(path))
}

/** Reads a package file and refuses one that is damaged, too new or not shaped as an export writes it. Runs nothing in it. */
export function parseWorkflowPackage(text: string): WorkflowPackage {
  const bad = (why: string) => new BadRequestError(`This package cannot be imported: ${why}`)
  let raw: any
  try {
    raw = JSON.parse(text)
  } catch {
    throw bad('the file is damaged or is not a workflow package.')
  }
  if (raw?.format !== PACKAGE_FORMAT) throw bad('it is not a workflow package.')
  if (raw.formatVersion !== 1 && raw.formatVersion !== PACKAGE_VERSION) throw bad(`its format version is ${String(raw.formatVersion).slice(0, 20)}, and this installation reads up to version ${PACKAGE_VERSION}. Use the same version of the platform on both sides.`)
  if (typeof raw.hash !== 'string' || packageHash(raw) !== raw.hash) throw bad('its content does not match its hash, so it is damaged or was changed. Export it again.')
  const r = inPackage.safeParse(raw)
  if (!r.success) throw bad(r.error.issues.slice(0, 5).map((i) => `${i.path.join('.') || 'the file'}: ${i.message}`).join('; '))
  const { code, ...rest } = r.data
  const ir = parseWorkflow(rest.ir)
  if (ir.workflow !== rest.workflow) throw bad(`it is named "${rest.workflow}", but the workflow inside is "${ir.workflow}".`)
  for (const id of Object.keys(rest.nodeConfig)) if (!Object.hasOwn(ir.nodes, id)) throw bad(`it has settings for the box "${id}", which the workflow does not have.`)
  if (code) {
    for (const f of Object.keys(code.files)) if (!safePath(f)) throw bad(`the file path ${JSON.stringify(f)} is not allowed.`)
    for (const [use, f] of Object.entries(code.components)) {
      if (!Object.hasOwn(code.files, f) || !f.endsWith(`/components/${use}/component.ts`)) throw bad(`the code of ${use} is not where it should be.`)
    }
  }
  return { format: PACKAGE_FORMAT, formatVersion: raw.formatVersion, ...rest, ir, code, hash: raw.hash }
}
