import { AsyncLocalStorageProviderSingleton } from '@langchain/core/singletons'
import { Annotation, END, START, StateGraph, interrupt } from '@langchain/langgraph'
import { getPath, type ComponentRegistry, type NodeIR } from '@ap/core'
import { hasRedaction, workingValue } from '@ap/ports'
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

/**
 * LangGraph finds the run a pause belongs to in the async context of Node, which a browser does not have. Every box is
 * given its run's settings, so they are put back for the moment of the pause.
 */
const pausing = (config: any) => (value: unknown): unknown => AsyncLocalStorageProviderSingleton.runWithConfig(config, () => interrupt(value))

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

  /**
   * A for-each with `parallel`: one graph step that takes every item through the body itself, at most `width` at a time.
   * A box already finished for an item (an earlier pass got that far) is not run again. Its visit number is the item's
   * place in the list, so it is the same on every pass.
   */
  const inParallel = (id: string, node: NodeIR, width: number) => async (s: any) => {
    const visit = (s.visits?.[id] ?? 0) + 1
    const ids = { tenantId: env.tenantId, runId: env.runId }
    const body = [...(compiled.loops.get(id) ?? [])]
    const items = getPath(rootOf(s), node.over!)
    if (!Array.isArray(items)) throw new FatalError(`box "${id}": "${node.over}" is not a list`, 'not_a_list')
    await harness.sink.write({ ...ids, type: 'node.started', nodeId: id, key: `${id}:${s.visits?.[id] ?? 0}:started`, data: { use: node.use, count: items.length, parallel: width } })
    const clear = Object.fromEntries(body.map((b) => [b, undefined]))
    const base = Object.fromEntries(body.map((b) => [b, (s.visits?.[b] ?? 0) as number]))
    const itemEnv: RunEnv = { ...env, noPause: true }
    const results: unknown[] = new Array(items.length)
    let next = 0
    let failed: { error: unknown } | undefined

    const one = async (index: number) => {
      const nodes: Record<string, unknown> = {}
      const ports: Record<string, string> = {}
      let at = compiled.out.get(id)?.get('default')
      // once an item has failed the run is lost: start no more boxes
      while (at && at !== id && !failed) {
        const box = ir.nodes[at]
        const n = base[at] + index + 1
        if (box.max_visits) harness.checkVisits(at, box, n)
        const [done] = await env.db.query(`select output, private_output, port from node_runs where run_id = $1 and node_id = $2 and visit = $3 and status = 'ok'`, [env.runId, at, n])
        const kept = done && { output: workingValue([env.tenantId, env.runId, at, String(n), 'output'], done.output, done.private_output, harness.executionKey), port: done.port as string }
        // a credential or a custom hidden field is never kept, so what the box gave cannot be put back together
        if (kept && hasRedaction(kept.output)) throw new FatalError(`box "${at}" was already done for item ${index + 1} of "${id}", but its result holds a hidden value that is never stored, so the run cannot go on from here. Start a new run.`, 'hidden_value')
        const res = kept
          ? kept
          : await harness.runBox(itemEnv, at, box, n, rootOf({ ...s, nodes: { ...s.nodes, ...clear, ...nodes }, item: items[index], index }), compiled.configs[at])
        nodes[at] = res.output
        ports[at] = res.port
        at = compiled.out.get(at)?.get(res.port)
      }
      results[index] = { index, nodes: Object.fromEntries(body.map((b) => [b, nodes[b] ?? null])), ports: Object.fromEntries(body.map((b) => [b, ports[b] ?? null])) }
    }
    const lane = async () => {
      while (next < items.length && !failed) {
        await one(next++).catch((error) => (failed ??= { error }))
      }
    }
    // every lane is waited for, so nothing is still running when the step ends
    await Promise.all(Array.from({ length: Math.min(width, items.length) }, lane))
    if (failed) throw failed.error

    await harness.sink.write({ ...ids, type: 'node.finished', nodeId: id, key: `${id}:${visit}:finished`, data: { visit, count: items.length, port: 'done' } })
    return {
      visits: { [id]: visit, ...Object.fromEntries(body.map((b) => [b, base[b] + items.length])) },
      nodes: { ...clear, [id]: { items: results, count: items.length } },
      ports: { ...clear, [id]: 'done' },
    }
  }

  for (const [id, node] of Object.entries(ir.nodes)) {
    const comp = registry.get(node.use)!
    // a replay answers from the record, so it takes the items one after another
    const width = comp.kind === 'for-each' && !env.replay ? (compiled.configs[id]?.parallel ?? 1) : 1
    if (width > 1) g.addNode(id, inParallel(id, node, width))
    else if (comp.kind === 'for-each') {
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
      g.addNode(id, async (s: any, config: any) => {
        const visit = (s.visits?.[id] ?? 0) + 1
        // a cycle must end: ten visits, or the box's max_visits. Inside a for-each the ten are per item (a max_visits
        // written on the box still counts over the whole run)
        const loop = compiled.bodyOf.get(id)
        const state = loop && !node.max_visits ? (s.each?.[loop] as LoopState | undefined) : undefined
        // a run saved in the middle of an item by an older version has no note of where the item started: its
        // boxes had no limit then, so it is not given one half way
        if (!state || state.base) harness.checkVisits(id, node, visit - (state?.base?.[id] ?? 0))
        const place = loop ? `${loop}#${(s.visits?.[loop] ?? 0) + 1}:${s.index}` : undefined
        const res = await harness.runBox({ ...env, pause: pausing(config) }, id, node, visit, rootOf(s), compiled.configs[id], place)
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
