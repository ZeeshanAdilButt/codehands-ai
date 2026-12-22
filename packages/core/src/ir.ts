import { z } from 'zod'

/**
 * The workflow file format (`workflow.yaml`) and the checked model it is read into (the IR).
 * Nothing else reads the yaml: the compiler, the console and the builder all work on `WorkflowIR`.
 *
 *   workflow: order-intake          lowercase name, digits and dashes
 *   nodes:
 *     read:                         the box id (letters, digits, - and _; not a run-state name, see RESERVED_NODE_IDS)
 *       use: agents/read-order      the component, "<folder>/<name>"
 *       label: Read the order       optional, for the console
 *       config: { model: x }        the component's settings; plus tries, timeout and on_fail on any box
 *       in: { text: $.nodes.t.text }   input field -> a path, { first: [paths] }, or a literal (no paths inside)
 *       over: $.trigger.files       for flow/for-each only: the list to loop over
 *       max_visits: 3               optional limit for boxes that loops come back to
 *   edges:
 *     - email -> read               one arrow per exit; "box.exit -> next" for routes, decisions and reviews
 *
 * Paths: `$.trigger.x`, `$.nodes.<box>.x`, `$.item` and `$.index` (inside a for-each), `$.run.id`.
 */
import { parse as parseYaml } from 'yaml'
import { BadRequestError } from './errors.ts'

export const edgeSchema = z.preprocess(
  (v) => {
    if (typeof v !== 'string') return v
    const m = /^\s*([A-Za-z0-9_-]+)(?:\.([A-Za-z0-9_-]+))?\s*->\s*([A-Za-z0-9_-]+)\s*$/.exec(v)
    if (!m) throw new BadRequestError(`bad edge "${v}", expected "a -> b" or "a.port -> b"`)
    return { from: m[1], port: m[2] ?? 'default', to: m[3] }
  },
  z.object({ from: z.string(), port: z.string().default('default'), to: z.string() }),
)

export const nodeSchema = z.object({
  use: z.string().regex(/^[a-z]+(-[a-z]+)*\/[a-z0-9]+(-[a-z0-9]+)*$/, 'use must look like "agents/read-order"'),
  label: z.string().optional(),
  config: z.record(z.string(), z.unknown()).default({}),
  /** Field of this box's input -> path into run state (or a literal). */
  in: z.record(z.string(), z.unknown()).default({}),
  /** For a for-each box: path to the list. */
  over: z.string().optional(),
  /** Safety limit for loops that come back to this box. */
  max_visits: z.number().int().positive().optional(),
})

export const workflowSchema = z.object({
  workflow: z.string().regex(/^[a-z0-9]+(-[a-z0-9]+)*$/),
  version: z.number().int().optional(),
  description: z.string().optional(),
  nodes: z.record(z.string().regex(/^[A-Za-z0-9_-]+$/), nodeSchema),
  edges: z.array(edgeSchema),
})
export type WorkflowIR = z.infer<typeof workflowSchema>
export type NodeIR = z.infer<typeof nodeSchema>
export type EdgeIR = { from: string; port: string; to: string }

export function parseWorkflow(raw: unknown): WorkflowIR {
  const r = workflowSchema.safeParse(raw)
  if (!r.success) {
    const msg = r.error.issues.map((i) => `${i.path.join('.') || '(root)'}: ${i.message}`).join('; ')
    throw new BadRequestError(`invalid workflow: ${msg}`)
  }
  return r.data
}

export function parseWorkflowYaml(text: string): WorkflowIR {
  let raw: unknown
  try {
    raw = parseYaml(text)
  } catch (e) {
    throw new BadRequestError(`invalid workflow: the yaml could not be read: ${(e as Error).message.split('\n')[0]}`)
  }
  return parseWorkflow(raw)
}
