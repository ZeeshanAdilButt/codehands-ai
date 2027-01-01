import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseWorkflowYaml } from '@ap/core'

const LABELS = ['draft', 'staging', 'live'] as const

/**
 * A blueprint has one workflow. Where that one starts others, or where mail has to go that belongs to no run, those
 * smaller workflows are in `workflows/<name>.yaml` beside it and are deployed here. A workflow starts another one on its
 * own label, so a companion gets all three. A label that has a deployment already is left alone: somebody may have
 * changed it since. `from` is the `import.meta.url` of the blueprint.
 */
export async function addCompanions(p: any, tenantId: string, o: { from: string; blueprint: string; names: string[] }): Promise<void> {
  const dir = dirname(fileURLToPath(o.from))
  for (const name of o.names) {
    const have = await p.services.deployments.labels(tenantId, name)
    const missing = LABELS.filter((l) => !have[l])
    if (!missing.length) continue
    const ir = parseWorkflowYaml(readFileSync(join(dir, 'workflows', `${name}.yaml`), 'utf8'))
    for (const node of Object.values(ir.nodes)) {
      const key = (node.config as { prompt?: unknown } | undefined)?.prompt
      if (typeof key !== 'string' || (await p.services.prompts.versions(tenantId, key)).length) continue
      const text = readFileSync(join(dir, 'prompts', `${key}.md`), 'utf8').replace(/\r\n/g, '\n').trimEnd()
      await p.services.prompts.addVersion(tenantId, key, text, { by: 'seed', note: `from the ${o.blueprint} blueprint`, label: 'live' })
    }
    const bundle = await p.services.deployments.createBundle(tenantId, { workflow: ir.workflow, ir, codeRef: `blueprint:${o.blueprint}`, by: 'seed' })
    for (const label of missing) await p.services.deployments.setLabel(tenantId, ir.workflow, label, bundle.id, { by: 'seed' })
  }
}
