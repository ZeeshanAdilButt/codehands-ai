import { portsOf, type ComponentRegistry } from './component.ts'
import type { WorkflowIR } from './ir.ts'

export interface GraphNode {
  id: string
  label: string
  kind: string
  use: string
  needsCode: boolean
  exits: string[]
  model?: unknown
  models?: Record<string, unknown>
  x: number
  y: number
}
export interface GraphEdge {
  id: string
  from: string
  port: string
  to: string
}
export interface Graph {
  nodes: GraphNode[]
  edges: GraphEdge[]
}

const KIND_OF_FOLDER: Record<string, string> = { triggers: 'trigger', agents: 'agent', routes: 'route', decisions: 'decision', code: 'code', reviews: 'review', actions: 'action', flow: 'for-each', tools: 'tool' }
/** The kind of a box by its name alone, for a workflow whose library is not at hand. */
export const kindOfUse = (use: string) => (use === 'flow/wait' || use === 'flow/run-workflow' ? 'wait' : undefined) ?? KIND_OF_FOLDER[use.split('/')[0]] ?? 'code'

export const COL_W = 280
export const ROW_H = 120

/** Draws a workflow as boxes and arrows: kind and exits from the library, and a layered left-to-right layout. */
export function irToGraph(ir: Pick<WorkflowIR, 'nodes' | 'edges'>, registry: ComponentRegistry): Graph {
  const ids = Object.keys(ir.nodes)
  const edges: GraphEdge[] = ir.edges.map((e, i) => ({ id: `e${i}-${e.from}-${e.port}-${e.to}`, from: e.from, port: e.port, to: e.to })).filter((e) => ir.nodes[e.from] && ir.nodes[e.to])

  const out = new Map<string, string[]>()
  for (const e of edges) out.set(e.from, [...(out.get(e.from) ?? []), e.to])
  const trigger = ids.find((id) => ir.nodes[id].use.startsWith('triggers/')) ?? ids[0]

  // longest path from the trigger, ignoring edges that close a loop
  const rank = new Map<string, number>()
  const stack = new Set<string>()
  const visit = (id: string, r: number) => {
    if (stack.has(id)) return
    if ((rank.get(id) ?? -1) >= r) return
    rank.set(id, r)
    stack.add(id)
    for (const to of out.get(id) ?? []) visit(to, r + 1)
    stack.delete(id)
  }
  if (trigger) visit(trigger, 0)
  for (const id of ids) if (!rank.has(id)) rank.set(id, 0)

  const lanes = new Map<number, string[]>()
  for (const id of ids) lanes.set(rank.get(id)!, [...(lanes.get(rank.get(id)!) ?? []), id])
  const nodes: GraphNode[] = ids.map((id) => {
    const n = ir.nodes[id]
    const comp = registry.get(n.use)
    const lane = lanes.get(rank.get(id)!)!
    const exits = comp ? (portsOf(comp, comp.config.safeParse(n.config).data ?? n.config, n.in) ?? ['default']) : []
    const fromEdges = edges.filter((e) => e.from === id).map((e) => e.port)
    return {
      id,
      label: n.label ?? id,
      kind: comp?.kind ?? kindOfUse(n.use),
      use: n.use,
      needsCode: !comp,
      exits: comp?.kind === 'for-each' ? ['default', 'done'] : exits.length ? exits : [...new Set(fromEdges)],
      ...(n.config?.model !== undefined ? { model: n.config.model } : {}),
      ...(n.config?.models && typeof n.config.models === 'object' ? { models: n.config.models as Record<string, unknown> } : {}),
      x: rank.get(id)! * COL_W,
      y: lane.indexOf(id) * ROW_H + (Math.max(...[...lanes.values()].map((l) => l.length)) - lane.length) * (ROW_H / 2),
    }
  })
  return { nodes, edges }
}
