import { z } from 'zod'
import { BadRequestError, ConflictError, modelCapabilitySchema, modelSpecSchema, modelsInSpec, parseWorkflowYaml, type WorkflowIR } from '@ap/core'
import { analyzeWorkflow } from '@ap/runtime'
import type { Platform } from './platform.ts'

// A workflow built on one computer, taken in on another: the YAML, the prompt texts and the model entries it names.
// Nothing with a secret is part of it. Connections and triggers are set up where it runs.

const ModelEntry = z.object({
  name: z.string().min(1).max(200),
  provider: z.string().min(1),
  inputPerMTok: z.number().optional(),
  outputPerMTok: z.number().optional(),
  fallback: z.string().nullish(),
  capabilities: z.array(modelCapabilitySchema).optional(),
  contextWindow: z.number().int().positive().nullish(),
})

export const ImportBody = z.object({
  yaml: z.string().max(2_000_000),
  promptTexts: z.record(z.string().regex(/^[\w.-]{1,100}$/), z.string().min(1).max(200_000)),
  /** Take the file's text even where the text here was changed on screen. */
  replacePrompts: z.boolean().optional(),
  models: z.array(ModelEntry).max(50).optional(),
})

const same = (a: string, b: string) => a.replace(/\r\n/g, '\n').trim() === b.replace(/\r\n/g, '\n').trim()

/** The prompt keys the boxes will ask for, and the models their settings name. */
export function needsOf(boxes: Platform['registry'], ir: WorkflowIR) {
  const prompts = new Set<string>()
  const models = new Set<string>()
  for (const node of Object.values(ir.nodes)) {
    const def = boxes.get(node.use)
    if (!def) continue
    const parsed = def.config.safeParse(node.config)
    const config = (parsed.success ? parsed.data : node.config) as Record<string, unknown>
    if (typeof config.prompt === 'string') prompts.add(config.prompt)
    else for (const key of def.prompts ?? []) prompts.add(key)
    for (const value of [config.model, ...Object.values((config.models ?? {}) as Record<string, unknown>)]) {
      const spec = modelSpecSchema.safeParse(value)
      if (spec.success) for (const m of modelsInSpec(spec.data)) models.add(m)
    }
  }
  return { prompts: [...prompts], models: [...models] }
}

/** The entries for the named models, and for the models they fall back to. */
export function withFallbacks<M extends { name: string; fallback?: string | null }>(entries: M[], names: string[]): M[] {
  const wanted = new Set(names)
  for (const name of wanted) {
    const next = entries.find((m) => m.name === name)?.fallback
    if (next) wanted.add(next)
  }
  return entries.filter((m) => wanted.has(m.name))
}

/**
 * Takes a workflow in as a new draft. Everything is checked before the first write, so a refusal leaves nothing
 * behind. Returns `promptConflicts` instead of writing when a text here was changed on screen and differs.
 */
export async function importWorkflow(p: Platform, tenant: string, name: string, b: z.infer<typeof ImportBody>, o: { by: string; canWriteModels: boolean }) {
  const ir = parseWorkflowYaml(b.yaml)
  if (ir.workflow !== name) throw new BadRequestError(`the file is for workflow "${ir.workflow}", not "${name}"`)
  // the boxes of this workspace over the shared library, as a run sees them
  const boxes = p.registry.scoped(tenant)
  const check = analyzeWorkflow(ir, boxes)
  if (check.missing.length)
    throw new ConflictError(`This server does not have these boxes: ${check.missing.map((m) => `${m.nodeId} (${m.use})`).join(', ')}. It runs the library's and the blueprints' boxes, so this workflow cannot be imported.`)
  if (check.errors.length) throw new BadRequestError(`The workflow does not compile: ${check.errors.join('; ')}`)

  const s = p.services
  const need = needsOf(boxes, ir)
  const keys = [...new Set([...Object.keys(b.promptTexts), ...need.prompts])]
  const lacking: string[] = []
  const conflicts: string[] = []
  const writes: { key: string; text?: string; version?: number }[] = []
  for (const key of keys) {
    const versions = await s.prompts.versions(tenant, key)
    const current = versions.find((v) => v.labels.includes('draft')) ?? versions[0]
    const text = b.promptTexts[key]
    if (text === undefined) {
      if (!current) lacking.push(key)
      else writes.push({ key, version: current.version })
    } else if (current && same(current.text, text)) writes.push({ key, version: current.version })
    else {
      if (current && !['import', 'seed'].includes(current.createdBy ?? '') && !b.replacePrompts) conflicts.push(key)
      writes.push({ key, text })
    }
  }
  if (lacking.length) throw new ConflictError(`No text for these prompts, in the file or here: ${lacking.join(', ')}.`)
  if (conflicts.length) return { promptConflicts: conflicts }

  const have = new Set((await s.admin.models(tenant)).map((m) => m.name))
  const absent = withFallbacks(b.models ?? [], need.models).filter((m) => !have.has(m.name))
  if (o.canWriteModels) for (const m of absent) await s.admin.upsertModel(tenant, { ...m, fallback: m.fallback ?? undefined, contextWindow: m.contextWindow ?? undefined })

  for (const w of writes) {
    if (w.text === undefined) await s.prompts.setLabel(tenant, w.key, 'draft', w.version!, o.by)
    else await s.prompts.addVersion(tenant, w.key, w.text, { by: 'import', note: `imported by ${o.by}`, label: 'draft' })
  }
  const bundle = await s.deployments.createBundle(tenant, { workflow: name, ir, by: o.by, promptLabel: 'draft' })
  await s.deployments.setLabel(tenant, name, 'draft', bundle.id, { by: o.by })
  return { id: bundle.id, modelsAdded: o.canWriteModels ? absent.map((m) => m.name) : [], modelsMissing: o.canWriteModels ? [] : absent.map((m) => m.name) }
}
