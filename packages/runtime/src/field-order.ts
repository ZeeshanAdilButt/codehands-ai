import type { ComponentRegistry, WorkflowIR } from '@ap/core'
import { toJson, type JSchema } from './typecheck.ts'

/** The fields of a value in the order its contract lists them, each with the fields inside it. A list has the order of its entries. */
export interface FieldOrder { [field: string]: FieldOrder }

/** Contracts can point at themselves, and a person reads no deeper than this. */
const DEEPEST = 6

export function fieldOrder(schema: JSchema | undefined, depth = 0): FieldOrder {
  const out: FieldOrder = {}
  if (!schema || typeof schema !== 'object' || depth > DEEPEST) return out
  const add = (from: FieldOrder) => { for (const [k, v] of Object.entries(from)) out[k] ??= v }
  for (const [k, v] of Object.entries(schema.properties ?? {})) out[k] = fieldOrder(v as JSchema, depth + 1)
  for (const part of [...(schema.allOf ?? []), ...(schema.anyOf ?? []), ...(schema.oneOf ?? [])]) add(fieldOrder(part, depth + 1))
  if (schema.items) add(fieldOrder(schema.items as JSchema, depth + 1))
  return out
}

/**
 * The field order of what each box takes and gives. The database sorts the keys of a stored value by their length, so the page
 * that shows a run cannot know from the record in which order the author of a box wrote them.
 */
export function fieldOrders(ir: Pick<WorkflowIR, 'nodes'>, boxes: ComponentRegistry): Record<string, { in: FieldOrder; out: FieldOrder }> {
  return Object.fromEntries(Object.entries(ir.nodes).flatMap(([id, n]) => {
    const c = boxes.get(n.use)
    if (!c) return []
    // a contract that cannot be written as JSON Schema has no order to offer; the picture is still wanted
    try { return [[id, { in: fieldOrder(toJson(c.input, 'output')), out: fieldOrder(toJson(c.output, 'output')) }]] } catch { return [] }
  }))
}
