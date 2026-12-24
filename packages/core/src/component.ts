import type { z } from 'zod'

export interface KindInfo {
  /** Folder in `packages/components/src` where components of this kind live, and the first part of their name. */
  folder: string
  /** How often the harness runs a box of this kind before it gives up, unless its config says `tries`. */
  tries: number
  /** True when a box of this kind changes something outside. Policy rules apply to it and replay never lets it write. */
  writes: boolean
}

/**
 * Every kind of box, in one place. Adding a kind is adding a line here: the harness (retries, policy, replay
 * stand-ins), the builder (expected folder) and the layer lint (one component per file) all read this table.
 * Kinds that change how the graph is built (`trigger`, `for-each`) also need runtime changes; the others do not.
 */
export const KIND_INFO = {
  trigger: { folder: 'triggers', tries: 1, writes: false },
  agent: { folder: 'agents', tries: 2, writes: false },
  /** An agent that works for a long time: plan, progress log, checkpoints (see packages/components/src/long-run). */
  'long-agent': { folder: 'agents', tries: 1, writes: false },
  route: { folder: 'routes', tries: 1, writes: false },
  decision: { folder: 'decisions', tries: 1, writes: false },
  'for-each': { folder: 'flow', tries: 1, writes: false },
  code: { folder: 'code', tries: 1, writes: false },
  review: { folder: 'reviews', tries: 1, writes: false },
  action: { folder: 'actions', tries: 1, writes: true },
} as const satisfies Record<string, KindInfo>

export type ComponentKind = keyof typeof KIND_INFO
export const COMPONENT_KINDS = Object.keys(KIND_INFO) as ComponentKind[]
/** Folders of `packages/components/src` that hold one file per component or tool. `tools/` holds callable tools, not boxes. */
export const COMPONENT_FOLDERS: string[] = [...new Set(Object.values(KIND_INFO).map((k) => k.folder)), 'tools']
export function kindInfo(kind: ComponentKind): KindInfo {
  return KIND_INFO[kind]
}

/** A component that wants to leave through a named exit returns this. */
export interface PortResult<O> {
  $port: string
  output: O
}
export function exit<O>(port: string, output: O): PortResult<O> {
  return { $port: port, output }
}
export function isPortResult(v: unknown): v is PortResult<unknown> {
  return !!v && typeof v === 'object' && '$port' in (v as object) && 'output' in (v as object)
}

/**
 * Settings every box understands, whether or not its component lists them in `config`:
 * `tries` (how often the harness runs the box before it gives up), `timeout` (seconds per try),
 * `on_fail` (`stop` the run, or `skip` the box), `retry_for` (after its tries fail, keep trying for this long,
 * e.g. `10m`, for a system that is down for a while) and `retry_every` (how long to wait between those rounds).
 * The harness reads them; the compiler checks them.
 */
export const HARNESS_SETTINGS = ['tries', 'timeout', 'on_fail', 'retry_for', 'retry_every'] as const

/** The longest `retry_for`: a run does not wait on one box for more than a week. */
export const MAX_RETRY_MS = 7 * 24 * 3600_000

/**
 * A duration as written in a workflow: a number of seconds, or a number with s, m, h or d (`30s`, `10m`, `2h`, `1d`).
 * Returns milliseconds, or undefined when the value is not a duration.
 */
export function parseDuration(v: unknown): number | undefined {
  if (typeof v === 'number') return Number.isFinite(v) && v > 0 ? v * 1000 : undefined
  if (typeof v !== 'string') return undefined
  const m = /^\s*(\d+(?:\.\d+)?)\s*(s|m|h|d)?\s*$/.exec(v)
  if (!m) return undefined
  const n = Number(m[1]) * { s: 1000, m: 60_000, h: 3600_000, d: 86_400_000 }[(m[2] ?? 's') as 's' | 'm' | 'h' | 'd']
  return n > 0 ? n : undefined
}

/** Names a box id may not use: they are channels of the run state (see runtime/src/graph.ts) or LangGraph's own. */
export const RESERVED_NODE_IDS = ['request', 'trigger', 'run', 'nodes', 'ports', 'visits', 'each', 'item', 'index', '__start__', '__end__'] as const

export interface ComponentDef<C = any, I = any, O = any, Ctx = any> {
  kind: ComponentKind
  /** Library id such as `agents/read-order`. */
  name: string
  description?: string
  config: z.ZodType<C>
  input: z.ZodType<I>
  output: z.ZodType<O>
  /** Named exits for route, decision and review. Others have one exit, `default`. */
  ports?: string[] | ((config: C) => string[])
  /** Prompt keys this component asks for; the text comes from the prompt store. */
  prompts?: string[]
  tools?: string[]
  /**
   * Connection names the box may open. `config.<key>` means "whatever name the box's config has under <key>",
   * `*` means any. Anything else is refused at run time.
   */
  connections?: string[]
  /** A stand-in for a box that runs in its own process: its input, answer and exit shapes are checked there. */
  isolated?: boolean
  /** `started` is given to such a stand-in only: it calls it once it has its process, and the try's time starts there. */
  run(args: { input: I; config: C; ctx: Ctx; started?: () => void }): Promise<O | PortResult<O>>
}

