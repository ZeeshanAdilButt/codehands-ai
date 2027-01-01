import { z } from 'zod'
import { AssistantSpecSchema, KnowledgeSpecSchema, NeedsSchema, needsProblems, withoutNulls } from './documents-chat.ts'

/**
 * The process spec: everything the interview learns, in one plain document. The generators turn it into
 * workflow.yaml, schemas, contracts, tests, prompts and connection names. No AI-written code is involved.
 */

export const FIELD_TYPES = ['string', 'number', 'boolean', 'date', 'list', 'object', 'any'] as const
export interface Field {
  name: string
  type: (typeof FIELD_TYPES)[number]
  description?: string
  optional?: boolean
  /** Name of a shared shape: the object itself, or the items of a list. */
  shape?: string
  /** Inline nested fields: the object itself, or the items of a list. */
  fields?: Field[]
  example?: unknown
}

export const FieldSchema: z.ZodType<Field, unknown> = z.lazy(() =>
  z.object({
    name: z.string().regex(/^[A-Za-z][A-Za-z0-9_]*$/, 'a field name is letters, digits and underscores'),
    type: z.enum(FIELD_TYPES).default('string'),
    description: z.string().optional(),
    optional: z.boolean().optional(),
    shape: z.string().optional(),
    fields: z.array(FieldSchema).optional(),
    example: z.unknown().optional(),
  }),
) as z.ZodType<Field, unknown>

export const STEP_KINDS = ['agent', 'route', 'decision', 'code', 'review', 'action', 'for-each'] as const
/** `chat`: a message in a conversation with an assistant (`triggers/chat`). */
export const TRIGGER_KINDS = ['email', 'webhook', 'api', 'schedule', 'queue', 'manual', 'chat'] as const

/** Names the run state already uses. A box with one of these ids would clash with it inside the engine. */
export const RESERVED_IDS = ['request', 'trigger', 'run', 'nodes', 'ports', 'visits', 'each', 'item', 'index']
const id = z
  .string()
  .regex(/^[a-z][a-z0-9_]*$/, 'an id is lower case letters, digits and underscores')
  .refine((v) => !RESERVED_IDS.includes(v), { message: `that id is reserved by the engine (${RESERVED_IDS.join(', ')}); pick another` })

export const StepSchema = z.object({
  id,
  label: z.string().min(1),
  kind: z.enum(STEP_KINDS),
  /** One or two plain sentences: what this box does. */
  purpose: z.string().optional(),
  /** A library component that fits, such as "agents/read-order". Left out when nothing fits. */
  use: z.string().optional(),
  config: z.record(z.string(), z.unknown()).optional(),
  /** Field of this box's input -> path into the run state (`$.trigger.x`, `$.nodes.other.y`, `$.item.z`) or a literal. */
  inputs: z.record(z.string(), z.unknown()).optional(),
  over: z.string().optional(),
  inputFields: z.array(FieldSchema).optional(),
  outputFields: z.array(FieldSchema).optional(),
  /** Exit names for route, decision and review boxes. */
  exits: z.array(z.string().regex(/^[A-Za-z0-9_-]+$/)).optional(),
  /** First version of the prompt, for boxes that use a model. */
  prompt: z.string().optional(),
  connection: z.string().optional(),
})
export type Step = z.infer<typeof StepSchema>

export const TriggerSchema = z.object({
  id: id.optional(),
  kind: z.enum(TRIGGER_KINDS),
  description: z.string().optional(),
  use: z.string().optional(),
  config: z.record(z.string(), z.unknown()).optional(),
  /** What the trigger hands to the first box. */
  outputFields: z.array(FieldSchema).optional(),
})
export type Trigger = z.infer<typeof TriggerSchema>

