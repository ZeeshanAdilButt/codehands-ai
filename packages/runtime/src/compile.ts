import type { ComponentDef, ComponentRegistry, EdgeIR, NodeIR, WorkflowIR } from '@ap/core'
import { HARNESS_SETTINGS, MAX_RETRY_MS, RESERVED_NODE_IDS, isPath, kindInfo, parseDuration, portsOf as componentPorts, splitPath } from '@ap/core'
import { CompileError } from './errors.ts'
import { assignable, describe, literalSchema, toJson, typeAtPath, type JSchema } from './typecheck.ts'

/** A string that looks like a path somewhere inside a literal object or list. */
function findPath(v: unknown): string | undefined {
  if (isPath(v)) return v
  if (Array.isArray(v)) return v.map(findPath).find(Boolean)
  if (v && typeof v === 'object') return Object.values(v).map(findPath).find(Boolean)
  return undefined
}

export function isFirst(v: unknown): v is { first: unknown[] } {
  return !!v && typeof v === 'object' && !Array.isArray(v) && Array.isArray((v as any).first) && Object.keys(v as object).length === 1
}

export interface MissingBox {
  nodeId: string
  use: string
}

export interface CompiledWorkflow {
  ir: WorkflowIR
  triggerId: string
  /** node -> port -> target node */
  out: Map<string, Map<string, string>>
  /** for-each node -> ids of the boxes in its body */
  loops: Map<string, Set<string>>
  /** body box -> the for-each that owns it */
  bodyOf: Map<string, string>
  /** parsed config per box (defaults filled in) */
  configs: Record<string, any>
  missing: MissingBox[]
  warnings: string[]
}

export interface Analysis {
  compiled?: CompiledWorkflow
  errors: string[]
  warnings: string[]
  missing: MissingBox[]
}

const FOR_EACH = 'flow/for-each'

/**
 * Problems with the config of one box: a setting the component does not have (a typo would otherwise be
 * dropped without a word), a wrong value for one of the harness settings, or a value the component refuses.
 * Returns the parsed config (defaults filled in) when it is fine.
 */
export function checkBoxConfig(id: string, comp: ComponentDef, config: Record<string, unknown>): { errors: string[]; parsed?: any } {
  const errors: string[] = []
  const shape = (comp.config as any).shape as Record<string, unknown> | undefined
  const known = new Set<string>([...HARNESS_SETTINGS, ...(shape ? Object.keys(shape) : [])])
  if (shape) for (const key of Object.keys(config)) if (!known.has(key)) errors.push(`box "${id}": unknown setting "${key}" for ${comp.name} (it has: ${[...known].join(', ')})`)
  const { tries, timeout, on_fail } = config as Record<string, unknown>
  if (tries !== undefined && !(Number.isInteger(tries) && (tries as number) >= 1)) errors.push(`box "${id}": tries must be a whole number of at least 1`)
  if (timeout !== undefined && !(typeof timeout === 'number' && timeout > 0)) errors.push(`box "${id}": timeout is a number of seconds above 0`)
  if (on_fail !== undefined && on_fail !== 'stop' && on_fail !== 'skip') errors.push(`box "${id}": on_fail is "stop" or "skip"`)
  const { retry_for, retry_every } = config as Record<string, unknown>
  const forMs = parseDuration(retry_for)
  const everyMs = parseDuration(retry_every)
  if (retry_for !== undefined && forMs === undefined) errors.push(`box "${id}": retry_for is a duration like 30s, 10m, 2h or 1d`)
  if (forMs !== undefined && forMs > MAX_RETRY_MS) errors.push(`box "${id}": retry_for is at most 7d`)
  if (retry_every !== undefined && everyMs === undefined) errors.push(`box "${id}": retry_every is a duration like 30s, 10m, 2h or 1d`)
  if (retry_every !== undefined && retry_for === undefined) errors.push(`box "${id}": retry_every needs retry_for (how long to keep trying)`)
  if (forMs !== undefined && everyMs !== undefined && everyMs > forMs) errors.push(`box "${id}": retry_every (${retry_every}) is longer than retry_for (${retry_for})`)
  const cfg = comp.config.safeParse(config)
  if (!cfg.success) errors.push(`box "${id}": config is wrong: ${cfg.error.issues.map((i) => `${i.path.join('.') || 'config'} ${i.message}`).join('; ')}`)
  return { errors, parsed: cfg.success ? cfg.data : undefined }
}

