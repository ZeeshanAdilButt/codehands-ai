import type { WorkflowIR } from './ir.ts'

/** What the trace needs to know of a workflow: where each exit leads, and which boxes are inside which for-each. */
export interface TraceGraph {
  /** box -> exit -> next box */
  out: Record<string, Record<string, string>>
  loops: string[]
  /** for-each -> the boxes of its body */
  bodies: Record<string, string[]>
}

/** Read from the workflow alone, so a run of a box whose code is gone still has its trace. */
export function traceGraph(ir: Pick<WorkflowIR, 'nodes' | 'edges'>): TraceGraph {
  const out: TraceGraph['out'] = {}
  for (const e of ir.edges) (out[e.from] ??= {})[e.port] = e.to
  const loops = Object.keys(ir.nodes).filter((id) => ir.nodes[id].over !== undefined || ir.nodes[id].use === 'flow/for-each')
  const bodies = Object.fromEntries(loops.map((loop) => {
    const body = new Set<string>()
    const todo = [out[loop]?.default]
    while (todo.length) {
      const id = todo.pop()
      if (!id || id === loop || body.has(id)) continue
      body.add(id)
      todo.push(...Object.values(out[id] ?? {}))
    }
    return [loop, [...body]]
  }))
  return { out, loops, bodies }
}

/** The box an exit leads to. */
export const exitTarget = (g: TraceGraph | undefined, box: string, exit: string): string | undefined => g?.out[box]?.[exit]