export const EdgeSchema = z.preprocess(
  (v) => {
    if (typeof v !== 'string') return v
    const m = /^\s*([A-Za-z0-9_-]+)(?:\.([A-Za-z0-9_-]+))?\s*->\s*([A-Za-z0-9_-]+)\s*$/.exec(v)
    if (!m) throw new Error(`bad edge "${v}", expected "a -> b" or "a.exit -> b"`)
    return { from: m[1], port: m[2], to: m[3] }
  },
  z.object({ from: z.string(), port: z.string().optional(), to: z.string() }),
)
export type EdgeSpec = { from: string; port?: string; to: string }

export const ShapeSchema = z.object({
  name: z.string().regex(/^[A-Z][A-Za-z0-9]*$/, 'a shape name looks like OrderDraft'),
  description: z.string().optional(),
  fields: z.array(FieldSchema),
})
export type Shape = z.infer<typeof ShapeSchema>

export const ConnectionSchema = z.object({
  name: z.string().regex(/^[a-z][a-z0-9-]*$/),
  kind: z.string(),
  purpose: z.string().optional(),
  readOnly: z.boolean().optional(),
})
export type ConnectionSpec = z.infer<typeof ConnectionSchema>

export const TestCaseSchema = z.object({
  name: z.string(),
  /** A box id for a single-box case; without it the case is for the whole workflow. */
  step: z.string().optional(),
  description: z.string().optional(),
  input: z.unknown().optional(),
  expect: z.unknown().optional(),
})
export type TestCaseSpec = z.infer<typeof TestCaseSchema>

export const FactsSchema = z.object({
  volumes: z.string().optional(),
  failureHandling: z.string().optional(),
  reviewPoints: z.string().optional(),
  outputs: z.string().optional(),
  notes: z.array(z.string()).optional(),
})

export const ProcessSpecSchema = z.object({
  name: z.string().regex(/^[a-z0-9]+(-[a-z0-9]+)*$/, 'a workflow name is lower case words joined by dashes').optional(),
  title: z.string().optional(),
  summary: z.string().optional(),
  trigger: TriggerSchema.optional(),
  steps: z.array(StepSchema).default([]),
  edges: z.array(EdgeSchema).default([]),
  shapes: z.array(ShapeSchema).default([]),
  connections: z.array(ConnectionSchema).default([]),
  tests: z.array(TestCaseSchema).default([]),
  facts: FactsSchema.default({}),
  // The three below are left out of a spec that needs none of them, so such a spec is written as it always was.
  /** The decision, in one place: does the system need documents, a chat assistant, routes for other products, and why. */
  needs: NeedsSchema.optional(),
  /** Collections of documents the system answers from. */
  knowledge: z.array(KnowledgeSpecSchema).optional(),
  /** Chat assistants. */
  assistants: z.array(AssistantSpecSchema).optional(),
})
export type ProcessSpec = z.infer<typeof ProcessSpecSchema>

export const emptySpec = (): ProcessSpec => ProcessSpecSchema.parse({})

/** A patch: each array item says which one it changes by its key; `remove: true` deletes it. */
const removable = <T extends z.ZodRawShape>(shape: T) => z.object({ ...shape, remove: z.boolean().optional() })

/** What to send in place of a setting the builder does not know, where the model most likely meant something it does know. */
const INSTEAD: Record<string, string> = {
  customer: 'for a collection that each customer has for themselves send "perCustomer": true. A collection of one named customer is made by a person under Knowledge',
  access: 'who may open a collection is set by a person under Knowledge',
}

/**
 * A patch entry of a list that decides who reads what (collections, assistants). A setting the builder does not know
 * is refused by its name and goes back to the model, where the other lists drop it: a dropped "customer" would make
 * for every customer a collection that was meant for one.
 */
const removableKnown = <T extends z.ZodRawShape>(shape: T, what: string) =>
  z.strictObject({ ...shape, remove: z.boolean().optional() }, {
    error: (issue) => {
      if (issue.code !== 'unrecognized_keys') return undefined
      const keys = (issue as { keys?: string[] }).keys ?? []
      const instead = keys.filter((k) => INSTEAD[k]).map((k) => ` For "${k}": ${INSTEAD[k]}.`).join('')
      return `${keys.map((k) => `"${k}"`).join(', ')} ${keys.length === 1 ? 'is' : 'are'} not a setting of ${what} that the builder knows, so ${keys.length === 1 ? 'it' : 'they'} would be lost.${instead} It knows: ${Object.keys(shape).join(', ')}`
    },
  })