/** Checks per-box tuning values (a bundle's `nodeConfig`) against the workflow and the components, the way a run would use them. */
export function validateTuning(ir: WorkflowIR, registry: ComponentRegistry, nodeConfig: Record<string, Record<string, unknown>>): string[] {
  const errors: string[] = []
  for (const [id, values] of Object.entries(nodeConfig)) {
    const node = ir.nodes[id]
    if (!node) { errors.push(`tuning names a box that does not exist: "${id}"`); continue }
    const comp = registry.get(node.use)
    if (comp) errors.push(...checkBoxConfig(id, comp, { ...node.config, ...values }).errors)
  }
  return errors
}

function portsOf(comp: ComponentDef | undefined, config: unknown, given: Record<string, unknown>): string[] | undefined {
  if (!comp) return undefined
  if (comp.kind === 'for-each') return ['default', 'done']
  const p = componentPorts(comp, config, given)
  return p?.length ? p : ['default']
}

function reach(start: string, out: Map<string, Map<string, string>>, skip?: (from: string, port: string) => boolean): Set<string> {
  const seen = new Set<string>()
  const stack = [start]
  while (stack.length) {
    const n = stack.pop()!
    for (const [port, to] of out.get(n) ?? []) {
      if (skip?.(n, port)) continue
      if (!seen.has(to)) {
        seen.add(to)
        stack.push(to)
      }
    }
  }
  return seen
}

