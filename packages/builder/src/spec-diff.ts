import type { ProcessSpec, Step } from './spec.ts'
import { SpecPatchSchema } from './spec.ts'
import { needsText } from './documents-chat.ts'

// ---- What changed between two specs, in plain words ----------------------------------------------------------

export type ChangeArea = 'workflow' | 'trigger' | 'box' | 'arrow' | 'test' | 'shape' | 'connection' | 'facts' | 'needs' | 'collection' | 'assistant'

export interface SpecChange {
  area: ChangeArea
  change: 'added' | 'removed' | 'changed'
  /** The box id, test name, shape name, connection name or arrow ("from.port -> to"). */
  id: string
  /** For a change: which fields differ. */
  fields?: string[]
  text: string
}

/** The same JSON whatever the key order, so a reordered object is not a change. */
export function stableJson(v: unknown): string {
  if (Array.isArray(v)) return `[${v.map(stableJson).join(',')}]`
  if (v && typeof v === 'object') return `{${Object.keys(v).filter((k) => (v as any)[k] !== undefined).sort().map((k) => `${JSON.stringify(k)}:${stableJson((v as any)[k])}`).join(',')}}`
  return JSON.stringify(v ?? null)
}

const fieldsThatDiffer = (a: Record<string, unknown>, b: Record<string, unknown>, skip: string[] = []) =>
  [...new Set([...Object.keys(a), ...Object.keys(b)])].filter((k) => !skip.includes(k) && stableJson(a[k]) !== stableJson(b[k])).sort()

function byKey<T extends Record<string, any>>(area: ChangeArea, before: T[], after: T[], key: keyof T, name: (x: T) => string): SpecChange[] {
  const out: SpecChange[] = []
  const was = new Map(before.map((x) => [String(x[key]), x]))
  const now = new Map(after.map((x) => [String(x[key]), x]))
  for (const [id, x] of now) {
    const old = was.get(id)
    if (!old) out.push({ area, change: 'added', id, text: `Added ${name(x)}` })
    else {
      const fields = fieldsThatDiffer(old, x, [key as string])
      if (fields.length) out.push({ area, change: 'changed', id, fields, text: `Changed ${name(x)}: ${fields.join(', ')}` })
    }
  }
  for (const [id, x] of was) if (!now.has(id)) out.push({ area, change: 'removed', id, text: `Removed ${name(x)}` })
  return out
}

const arrowId = (e: { from: string; port?: string; to: string }) => `${e.from}${e.port && e.port !== 'default' ? '.' + e.port : ''} -> ${e.to}`

/**
 * Every difference between two specs: boxes, arrows, the trigger, test cases, shapes, connections and the facts, each
 * named the way the owner sees it. Same two specs, same list, in the same order.
 */