export const SpecPatchSchema = z.object({
  name: ProcessSpecSchema.shape.name,
  title: z.string().optional(),
  summary: z.string().optional(),
  trigger: TriggerSchema.partial().optional(),
  steps: z.array(removable({ ...StepSchema.partial().shape, id })).optional(),
  /** When present, replaces all edges. */
  edges: z.array(EdgeSchema).optional(),
  shapes: z.array(removable({ ...ShapeSchema.partial().shape, name: ShapeSchema.shape.name })).optional(),
  connections: z.array(removable({ ...ConnectionSchema.partial().shape, name: ConnectionSchema.shape.name })).optional(),
  tests: z.array(removable({ ...TestCaseSchema.partial().shape, name: z.string() })).optional(),
  facts: FactsSchema.optional(),
  /** Only what changed of the decision. */
  needs: NeedsSchema.partial().optional(),
  knowledge: z.array(removableKnown({ ...KnowledgeSpecSchema.shape }, 'a collection')).optional(),
  assistants: z.array(removableKnown({ ...AssistantSpecSchema.shape }, 'an assistant')).optional(),
})
export type SpecPatch = z.infer<typeof SpecPatchSchema>

function upsert<T extends Record<string, any>>(list: T[], items: (Partial<T> & { remove?: boolean })[] | undefined, key: keyof T): T[] {
  let out = [...list]
  for (const item of items ?? []) {
    const { remove, ...rest } = item as any
    const i = out.findIndex((x) => x[key] === rest[key])
    if (remove) {
      if (i >= 0) out.splice(i, 1)
    } else if (i >= 0) out[i] = { ...out[i], ...stripUndefined(rest) }
    else out.push(stripUndefined(rest) as T)
  }
  return out
}
const stripUndefined = (o: Record<string, unknown>) => Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined))

type Settings = Record<string, unknown>
/** The settings of a box after a patch: one that is left out stays, and null takes one away. */
const settingsOf = (was: Settings | undefined, patch: Settings): Settings => Object.fromEntries(Object.entries({ ...was, ...patch }).filter(([, v]) => v !== null))

/**
 * The entries of a patch for a list whose items have parts of their own (the settings of a collection, what an
 * assistant shows). A part is laid over the one that is there, so a patch names only the setting it changes, and a
 * setting sent as null is taken away.
 */
function withParts<T extends { name: string; remove?: boolean }>(was: { name: string }[] | undefined, items: T[], parts: string[]): T[] {
  return items.map((item) => {
    if (item.remove) return item
    const old = was?.find((x) => x.name === item.name) as Record<string, unknown> | undefined
    const out: Record<string, unknown> = { ...item }
    for (const part of parts) {
      const sent = (item as Record<string, unknown>)[part]
      if (sent === undefined) continue
      out[part] = withoutNulls({ ...((old?.[part] as Record<string, unknown> | undefined) ?? {}), ...(sent as Record<string, unknown>) })
    }
    return out as T
  })
}

