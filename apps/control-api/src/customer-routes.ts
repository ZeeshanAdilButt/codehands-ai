import type { Context, Hono } from 'hono'
import { z } from 'zod'
import { NotFoundError, isStandInModel, modelsInSpec, type ModelSpec } from '@ap/core'
import { CUSTOMER_TEXT_MODES } from '@ap/services'
import type { Platform } from './platform.ts'
import type { RouteKit } from './quality-routes.ts'

const Rule = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('address'), value: z.string().max(254) }),
  z.object({ kind: z.literal('domain'), value: z.string().max(253) }),
  z.object({ kind: z.literal('header'), name: z.string().max(100), value: z.string().max(500) }),
  z.object({ kind: z.literal('field'), path: z.string().max(200), values: z.array(z.string().max(500)).max(200) }),
])
const Texts = z.record(z.string(), z.string().max(5000))
const Fields = {
  match: z.array(Rule).optional(),
  values: Texts.optional(),
  workflows: z.record(z.string(), z.string()).optional(),
  note: z.string().max(2000).nullable().optional(),
}
const Text = z.string().max(100_000).refine((s) => s.trim() !== '', 'write a text')
const Mode = z.enum(CUSTOMER_TEXT_MODES)

/** The customers of a client: who they are, how they are recognised, and their own prompt texts. See docs/api.md. */
export function mountCustomers<E extends { Variables: { tenant: string; role: string; actor: string } }>(app: Hono<E>, p: Platform, k: Pick<RouteKit<E>, 't' | 'json'>) {
  const { customers, prompts, deployments } = p.services
  const q = (c: Context<E>, name: string) => c.req.param(name)!

  app.get('/v1/customers', async (c: Context<E>) => c.json(await customers.list(k.t(c))))
  app.post('/v1/customers', async (c: Context<E>) => {
    const b = await k.json(c, z.object({ id: z.string().max(200).optional(), name: z.string(), ...Fields }))
    return c.json(await customers.create(k.t(c), b, c.get('actor')), 201)
  })
  app.get('/v1/customers/:id', async (c: Context<E>) => c.json(await customers.get(k.t(c), q(c, 'id'))))
  app.patch('/v1/customers/:id', async (c: Context<E>) => {
    const b = await k.json(c, z.object({ name: z.string().optional(), ...Fields }))
    return c.json(await customers.update(k.t(c), q(c, 'id'), b, c.get('actor')))
  })
  for (const [action, active] of [['archive', false], ['restore', true]] as const) {
    app.post(`/v1/customers/:id/${action}`, async (c: Context<E>) => c.json(await customers.setActive(k.t(c), q(c, 'id'), active, c.get('actor'))))
  }
  app.post('/v1/customers/:id/match-test', async (c: Context<E>) => {
    const b = await k.json(c, z.object({ sample: z.string().min(1).max(500_000) }))
    return c.json(await customers.test(k.t(c), q(c, 'id'), b.sample))
  })

  // ---- the prompt texts of customers ----
  app.get('/v1/customer-texts', async (c: Context<E>) => c.json(await prompts.customerTexts(k.t(c), { customer: c.req.query('customer') })))
  app.get('/v1/prompts/:key/customers', async (c: Context<E>) => c.json(await prompts.customerTexts(k.t(c), { key: q(c, 'key') })))
  app.get('/v1/prompts/:key/customer-metrics', async (c: Context<E>) => c.json(await prompts.customerMetrics(k.t(c), q(c, 'key'), { workflow: c.req.query('workflow') })))
  app.post('/v1/prompts/:key/customers/:customer/versions', async (c: Context<E>) => {
    const b = await k.json(c, z.object({ text: Text, mode: Mode.optional(), note: z.string().max(500).optional(), live: z.boolean().optional() }))
    if (!(await prompts.versions(k.t(c), q(c, 'key'))).length) throw new NotFoundError(`prompt "${q(c, 'key')}" does not exist`)
    return c.json(await prompts.addCustomerText(k.t(c), q(c, 'key'), q(c, 'customer'), { ...b, by: c.get('actor') }), 201)
  })
  app.put('/v1/prompts/:key/customers/:customer/labels/:label', async (c: Context<E>) => {
    const b = await k.json(c, z.object({ version: z.number().int().min(1).nullable() }))
    const label = z.enum(['live', 'draft']).parse(q(c, 'label'))
    await prompts.setCustomerLabel(k.t(c), q(c, 'key'), q(c, 'customer'), label, b.version, c.get('actor'))
    return c.json({ ok: true })
  })
  app.post('/v1/prompts/:key/preview', async (c: Context<E>) => {
    const b = await k.json(c, z.object({
      text: z.string().max(100_000).optional(), version: z.number().int().optional(), customer: z.string().max(200).optional(), customerVersion: z.number().int().optional(),
      customerText: z.object({ text: z.string().max(100_000), mode: Mode }).nullable().optional(), workflow: z.string().optional(), nodeId: z.string().optional(),
    }))
    return c.json(await prompts.preview(k.t(c), q(c, 'key'), b))
  })

  /** Which boxes of which workflows use a prompt, and the version the deployment on each label froze. */
  app.get('/v1/prompt-use', async (c: Context<E>) => {
    const tenant = k.t(c)
    const versions = new Map((await p.root.forTenant(tenant).query('select id, version from prompt_versions')).map((v) => [v.id as string, v.version as number]))
    type Box = { id: string; label: string; place: number; models: string[] }
    const out = new Map<string, { workflow: string; label: string; version: number | null; boxes: Box[] }[]>()
    for (const { workflow } of await p.root.forTenant(tenant).query('select distinct workflow from bundle_labels order by workflow')) {
      for (const [label, { bundleId }] of Object.entries(await deployments.labels(tenant, workflow)).sort(([a], [b]) => LABELS.indexOf(a) - LABELS.indexOf(b))) {
        const bundle = await deployments.get(tenant, bundleId)
        if (!bundle) continue
        const registry = await p.componentsOf(tenant, bundle)
        const boxes = new Map<string, Box[]>()
        for (const [place, [id, node]] of Object.entries(bundle.ir.nodes).entries()) {
          const comp = registry.get(node.use)
          const config = { ...(node.config ?? {}), ...(bundle.tuning.nodeConfig[id] ?? {}) }
          // the setting of the box, or what the component takes without one
          const parsed = comp?.config?.safeParse(config)
          const { prompt: main, model } = parsed?.success ? (parsed.data as Record<string, unknown>) : config
          // a stand-in is answered by what this deployment runs with
          const models = [...new Set((typeof model === 'string' ? [model] : model && typeof model === 'object' ? modelsInSpec(model as ModelSpec) : []).map((m) => (isStandInModel(m) && bundle.tuning.runWith) || m))]
          // a prompt named in the settings takes the place of the component's own
          for (const key of typeof main === 'string' ? [main] : (comp?.prompts ?? [])) boxes.set(key, [...(boxes.get(key) ?? []), { id, label: (node as { label?: string }).label ?? id, place, models }])
        }
        for (const [key, list] of boxes) out.set(key, [...(out.get(key) ?? []), { workflow, label, version: versions.get(bundle.tuning.prompts[key] ?? '') ?? null, boxes: list }])
      }
    }
    return c.json(Object.fromEntries(out))
  })
}
const LABELS = ['live', 'canary', 'staging', 'draft']