/** Checks a workflow against the component library. Returns every problem found, not only the first. */
export function analyzeWorkflow(ir: WorkflowIR, registry: ComponentRegistry): Analysis {
  const errors: string[] = []
  const warnings: string[] = []
  const missing: MissingBox[] = []
  const comps = new Map<string, ComponentDef | undefined>()
  const configs: Record<string, any> = {}

  for (const id of Object.keys(ir.nodes)) if ((RESERVED_NODE_IDS as readonly string[]).includes(id)) errors.push(`box id "${id}" is reserved (the run state uses that name); pick another`)
  for (const [id, node] of Object.entries(ir.nodes)) {
    const comp = registry.get(node.use)
    comps.set(id, comp)
    if (!comp) {
      missing.push({ nodeId: id, use: node.use })
      const why = registry.whyNot(node.use)
      if (why) errors.push(`box "${id}": ${why}`)
      continue
    }
    if (kindInfo(comp.kind).own && registry.owns(node.use)) errors.push(`box "${id}": "${node.use}" is of the kind "${comp.kind}", which only the platform's own boxes can be`)
    const checked = checkBoxConfig(id, comp, node.config)
    errors.push(...checked.errors)
    if (checked.parsed) configs[id] = checked.parsed
    if (node.use === FOR_EACH || comp.kind === 'for-each') {
      if (!node.over) errors.push(`box "${id}": a for-each box needs "over", the path to the list`)
    } else if (node.over) warnings.push(`box "${id}": "over" is only used by for-each boxes`)
  }
  for (const m of missing) warnings.push(`box "${m.nodeId}": component "${m.use}" does not exist yet (needs code)`)

  const triggers = Object.entries(ir.nodes).filter(([id, n]) => comps.get(id)?.kind === 'trigger' || n.use.startsWith('triggers/'))
  if (triggers.length !== 1) errors.push(`a workflow needs exactly one trigger box, found ${triggers.length}`)
  const triggerId = triggers[0]?.[0] ?? ''

  const out = new Map<string, Map<string, string>>()
  for (const e of ir.edges as EdgeIR[]) {
    if (!ir.nodes[e.from]) { errors.push(`edge ${e.from} -> ${e.to}: no box named "${e.from}"`); continue }
    if (!ir.nodes[e.to]) { errors.push(`edge ${e.from} -> ${e.to}: no box named "${e.to}"`); continue }
    const ports = portsOf(comps.get(e.from), configs[e.from] ?? ir.nodes[e.from].config, ir.nodes[e.from].in)
    if (ports && !ports.includes(e.port)) errors.push(`edge ${e.from}.${e.port} -> ${e.to}: "${e.from}" has no exit "${e.port}" (exits: ${ports.join(', ')})`)
    const m = out.get(e.from) ?? new Map()
    if (m.has(e.port)) errors.push(`box "${e.from}" exit "${e.port}" goes to two boxes; use a for-each to run things for many items`)
    m.set(e.port, e.to)
    out.set(e.from, m)
    if (e.to === triggerId) errors.push(`edge ${e.from} -> ${e.to}: nothing may lead into the trigger`)
  }

  for (const [id, comp] of comps) {
    if (!comp?.check || !configs[id] || registry.owns(comp.name)) continue
    for (const e of comp.check({ config: configs[id], in: ir.nodes[id].in, exits: [...(out.get(id)?.keys() ?? [])], nodes: ir.nodes })) errors.push(`box "${id}": ${e}`)
  }

  // Loops: a for-each body is everything reachable from its "default" exit.
  const loops = new Map<string, Set<string>>()
  const bodyOf = new Map<string, string>()
  for (const [id] of Object.entries(ir.nodes)) {
    const c = comps.get(id)
    if (!(c?.kind === 'for-each' || ir.nodes[id].use === FOR_EACH)) continue
    if (!out.get(id)?.has('default')) errors.push(`for-each "${id}": its "default" exit must lead to the first box of the loop body`)
    const body = reach(id, out, (from, port) => from === id && port === 'done')
    body.delete(id)
    const after = reach(id, out, (from, port) => !(from === id && port === 'done'))
    for (const b of body) if (after.has(b) && b !== id) errors.push(`for-each "${id}": box "${b}" is both in the loop body and after the loop`)
    for (const b of body) {
      if (bodyOf.has(b)) errors.push(`box "${b}" is inside two for-each loops (${bodyOf.get(b)} and ${id}); nesting is not supported yet`)
      bodyOf.set(b, id)
      if (comps.get(b)?.kind === 'for-each') errors.push(`for-each "${b}" inside for-each "${id}": nesting is not supported yet`)
    }
    loops.set(id, body)

    // Items run at once outside the graph's saved steps: a box in the body cannot pause the run, cannot be asked to
    // wait, and must be safe to run again if the worker dies half way.
    if ((configs[id]?.parallel ?? 1) > 1) {
      for (const b of body) {
        const comp = comps.get(b)
        const why = !comp ? undefined
          : kindInfo(comp.kind).pauses ? kindInfo(comp.kind).pauses
          : kindInfo(comp.kind).writes ? 'it writes to another system'
          : ir.nodes[b].config.retry_for !== undefined || configs[b]?.retry_for !== undefined ? 'retry_for puts the whole run to sleep'
          : reach(b, out, (from) => !body.has(from)).has(b) ? 'it is part of a cycle'
          : undefined
        if (why) errors.push(`for-each "${id}": "${b}" cannot run items at once because ${why}; take out "parallel" (or set it to 1)`)
      }
    }
  }

  if (triggerId) {
    const seen = reach(triggerId, out)
    for (const id of Object.keys(ir.nodes)) if (id !== triggerId && !seen.has(id)) warnings.push(`box "${id}" cannot be reached from the trigger`)
  }

  // Mapping type checks.
  const ancestors = (id: string) => {
    const set = new Set<string>()
    for (const other of Object.keys(ir.nodes)) if (other !== id && reach(other, out).has(id)) set.add(other)
    return set
  }
  const rootFor = (id: string): JSchema => {
    const nodesProps: Record<string, JSchema> = {}
    for (const [nid, c] of comps) {
      if (c?.kind === 'for-each') nodesProps[nid] = { type: 'object', properties: { items: { type: 'array', items: {} }, count: { type: 'integer' } }, required: ['items', 'count'] }
      else nodesProps[nid] = c ? toJson(c.outputs?.({ config: configs[nid] ?? ir.nodes[nid].config, in: ir.nodes[nid].in }) ?? c.output, 'output') : {}
    }
    const props: Record<string, JSchema> = {
      request: triggerId && comps.get(triggerId) ? toJson(comps.get(triggerId)!.input, 'output') : {},
      trigger: triggerId && comps.get(triggerId) ? toJson(comps.get(triggerId)!.output, 'output') : {},
      nodes: { type: 'object', properties: nodesProps, required: Object.keys(nodesProps) },
      run: { type: 'object', properties: { id: { type: 'string' }, tenantId: { type: 'string' }, customer: { type: 'string' } }, required: ['id', 'tenantId'] },
    }
    const loop = bodyOf.get(id)
    if (loop) {
      const overPath = ir.nodes[loop].over
      const overRoot: JSchema = { type: 'object', properties: { ...props }, required: Object.keys(props) }
      const t = overPath && isPath(overPath) ? typeAtPath(overRoot, splitPath(overPath)) : undefined
      props.item = t && !('error' in t) ? (t.schema.items ?? {}) : {}
      props.index = { type: 'integer' }
    }
    return { type: 'object', properties: props, required: Object.keys(props).filter((k) => k !== 'item' && k !== 'index' || loop) }
  }

  for (const [id, node] of Object.entries(ir.nodes)) {
    const comp = comps.get(id)
    const root = rootFor(id)
    const anc = ancestors(id)
    const checkPath = (p: string, label: string): { schema: JSchema; maybeMissing: boolean } | undefined => {
      const segs = splitPath(p)
      if (segs[0] === 'nodes' && segs[1]) {
        if (!ir.nodes[segs[1]]) { errors.push(`box "${id}", ${label}: "${p}" names a box that does not exist`); return undefined }
        if (!anc.has(segs[1]) && segs[1] !== id) warnings.push(`box "${id}", ${label}: "${segs[1]}" does not run before "${id}"`)
        if (loops.has(segs[1])) { /* results of a for-each live under items */ }
        if (bodyOf.get(segs[1]) && bodyOf.get(segs[1]) !== bodyOf.get(id)) errors.push(`box "${id}", ${label}: "${segs[1]}" is inside a for-each loop; read it from "$.nodes.${bodyOf.get(segs[1])}.items" after the loop`)
      }
      if ((segs[0] === 'item' || segs[0] === 'index') && !bodyOf.has(id)) { errors.push(`box "${id}", ${label}: "${p}" is only available inside a for-each loop`); return undefined }
      const t = typeAtPath(root, segs)
      if ('error' in t) { errors.push(`box "${id}", ${label}: "${p}": ${t.error}`); return undefined }
      return t
    }

    if (node.over) {
      if (!isPath(node.over)) errors.push(`box "${id}": over must be a path like "$.trigger.attachments"`)
      else {
        const t = checkPath(node.over, 'over')
        if (t && !(t.schema.type === 'array' || t.schema.items || Object.keys(t.schema).length === 0)) errors.push(`box "${id}": "${node.over}" is ${describe(t.schema)}, a for-each needs a list`)
      }
    }
    if (!comp || comp.kind === 'trigger' || comp.kind === 'for-each') continue
    const dst = toJson(comp.input, 'input')
    const dstProps: Record<string, JSchema> = dst.properties ?? {}
    for (const [field, source] of Object.entries(node.in)) {
      const want = dstProps[field]
      if (!want && dst.additionalProperties === false) { errors.push(`box "${id}": "${node.use}" does not take an input called "${field}"`); continue }
      let srcSchema: JSchema | undefined
      let maybeMissing = false
      const hidden = !isPath(source) && !isFirst(source) ? findPath(source) : undefined
      if (hidden) { errors.push(`box "${id}", input "${field}": a literal value contains a path ("${hidden}"), and paths are only read when they are the whole value; map each path to its own input field`); continue }
      if (isFirst(source)) {
        // first defined of several paths: each must fit, only the last one may not be missing
        for (const [i, alt] of source.first.entries()) {
          if (!isPath(alt)) { errors.push(`box "${id}", input "${field}": "first" takes paths`); continue }
          const t = checkPath(alt, `input "${field}"`)
          if (!t) continue
          if (want) {
            const reason = assignable(t.schema, want, field)
            if (reason) errors.push(`box "${id}", input "${field}": ${reason} (from ${alt})`)
          }
          if (i === source.first.length - 1 && t.maybeMissing && (dst.required ?? []).includes(field)) errors.push(`box "${id}", input "${field}": the last choice ${alt} may be missing, but "${node.use}" needs it`)
        }
        continue
      }
      if (isPath(source)) {
        const t = checkPath(source, `input "${field}"`)
        if (!t) continue
        srcSchema = t.schema
        maybeMissing = t.maybeMissing
      } else srcSchema = literalSchema(source)
      if (!want) continue
      const reason = assignable(srcSchema, want, field)
      if (reason) errors.push(`box "${id}", input "${field}": ${reason}${isPath(source) ? ` (from ${source})` : ''}`)
      else if (maybeMissing && (dst.required ?? []).includes(field)) errors.push(`box "${id}", input "${field}": ${source} may be missing, but "${node.use}" needs it`)
    }
    for (const req of (dst.required ?? []) as string[]) {
      if (!(req in node.in)) errors.push(`box "${id}": "${node.use}" needs input "${req}" but it is not mapped`)
    }
  }

  const ok = errors.length === 0
  const compiled: CompiledWorkflow | undefined = ok
    ? { ir, triggerId, out, loops, bodyOf, configs, missing, warnings }
    : undefined
  return { compiled, errors, warnings, missing }
}