export function defineComponent<C, I, O, Ctx = any>(def: ComponentDef<C, I, O, Ctx>): ComponentDef<C, I, O, Ctx> {
  if (!/^[a-z]+(-[a-z]+)*\/[a-z0-9]+(-[a-z0-9]+)*$/.test(def.name)) {
    throw new Error(`component name must look like "agents/read-order", got "${def.name}"`)
  }
  return def
}

export class ComponentRegistry {
  private map = new Map<string, ComponentDef>()
  private workspaces = new Map<string, { own: Map<string, ComponentDef>; refused: Map<string, Refused> }>()
  register(def: ComponentDef): this {
    if (this.map.has(def.name)) throw new Error(`component already registered: ${def.name}`)
    this.map.set(def.name, def)
    return this
  }
  /** Removes a component (a client project's own box, when the project is closed). */
  unregister(name: string): boolean {
    return this.map.delete(name)
  }
  get(name: string): ComponentDef | undefined {
    return this.map.get(name)
  }
  has(name: string): boolean {
    return this.map.has(name)
  }
  list(): ComponentDef[] {
    return [...this.map.values()]
  }
  /** Adds a box, replacing an older one of the same name. */
  put(def: ComponentDef): void {
    this.map.set(def.name, def)
  }
  /** What one workspace sees: the boxes of its own client folders first, then the shared library. */
  scoped(workspace: string): ComponentRegistry {
    let ws = this.workspaces.get(workspace)
    if (!ws) this.workspaces.set(workspace, (ws = { own: new Map(), refused: new Map() }))
    return new WorkspaceRegistry(this, ws.own, ws.refused)
  }
  /** Forgets every workspace's own boxes (the project they came from is closed). */
  clearWorkspaces(): void {
    for (const { own, refused } of this.workspaces.values()) {
      own.clear()
      refused.clear()
    }
  }
  /** Says that a box of a client's folder could not be used, so no other box of that name is used in its place. */
  refuse(_name: string, _why: string, _client: string): void {}
  /** Why there is no box of this name, when a client's folder has one that was refused. */
  whyNot(_name: string): string | undefined {
    return undefined
  }
  /** Before a client's folder (or every folder) is loaded again. */
  forgetRefused(_client?: string): void {}
  /** Whether the box of this name is the workspace's own, not one of the shared library. */
  owns(_name: string): boolean {
    return false
  }
}

interface Refused {
  why: string
  client: string
}

/** The shared library seen by one workspace. What it registers is that workspace's alone. */
class WorkspaceRegistry extends ComponentRegistry {
  constructor(private shared: ComponentRegistry, private own: Map<string, ComponentDef>, private refused: Map<string, Refused>) {
    super()
  }
  override register(def: ComponentDef): this {
    if (this.has(def.name)) throw new Error(`component already registered: ${def.name}`)
    this.put(def)
    return this
  }
  override put(def: ComponentDef): void {
    // a box of the library means the same thing in every workspace
    if (this.shared.has(def.name)) throw new Error(`"${def.name}" is a box of the platform's own library. Give the client's box another name.`)
    this.own.set(def.name, def)
  }
  override unregister(name: string): boolean {
    this.refused.delete(name)
    return this.own.delete(name)
  }
  override get(name: string): ComponentDef | undefined {
    return this.own.get(name) ?? (this.refused.has(name) ? undefined : this.shared.get(name))
  }
  override refuse(name: string, why: string, client: string): void {
    this.refused.set(name, { why, client })
  }
  override whyNot(name: string): string | undefined {
    return this.own.has(name) ? undefined : this.refused.get(name)?.why
  }
  override forgetRefused(client?: string): void {
    for (const [name, r] of this.refused) if (!client || r.client === client) this.refused.delete(name)
  }
  override owns(name: string): boolean {
    return this.own.has(name)
  }
  override has(name: string): boolean {
    return !!this.get(name)
  }
  override list(): ComponentDef[] {
    return [...this.shared.list().filter((d) => !this.own.has(d.name) && !this.refused.has(d.name)), ...this.own.values()]
  }
  override scoped(workspace: string): ComponentRegistry {
    return this.shared.scoped(workspace)
  }
}

/** The exits a box can leave through. `default` for boxes with one exit. */
export function portsOf(def: ComponentDef, config: unknown): string[] | undefined {
  const p = def.ports
  if (!p) return undefined
  return typeof p === 'function' ? p(config) : p
}
