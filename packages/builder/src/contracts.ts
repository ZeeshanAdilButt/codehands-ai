import { z } from 'zod'
import { COMPONENT_KINDS, ComponentRegistry, type ComponentDef, type ComponentKind } from '@ap/core'
import type { Field, ProcessSpec, Shape } from './spec.ts'

/**
 * The contract of a box that still needs code, as real Zod schemas instead of `contract.ts` text. It follows the same
 * rules as `renderContract` in generate.ts, so the compiler can check a box's mappings before anyone writes its code.
 * `run` refuses: these definitions are only for checking, never for running.
 */
function fieldZod(f: Field, shapes: Map<string, Shape>, seen: Set<string>): z.ZodTypeAny {
  const item = (): z.ZodTypeAny => {
    if (f.shape && shapes.has(f.shape) && !seen.has(f.shape)) return objectZod(shapes.get(f.shape)!.fields, shapes, new Set([...seen, f.shape]))
    if (f.fields?.length) return objectZod(f.fields, shapes, seen)
    return z.any()
  }
  let t: z.ZodTypeAny
  switch (f.type) {
    case 'string': case 'date': t = z.string(); break
    case 'number': t = z.number(); break
    case 'boolean': t = z.boolean(); break
    case 'list': t = z.array(item()); break
    case 'object': t = f.shape || f.fields?.length ? item() : z.record(z.string(), z.unknown()); break
    default: t = z.any()
  }
  return f.optional ? t.optional() : t
}

function objectZod(fields: Field[], shapes: Map<string, Shape>, seen = new Set<string>()): z.ZodObject<any> {
  return z.object(Object.fromEntries(fields.map((f) => [f.name, fieldZod(f, shapes, seen)])))
}

/** A checking-only definition for each box in `ir` whose component is not in `registry` but whose step is in the spec. */
export function contractStubs(spec: ProcessSpec, ir: { nodes: Record<string, { use: string }> }, registry: ComponentRegistry, skip: Set<string> = new Set()): ComponentDef[] {
  const shapes = new Map(spec.shapes.map((s) => [s.name, s]))
  const out = new Map<string, ComponentDef>()
  for (const [id, node] of Object.entries(ir.nodes)) {
    if (registry.has(node.use) || out.has(node.use) || skip.has(node.use)) continue
    const step = spec.steps.find((s) => s.id === id)
    if (!step) continue
    const inFields: Field[] = step.inputFields?.length ? step.inputFields : Object.keys(step.inputs ?? {}).map((name) => ({ name, type: 'any' as const }))
    const outFields: Field[] = step.outputFields ?? []
    const kind = (COMPONENT_KINDS as string[]).includes(step.kind) ? (step.kind as ComponentKind) : 'code'
    out.set(node.use, {
      kind,
      name: node.use,
      description: `contract of "${step.label}" (needs code)`,
      config: z.record(z.string(), z.unknown()),
      input: objectZod(inFields, shapes),
      output: outFields.length ? objectZod(outFields, shapes) : z.object({}).passthrough(),
      ...(step.exits?.length ? { ports: step.exits } : {}),
      async run() {
        throw new Error(`"${node.use}" has a contract but no code yet: use Build it`)
      },
    })
  }
  return [...out.values()]
}

/** The registry plus the stubs, in a new registry: the one passed in is never changed. */
export function withStubs(registry: ComponentRegistry, stubs: ComponentDef[]): ComponentRegistry {
  const r = new ComponentRegistry()
  for (const c of registry.list()) r.register(c)
  for (const c of stubs) if (!r.has(c.name)) r.register(c)
  return r
}
