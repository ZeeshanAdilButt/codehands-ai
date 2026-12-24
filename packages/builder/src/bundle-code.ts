import { existsSync, readFileSync, readdirSync, realpathSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { TABLES_FILE, type BundleCode, type ComponentDef, type WorkflowIR } from '@ap/core'
import { componentIn } from './client.ts'
import { HOST_NAME, compileComponent } from './component-loader.ts'

/**
 * Collects the custom code a workflow needs from the client folders of its workspace: each box's component and the local
 * files it imports. The workflow's own folder comes first, then the others of the workspace, as in WorkspaceComponents.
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
  const tables = `${o.client}/${TABLES_FILE}`
  if (existsSync(join(root, tables))) files[tables] = readFileSync(join(root, tables), 'utf8')
  if (!Object.keys(components).length) return files[tables] === undefined ? undefined : { version: 1, components, files }
  const esbuild = await import('esbuild')
  const built = await esbuild.build({
    entryPoints: Object.values(components).map((f) => resolve(root, f)),
    outdir: join(root, '.pack'), // nothing is written; esbuild wants a name when there are several entry points
    bundle: true, write: false, metafile: true, format: 'esm', platform: 'node', logLevel: 'silent', absWorkingDir: root, tsconfigRaw: '{}',
    plugins: [{ name: 'host-modules', setup: (b) => void b.onResolve({ filter: HOST_NAME }, (a) => ({ path: a.path, external: true })) }],
  })
  for (const f of Object.keys(built.metafile.inputs).sort()) {
    if (f.startsWith('..') || resolve(root, f) === f) throw new Error(`A component imports ${f}, which is outside the workspace's client folders, so it cannot be deployed.`)
    files[f] = readFileSync(join(root, f), 'utf8')
  }
  return { version: 1, components, files }
}

/** Compiles and loads the components a deployment carries, from memory. `scope` keeps two owners of equal code from sharing one module. */
export async function loadCode(code: BundleCode, o: { cacheDir: string; scope: string }): Promise<ComponentDef[]> {
  const out: ComponentDef[] = []
  for (const [use, file] of Object.entries(code.components)) {
    try {
      out.push(componentIn(await compileComponent(file, { cacheDir: o.cacheDir, scope: o.scope, files: code.files }), use))
    } catch (e) {
      throw new Error(`${use}: ${(e as Error).message}`)
    }
  }
  return out
}