export function diffSpecs(before: ProcessSpec, after: ProcessSpec): SpecChange[] {
  const out: SpecChange[] = []
  const wf = fieldsThatDiffer({ name: before.name, title: before.title, summary: before.summary }, { name: after.name, title: after.title, summary: after.summary })
  if (wf.length) out.push({ area: 'workflow', change: 'changed', id: 'workflow', fields: wf, text: `Changed the workflow's ${wf.join(', ')}` })
  if (!before.trigger && after.trigger) out.push({ area: 'trigger', change: 'added', id: 'trigger', text: `Added the trigger (${after.trigger.kind})` })
  else if (before.trigger && !after.trigger) out.push({ area: 'trigger', change: 'removed', id: 'trigger', text: 'Removed the trigger' })
  else if (before.trigger && after.trigger) {
    const f = fieldsThatDiffer(before.trigger, after.trigger)
    if (f.length) out.push({ area: 'trigger', change: 'changed', id: 'trigger', fields: f, text: `Changed the trigger: ${f.join(', ')}` })
  }
  const label = (s: Step) => `the box "${s.label}" (${s.id})`
  out.push(...byKey('box', before.steps, after.steps, 'id', label))
  const was = new Set(before.edges.map(arrowId))
  const now = new Set(after.edges.map(arrowId))
  for (const a of now) if (!was.has(a)) out.push({ area: 'arrow', change: 'added', id: a, text: `Added the arrow ${a}` })
  for (const a of was) if (!now.has(a)) out.push({ area: 'arrow', change: 'removed', id: a, text: `Removed the arrow ${a}` })
  out.push(...byKey('test', before.tests, after.tests, 'name', (t) => `the test case "${t.name}"`))
  out.push(...byKey('shape', before.shapes, after.shapes, 'name', (s) => `the shape ${s.name}`))
  out.push(...byKey('connection', before.connections, after.connections, 'name', (c) => `the connection ${c.name}`))
  const facts = fieldsThatDiffer(before.facts ?? {}, after.facts ?? {})
  if (facts.length) out.push({ area: 'facts', change: 'changed', id: 'facts', fields: facts, text: `Changed what is known about ${facts.join(', ')}` })
  // the decision about documents and chat; the message itself says it in full with its reason (applyReply)
  if (after.needs && stableJson(before.needs) !== stableJson(after.needs)) out.push({ area: 'needs', change: before.needs ? 'changed' : 'added', id: 'needs', ...(before.needs ? { fields: fieldsThatDiffer(before.needs, after.needs) } : {}), text: `${before.needs ? 'Decided again' : 'Decided'}: ${needsText(after.needs)}` })
  else if (before.needs && !after.needs) out.push({ area: 'needs', change: 'removed', id: 'needs', text: 'Removed the decision about documents and chat' })
  const because = (why: string | undefined) => (why?.trim() ? `: ${why.trim()}` : '')
  out.push(...byKey('collection', before.knowledge ?? [], after.knowledge ?? [], 'name', (k) => `the collection of documents "${k.title?.trim() || k.name}" (${k.name})`).map((c) => {
    const k = (after.knowledge ?? []).find((x) => x.name === c.id)
    return c.change === 'added' && k ? { ...c, text: `${c.text}${because(k.why)}${k.settingsWhy?.trim() ? ` Settings: ${k.settingsWhy.trim()}` : ''}` } : c
  }))
  out.push(...byKey('assistant', before.assistants ?? [], after.assistants ?? [], 'name', (a) => `the assistant "${a.title?.trim() || a.name}" (${a.name})`).map((c) => {
    const a = (after.assistants ?? []).find((x) => x.name === c.id)
    return c.change === 'added' && a ? { ...c, text: `${c.text}${because(a.why)}` } : c
  }))
  return out
}

/** Fields of a box that its built code depends on. A change to one of them means the code was written against an older contract. */
export const CONTRACT_FIELDS = ['kind', 'use', 'config', 'inputFields', 'outputFields', 'exits'] as const

/** Boxes in `built` whose contract changed in `changes`, or that were removed. */
export function builtBoxesHit(changes: SpecChange[], built: Iterable<string>): string[] {
  const b = new Set(built)
  return changes
    .filter((c) => c.area === 'box' && b.has(c.id) && (c.change === 'removed' || c.fields?.some((f) => (CONTRACT_FIELDS as readonly string[]).includes(f))))
    .map((c) => c.id)
}

// ---- Locked boxes --------------------------------------------------------------------------------------------

/**
 * Takes out of a model's patch every change to a locked box: an edit, a removal, a lost arrow. Arrows that touched a locked
 * box are put back when the patch sends a new arrow list without them. Returns the patch to apply and the boxes it held.
 * A locked box changes only after the owner unlocks it.
 */
export function holdLocked(spec: ProcessSpec, patchIn: unknown, locked: Iterable<string>): { patch: unknown; held: string[] } {
  const lock = new Set(locked)
  if (!lock.size) return { patch: patchIn, held: [] }
  let parsed
  try {
    parsed = SpecPatchSchema.safeParse(patchIn)
  } catch {
    return { patch: patchIn, held: [] } // a bad arrow throws; applyPatch reports it
  }
  if (!parsed.success) return { patch: patchIn, held: [] } // applyPatch reports the problem
  const patch: any = { ...parsed.data }
  const held = new Set<string>()
  const exists = new Set(spec.steps.map((s) => s.id))
  if (patch.steps) {
    patch.steps = patch.steps.filter((s: any) => {
      if (!lock.has(s.id) || !exists.has(s.id)) return true
      const old = spec.steps.find((x) => x.id === s.id)!
      const { remove, ...rest } = s
      if (remove || fieldsThatDiffer(old, { ...old, ...Object.fromEntries(Object.entries(rest).filter(([, v]) => v !== undefined)) }).length) held.add(s.id)
      return false
    })
  }
  if (patch.edges) {
    const keep = spec.edges.filter((e) => lock.has(e.from) || lock.has(e.to))
    const sent = new Set((patch.edges as { from: string; port?: string; to: string }[]).map(arrowId))
    const back = keep.filter((e) => !sent.has(arrowId(e)))
    for (const e of back) held.add(lock.has(e.from) ? e.from : e.to)
    patch.edges = [...patch.edges, ...back]
  }
  return { patch, held: [...held].sort() }
}