/** Throws a CompileError listing every problem. Missing components are an error unless allowed. */
export function compileWorkflow(ir: WorkflowIR, registry: ComponentRegistry, opts: { allowMissing?: boolean } = {}): CompiledWorkflow {
  const a = analyzeWorkflow(ir, registry)
  const errors = [...a.errors]
  if (!opts.allowMissing) for (const m of a.missing) errors.push(`box "${m.nodeId}": component "${m.use}" does not exist`)
  if (errors.length || !a.compiled) throw new CompileError(errors, a.warnings)
  return a.compiled
}

export interface MissingContract {
  nodeId: string
  use: string
  label?: string
  /** What the box receives, field by field, with the type of the value that will arrive. */
  input: { field: string; from: string | null; schema: JSchema }[]
  /** What later boxes expect to read from this box's output. */
  output: { path: string; neededBy: string; schema: JSchema }[]
  config: Record<string, unknown>
}

/** For the builder: contract of every box whose component does not exist, worked out from the wiring. */
export function inferMissingContracts(ir: WorkflowIR, registry: ComponentRegistry): MissingContract[] {
  const a = analyzeWorkflow(ir, registry)
  const result: MissingContract[] = []
  const probe = analyzeWorkflowRoot(ir, registry)
  for (const m of a.missing) {
    const node = ir.nodes[m.nodeId]
    const input = Object.entries(node.in).map(([field, source]) => {
      let schema: JSchema = {}
      if (isPath(source)) {
        const t = typeAtPath(probe(m.nodeId), splitPath(source))
        if (!('error' in t)) schema = t.schema
      } else schema = literalSchema(source)
      return { field, from: isPath(source) ? source : null, schema }
    })
    const output: MissingContract['output'] = []
    for (const [otherId, other] of Object.entries(ir.nodes)) {
      const comp = registry.get(other.use)
      if (!comp) continue
      const dst = toJson(comp.input, 'input')
      for (const [field, source] of Object.entries(other.in)) {
        if (!isPath(source)) continue
        const segs = splitPath(source)
        if (segs[0] === 'nodes' && segs[1] === m.nodeId) {
          output.push({ path: segs.slice(2).join('.') || '(whole output)', neededBy: `${otherId}.${field}`, schema: dst.properties?.[field] ?? {} })
        }
      }
    }
    result.push({ nodeId: m.nodeId, use: m.use, label: node.label, input, output, config: node.config })
  }
  return result
}

function analyzeWorkflowRoot(ir: WorkflowIR, registry: ComponentRegistry): (id: string) => JSchema {
  return () => {
    const nodes: Record<string, JSchema> = {}
    let request: JSchema = {}
    let trigger: JSchema = {}
    for (const [id, n] of Object.entries(ir.nodes)) {
      const c = registry.get(n.use)
      nodes[id] = c ? toJson(c.outputs?.({ config: n.config, in: n.in }) ?? c.output, 'output') : {}
      if (c?.kind === 'trigger') {
        request = toJson(c.input, 'output')
        trigger = toJson(c.output, 'output')
      }
    }
    const props = { request, trigger, nodes: { type: 'object', properties: nodes }, run: { type: 'object', properties: { id: { type: 'string' } } }, item: {}, index: { type: 'integer' } }
    return { type: 'object', properties: props, required: ['request', 'trigger', 'nodes', 'run'] }
  }
}
