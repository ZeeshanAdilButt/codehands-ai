import { existsSync, readFileSync, readdirSync, realpathSync, statSync } from 'node:fs'
import { isAbsolute, join, relative, resolve, sep } from 'node:path'
import { TABLES_FILE, type BundleCode, type ComponentDef, type WorkflowIR } from '@ap/core'
import { componentIn } from './client.ts'
import { buildHere, importBuilt } from './component-loader.ts'

/** What the server gives a box: the platform and zod, its parts (`zod/v4`) too. Nothing of these is stored. */
const PLATFORM = /^(zod(\/.+)?|@ap\/(core|components|ports))$/

/** The most a deployment may carry. An import takes files up to 20 MB, and JSON text is longer than the code in it. */
const MAX_CODE_BYTES = 10 * 1024 * 1024

/**
 * Collects the custom code a workflow needs from the client folders of its workspace: each box's component and the local
 * files it imports. The workflow's own folder comes first, then the others of the workspace, as in ComponentRegistry.scoped.
 * The folder's tables.yaml goes along as text, so an export knows which tables the deployment was written for.
 * Undefined when every box is a library component and there is no tables.yaml.
 */
export async function packCode(o: { workspaceDir: string; client: string; ir: Pick<WorkflowIR, 'nodes'> }): Promise<BundleCode | undefined> {
  if (!existsSync(o.workspaceDir)) return undefined
  const root = realpathSync(o.workspaceDir)
  const others = readdirSync(root, { withFileTypes: true }).filter((d) => d.isDirectory() && d.name !== o.client).map((d) => d.name).reverse()
  const components: Record<string, string> = {}
  for (const use of new Set(Object.values(o.ir.nodes).map((n) => n.use))) {
    const from = [o.client, ...others].map((c) => `${c}/components/${use}/component.ts`).find((f) => existsSync(join(root, f)))
    if (from) components[use] = from
  }
  const files: Record<string, string> = {}
  let bytes = 0
  /** Reads one file of the workspace, where it really is: a link to a file elsewhere is not followed. */
  const take = (path: string, what: string) => {
    const at = isAbsolute(path) ? path : join(root, path)
    const inside = relative(root, realpathSync(at))
    // on another drive Windows has no relative path, and gives the whole one
    if (inside === '..' || inside.startsWith('..' + sep) || isAbsolute(inside)) throw new Error(`${what} ${path}, which is outside the workspace's client folders, so it cannot be deployed.`)
    bytes += statSync(at).size
    if (bytes > MAX_CODE_BYTES) throw new Error(`The custom code and the files it imports are larger than ${MAX_CODE_BYTES / 1024 / 1024} MB together, so they cannot be deployed. Keep data in a data table or a document.`)
    files[path] = readFileSync(at, 'utf8')
  }
  const tables = `${o.client}/${TABLES_FILE}`
  if (existsSync(join(root, tables))) take(tables, 'The declaration of data tables is')
  if (!Object.keys(components).length) return files[tables] === undefined ? undefined : { version: 1, components, files }
  const esbuild = await import('esbuild')
  const built = await esbuild.build({
    entryPoints: Object.values(components).map((f) => resolve(root, f)),
    outdir: join(root, '.pack'), // nothing is written; esbuild wants a name when there are several entry points
    bundle: true, write: false, metafile: true, format: 'esm', platform: 'node', logLevel: 'silent', absWorkingDir: root, tsconfigRaw: '{}',
    plugins: [{ name: 'host-modules', setup: (b) => void b.onResolve({ filter: PLATFORM }, (a) => ({ path: a.path, external: true })) }],
  })
  for (const f of Object.keys(built.metafile.inputs).sort()) take(f, 'A component imports')
  return { version: 1, components, files }
}

/** Turns the code a deployment carries into boxes: `isolatedCode`, or `codeHere` where isolation was turned off. */
export interface CodeLoader {
  /** `owner` is the workspace: two of them never share a module. */
  load(code: BundleCode, owner: string): Promise<ComponentDef[]>
  /** Whether every box can be put together from the code alone. Runs nothing of it. */
  check(code: BundleCode): Promise<void>
}

/** Does `make` for every box of the code, and names the box in an error. */
export async function eachBox<T>(code: BundleCode, make: (file: string, use: string) => Promise<T>): Promise<T[]> {
  const out: T[] = []
  for (const [use, file] of Object.entries(code.components)) {
    try {
      out.push(await make(file, use))
    } catch (e) {
      // the same error with the box in front: what kind it is decides whether a run is tried again
      if (e instanceof Error) e.message = `${use}: ${e.message}`
      throw e
    }
  }
  return out
}

/** Loads the code into this process. Only for a console started with AP_BOX_ISOLATION=off. */
export const codeHere = (o: { cacheDir: string }): CodeLoader => ({
  load: (code, owner) => eachBox(code, async (file, use) => componentIn(await importBuilt(`${owner}|${file}`, await buildHere(file, code.files), o.cacheDir), use)),
  check: async (code) => void (await eachBox(code, (file) => buildHere(file, code.files))),
})
