import type { Context, Hono } from 'hono'
import { explainFiles, renderWorkflow } from '@ap/builder'
import type { WorkflowIR } from '@ap/core'
import type { Platform } from './platform.ts'
import { HttpError } from './context.ts'

/** What a deployed version runs with, as the files it would be in a folder. Only read: a version never changes. */
export function mountVersionFiles<E extends { Variables: { tenant: string; role: string; actor: string } }>(app: Hono<E>, p: Platform, t: (c: Context<E>) => string) {
  app.get('/v1/workflows/:name/deployments/:id/files', async (c) => {
    const tenant = t(c)
    const b = await p.services.deployments.get(tenant, c.req.param('id'))
    if (!b || b.workflow !== c.req.param('name')) throw new HttpError(404, 'This version does not exist.')
    // the settings tuned after the deploy are part of what runs
    const ir: WorkflowIR = { ...b.ir, nodes: Object.fromEntries(Object.entries(b.ir.nodes).map(([id, n]) => [id, { ...n, config: { ...n.config, ...(b.tuning.nodeConfig[id] ?? {}) } }])) }
    const texts = new Map<string, string>()
    try {
      texts.set('workflow.yaml', renderWorkflow(ir))
    } catch {
      texts.set('workflow.json', JSON.stringify(ir, null, 2) + '\n')
    }
    for (const [key, id] of Object.entries(b.tuning.prompts)) {
      const v = (await p.services.prompts.versions(tenant, key)).find((x) => x.id === id)
      if (v) texts.set(`prompts/${key}.md`, v.text)
    }
    // "<folder>/components/...": the folder in front is the one it was deployed from
    for (const [path, text] of Object.entries(b.code?.files ?? {})) texts.set(path.slice(path.indexOf('/') + 1), text)
    const paths = [...texts.keys()].sort()
    const { files, steps } = explainFiles(ir, await p.componentsOf(tenant, b), paths)
    return c.json({ id: b.id, createdAt: b.createdAt, files: files.map((f) => ({ ...f, content: texts.get(f.path)! })), steps })
  })
}
