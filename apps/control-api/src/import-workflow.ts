import { BadRequestError, bundleTables, isLocalModel, NotFoundError, type WorkflowPackage } from '@ap/core'
import type { Database, DatabaseRoot } from '@ap/ports'
import { analyzeWorkflow, validateTuning } from '@ap/runtime'
import { AdminService, DeploymentService, PromptService, type BundleValidator } from '@ap/services'
import type { Platform } from './platform.ts'

export interface ImportResult {
  workflow: string
  /** The new draft. Not set in a dry run. */
  deployment?: string
  prompts: { added: string[]; reused: string[] }
  /** What the workspace still lacks, one sentence each. */
  missing: string[]
}

/** Undoes a dry run after all of it has really been tried. */
class Undo extends Error {}

/** Lets services that ask for a whole database work inside one open transaction of a workspace. */
const within = (tx: Database): DatabaseRoot => ({ ...tx, forTenant: () => tx, close: async () => {} })

async function whatIsMissing(p: Platform, tenant: string, pkg: WorkflowPackage): Promise<string[]> {
  const s = p.services
  const out: string[] = []
  const connections = await s.connections.list(tenant)
  for (const name of pkg.needs.connections) {
    // a draft runs on the staging one, a live run on the live one
    const lacks = ['staging', 'live'].filter((env) => !connections.some((c) => c.name === name && c.env === env))
    if (lacks.length) out.push(`connection "${name}" (${lacks.join(' and ')})`)
    for (const c of connections) if (c.name === name && c.secretRef && !c.secretSet) out.push(`the secret of connection "${name}" (${c.env})`)
  }
  const models = await s.admin.models(tenant)
  for (const name of pkg.needs.models) {
    if (isLocalModel(name)) {
      if (!p.runsLocal(name)) out.push('a model for the steps that ran with Claude Code or Codex on the computer this was made on: choose a model with an API key there, deploy and export again')
      continue
    }
    const m = models.find((x) => x.name === name)
    if (!m) out.push(`model "${name}"`)
    else if (!m.enabled) out.push(`model "${name}" is turned off`)
  }
  const applied = new Map((await s.clientTables.applied(tenant)).map((t) => [t.name, t.definition]))
  for (const t of bundleTables(pkg.code) ?? []) {
    const have = applied.get(t.name)
    if (!have) out.push(`data table "${t.name}"`)
    else {
      const wrong = Object.entries(t.columns).filter(([c, type]) => have.columns[c] !== type).map(([c, type]) => `${c} (${type})`)
      if (wrong.length) out.push(`columns of data table "${t.name}": ${wrong.join(', ')}`)
      if (have.key.join() !== t.key.join()) out.push(`data table "${t.name}" has the key ${have.key.join(', ')}, the workflow expects ${t.key.join(', ')}`)
    }
  }
  return out
}

/**
 * Saves a package (from `parseWorkflowPackage`) as a new draft: all of it or nothing. Never touches a live label, and
 * never applies a data table. Nothing of its code runs here: it is only put together, to see that it needs nothing the
 * package does not bring. Its boxes are first read, each in a process of its own, when the draft is run or looked at.
 */
export async function importWorkflow(p: Platform, pkg: WorkflowPackage, o: { tenant: string; by?: string; dryRun?: boolean }): Promise<ImportResult> {
  const { tenant, by = 'cli' } = o
  const tenants = (await p.services.admin.tenants()).map((t) => t.id as string)
  if (!tenants.includes(tenant)) throw new NotFoundError(`There is no workspace "${tenant}". Workspaces: ${tenants.join(', ') || 'none'}.`)
  const absent = [...new Set(Object.values(pkg.ir.nodes).map((n) => n.use))].filter((u) => !p.registry.has(u) && !pkg.code?.components[u])
  if (absent.length) throw new BadRequestError(`This installation does not have the boxes ${absent.join(', ')}, and the package does not bring them. Use the same version of the platform on both sides.`)

  if (pkg.code) {
    await p.checkCode(pkg.code).catch((e: Error) => { throw new BadRequestError(`The custom code of this package cannot be used. ${e.message}`) })
  }
  // the custom boxes stay unread, so only the platform's own are checked against the workflow; staging and live check all
  const checkOwn: BundleValidator = (b) => {
    const errors = [...validateTuning(b.ir, p.registry, b.tuning.nodeConfig), ...analyzeWorkflow(b.ir, p.registry).errors]
    if (errors.length) throw new BadRequestError(`This workflow does not compile: ${errors.join('; ')}`, errors)
  }

  const result: ImportResult = { workflow: pkg.workflow, prompts: { added: [], reused: [] }, missing: await whatIsMissing(p, tenant, pkg) }
  try {
    await p.root.forTenant(tenant).transaction(async (tx) => {
      const root = within(tx)
      const prompts = new PromptService(root)
      const deployments = new DeploymentService(root, prompts, checkOwn, p.services.deployments.runWith)
      const pinned: Record<string, string> = {}
      for (const [key, text] of Object.entries(pkg.prompts)) {
        const [same] = await tx.query('select id from prompt_versions where key = $1 and text = $2 order by version desc limit 1', [key, text])
        // a new text is a draft, also when it is the first of its key: nothing goes live by importing
        pinned[key] = same?.id ?? (await prompts.addVersion(tenant, key, text, { by, note: `imported with ${pkg.workflow}`, label: 'draft' })).id
        result.prompts[same ? 'reused' : 'added'].push(key)
      }
      const bundle = await deployments.createBundle(tenant, {
        workflow: pkg.workflow, ir: pkg.ir, code: pkg.code, codeRef: `package:${pkg.hash}`, by, tuning: { prompts: pinned, nodeConfig: pkg.nodeConfig, runWith: pkg.runWith },
      })
      await deployments.setLabel(tenant, pkg.workflow, 'draft', bundle.id, { by })
      await new AdminService(root).writeAudit(tenant, by, 'workflow.imported', bundle.id, { workflow: pkg.workflow, hash: pkg.hash, newPrompts: result.prompts.added })
      if (o.dryRun) throw new Undo()
      result.deployment = bundle.id
    })
  } catch (e) {
    if (!(e instanceof Undo)) throw e
  }
  return result
}