/** Applies a model's patch to the spec. Pure: returns a new spec and checks the result. */
export function applyPatch(spec: ProcessSpec, patchIn: unknown): ProcessSpec {
  const patch = SpecPatchSchema.parse(patchIn)
  const next: any = { ...spec, facts: { ...spec.facts } }
  if (patch.name) next.name = patch.name
  if (patch.title) next.title = patch.title
  if (patch.summary) next.summary = patch.summary
  if (patch.trigger) {
    const same = !patch.trigger.kind || patch.trigger.kind === spec.trigger?.kind
    next.trigger = { ...(spec.trigger ?? {}), ...stripUndefined(patch.trigger), ...(patch.trigger.config ? { config: settingsOf(same ? spec.trigger?.config : undefined, patch.trigger.config) } : {}) }
  }
  next.steps = upsert(spec.steps, patch.steps?.map((p) => {
    if (!p.config) return p
    const was = spec.steps.find((s) => s.id === p.id)
    // another component has settings of its own
    return { ...p, config: settingsOf(p.use === undefined || p.use === was?.use ? was?.config : undefined, p.config) }
  }) as any, 'id')
  next.shapes = upsert(spec.shapes, patch.shapes as any, 'name')
  next.connections = upsert(spec.connections, patch.connections as any, 'name')
  next.tests = upsert(spec.tests, patch.tests as any, 'name')
  if (patch.edges) next.edges = patch.edges
  const trigger = triggerId(next)
  if (trigger !== 'start' && !(next.steps as Step[]).some((s) => s.id === 'start')) {
    // the interview calls every trigger "start", but the one of an example has an id of its own
    const own = (id: unknown) => (id === 'start' ? trigger : id)
    next.edges = (next.edges as EdgeSpec[]).map((e) => ({ ...e, from: own(e.from) }))
    next.tests = (next.tests as TestCaseSpec[]).map((t) => {
      const path = (t.expect as { path?: unknown } | undefined)?.path
      return !t.step && Array.isArray(path) ? { ...t, expect: { ...(t.expect as object), path: path.map(own) } } : t
    })
  }
  // edges to a removed box are dropped with it
  const ids = new Set<string>([...(next.steps as Step[]).map((s) => s.id), trigger])
  next.edges = (next.edges as EdgeSpec[]).filter((e) => ids.has(e.from) && ids.has(e.to))
  if (patch.facts) next.facts = { ...spec.facts, ...stripUndefined(patch.facts), notes: [...new Set([...(spec.facts.notes ?? []), ...(patch.facts.notes ?? [])])] }
  if (patch.needs) next.needs = { documents: false, assistant: false, api: false, why: '', ...(spec.needs ?? {}), ...stripUndefined(patch.needs) }
  if (patch.knowledge) next.knowledge = upsert(spec.knowledge ?? [], withParts(spec.knowledge, patch.knowledge, ['chunk', 'search']) as any, 'name')
  if (patch.assistants) next.assistants = upsert(spec.assistants ?? [], withParts(spec.assistants, patch.assistants, ['show', 'handover']) as any, 'name')
  // a collection that this patch takes away leaves the lists of the assistants with it, as an arrow leaves with its box
  const gone = new Set((patch.knowledge ?? []).filter((k) => k.remove).map((k) => k.name))
  if (gone.size && next.assistants) next.assistants = (next.assistants as { knowledge?: string[] }[]).map((a) => (a.knowledge?.some((k) => gone.has(k)) ? { ...a, knowledge: a.knowledge.filter((k) => !gone.has(k)) } : a))
  // an empty list is left out, so a spec that needs none of this reads as it always did
  for (const list of ['knowledge', 'assistants'] as const) if (!next[list]?.length) delete next[list]
  const out = ProcessSpecSchema.parse(next)
  const problems = needsProblems(out)
  // the sentence that carries this to the model ends it with a full stop of its own
  if (problems.length) throw new Error(problems.join(' ').replace(/\.$/, ''))
  return out
}

export const triggerId = (s: ProcessSpec) => s.trigger?.id ?? 'start'
export const edgePort = (e: EdgeSpec) => e.port ?? 'default'

/**
 * When no arrow leaves the trigger and exactly one box has no arrow coming in, that box is where the work starts:
 * the trigger is joined to it. A model that rewrites the arrows sometimes drops this first one, and without it no
 * box ever runs. Same spec, same repair. Listed under open points in the README.
 */
export function missingStartEdge(spec: ProcessSpec): EdgeSpec[] {
  const tid = triggerId(spec)
  if (!spec.trigger || !spec.steps.length || spec.edges.some((e) => e.from === tid)) return []
  const into = new Set(spec.edges.map((e) => e.to))
  const roots = spec.steps.filter((st) => !into.has(st.id))
  return roots.length === 1 ? [{ from: tid, to: roots[0].id }] : []
}
