import { Annotation, END, START, StateGraph } from '@langchain/langgraph'
import { getPath, type ComponentRegistry } from '@ap/core'
import type { CompiledWorkflow } from './compile.ts'
import { FatalError } from './errors.ts'
import type { Harness, RunEnv } from './harness.ts'

const merge = <T>() => ({ reducer: (a: Record<string, T>, b: Record<string, T>) => ({ ...a, ...b }), default: () => ({}) as Record<string, T> })

/** A for-each in progress. `base`: how often each body box had run when the current item started. */
interface LoopState {
  cursor: number
  items: any[]
  results: any[]
  base?: Record<string, number>
}

/** Run state: everything the run has produced so far, saved as a checkpoint after every box. */
export const RunState = Annotation.Root({
  request: Annotation<any>(),
  trigger: Annotation<any>(),
  run: Annotation<{ id: string; tenantId: string; customer?: string }>(),
  nodes: Annotation<Record<string, any>>(merge<any>()),
  ports: Annotation<Record<string, string>>(merge<string>()),
  visits: Annotation<Record<string, number>>(merge<number>()),
  each: Annotation<Record<string, LoopState | null>>(merge<any>()),
  item: Annotation<any>(),
  index: Annotation<number>(),
})

/**
 * Turns the checked workflow into a LangGraph graph.
 * - every box is a node that runs through the harness
 * - Route, Decision and Review pick an exit: a conditional edge reads which one
 * - For each is a cursor loop: the box hands one item to its body at a time, the body's last boxes
 *   lead back to it, and its "done" exit continues after the loop. Reviews inside a body use plain checkpoints.
 */
export function buildGraph(compiled: CompiledWorkflow, registry: ComponentRegistry, harness: Harness, env: RunEnv, saver: any) {
  const ir = compiled.ir
  const g: any = new StateGraph(RunState)
  const rootOf = (s: any) => ({ request: s.request, trigger: s.trigger, nodes: s.nodes, item: s.item, index: s.index, run: s.run })

  for (const [id, node] of Object.entries(ir.nodes)) {
    const comp = registry.get(node.use)!
    if (comp.kind === 'for-each') {
      g.addNode(id, async (s: any) => {
        const visit = (s.visits?.[id] ?? 0) + 1
        const ids = { tenantId: env.tenantId, runId: env.runId }
        const body = [...(compiled.loops.get(id) ?? [])]
        let st = s.each?.[id] as LoopState | null | undefined
        const clear = Object.fromEntries(body.map((b) => [b, undefined]))
        if (!st) {
          const items = getPath(rootOf(s), node.over!)
          if (!Array.isArray(items)) throw new FatalError(`box "${id}": "${node.over}" is not a list`, 'not_a_list')
          st = { cursor: 0, items, results: [] }
          await harness.sink.write({ ...ids, type: 'node.started', nodeId: id, key: `${id}:${s.visits?.[id] ?? 0}:started`, data: { use: node.use, count: items.length } })
        } else {
          st = { ...st, results: [...st.results, { index: st.cursor - 1, nodes: Object.fromEntries(body.map((b) => [b, s.nodes?.[b] ?? null])), ports: Object.fromEntries(body.map((b) => [b, s.ports?.[b] ?? null])) }] }
        }
        if (st.cursor < st.items.length) {
          return {
            each: { [id]: { ...st, cursor: st.cursor + 1, base: Object.fromEntries(body.map((b) => [b, s.visits?.[b] ?? 0])) } }, item: st.items[st.cursor], index: st.cursor,
            nodes: clear, ports: { [id]: 'default', ...Object.fromEntries(body.map((b) => [b, undefined])) },
          }
        }
        await harness.sink.write({ ...ids, type: 'node.finished', nodeId: id, key: `${id}:${visit}:finished`, data: { visit, count: st.items.length, port: 'done' } })
        return {
          each: { [id]: null }, item: undefined, index: undefined, visits: { [id]: visit },
          nodes: { ...clear, [id]: { items: st.results, count: st.items.length } }, ports: { [id]: 'done' },
        }
      })
    } else {
      g.addNode(id, async (s: any) => {
        const visit = (s.visits?.[id] ?? 0) + 1
        // a cycle must end: ten visits, or the box's max_visits. Inside a for-each the ten are per item (a max_visits
        // written on the box still counts over the whole run)
        const loop = compiled.bodyOf.get(id)
        const base = loop && !node.max_visits ? (s.each?.[loop] as LoopState | undefined)?.base : undefined
        harness.checkVisits(id, node, visit - (base?.[id] ?? 0))
        const res = await harness.runBox(env, id, node, visit, rootOf(s), compiled.configs[id])
        return {
          nodes: { [id]: res.output }, ports: { [id]: res.port }, visits: { [id]: visit },
          ...(id === compiled.triggerId ? { trigger: res.output } : {}),
        }
      })
    }
  }

  g.addEdge(START, compiled.triggerId)
  for (const id of Object.keys(ir.nodes)) {
    const targets = compiled.out.get(id) ?? new Map<string, string>()
    const loop = compiled.bodyOf.get(id)
    const fallback = loop ?? END
    const all = new Set<string>([fallback, ...targets.values()])
    g.addConditionalEdges(
      id,
      (s: any) => {
        const port = s.ports?.[id] ?? 'default'
        return targets.get(port) ?? (compiled.loops.has(id) && port === 'done' ? END : fallback)
      },
      [...all],
    )
  }
  return g.compile({ checkpointer: saver })
}
