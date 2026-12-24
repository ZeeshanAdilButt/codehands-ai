import type { z } from 'zod'

export interface KindInfo {
  /** Folder in `packages/components/src` where components of this kind live, and the first part of their name. */
  folder: string
  /** How often the harness runs a box of this kind before it gives up, unless its config says `tries`. */
  tries: number
  /** True when a box of this kind changes something outside. Policy rules apply to it and replay never lets it write. */
  writes: boolean
  /** Why a box of this kind can let go of the worker and wait, for hours or weeks. It cannot stand where items run at once. */
  pauses?: string
  /** Only the platform's own library may have boxes of this kind: they get more than a client's box does. */
  own?: boolean
}

/**
 * Every kind of box, in one place. Adding a kind is adding a line here: the harness (retries, policy, replay
 * stand-ins), the builder (expected folder) and the layer lint (one component per file) all read this table.
 * Kinds that change how the graph is built (`trigger`, `for-each`) also need runtime changes; the others do not.
 * The first kind of a folder is the one a box that does not exist yet is taken for.
 */
export const KIND_INFO = {
  trigger: { folder: 'triggers', tries: 1, writes: false },
  agent: { folder: 'agents', tries: 2, writes: false },
  /** An agent that works for a long time: plan, progress log, checkpoints (see packages/components/src/long-run). */
  'long-agent': { folder: 'agents', tries: 1, writes: false, pauses: 'it can wait for a person' },
  route: { folder: 'routes', tries: 1, writes: false },
  decision: { folder: 'decisions', tries: 1, writes: false },
  'for-each': { folder: 'flow', tries: 1, writes: false },
  /** Lets go of the run until a time, a message or another run (packages/ports/src/waits.ts). */
  wait: { folder: 'flow', tries: 1, writes: false, pauses: 'it waits', own: true },
  code: { folder: 'code', tries: 1, writes: false },
  review: { folder: 'reviews', tries: 1, writes: false, pauses: 'it can wait for a person' },
  action: { folder: 'actions', tries: 1, writes: true },
} as const satisfies Record<string, KindInfo>

export type ComponentKind = keyof typeof KIND_INFO
export const COMPONENT_KINDS = Object.keys(KIND_INFO) as ComponentKind[]
/** Folders of `packages/components/src` that hold one file per component or tool. `tools/` holds callable tools, not boxes. */
export const COMPONENT_FOLDERS: string[] = [...new Set(Object.values(KIND_INFO).map((k) => k.folder)), 'tools']
export function kindInfo(kind: ComponentKind): KindInfo {
  return KIND_INFO[kind]
}

/** The kind of box each folder is for: the first one listed. */
export const KIND_OF_FOLDER: Record<string, ComponentKind> = Object.fromEntries(COMPONENT_KINDS.map((k) => [KIND_INFO[k].folder, k] as const).reverse())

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
  /** What the box gives in one workflow, when that depends on how it is used there. The compiler checks later boxes against it. */
  outputs?(box: { config: C; in: Record<string, unknown> }): z.ZodType | undefined
  /** Named exits for route, decision and review. Others have one exit, `default`. `given` is the box's `in` in the workflow. */
  ports?: string[] | ((config: C, given: Record<string, unknown>) => string[])
  /** Prompt keys this component asks for; the text comes from the prompt store. */
  prompts?: string[]
  tools?: string[]
  /**
   * Connection names the box may open. `config.<key>` means "whatever name the box's config has under <key>",
   * `*` means any. Anything else is refused at run time.
   */
  connections?: string[]
  /** What is wrong with how a workflow uses this box, beyond what its schemas can say. Only asked of the library's own boxes. */
  check?(box: { config: C; in: Record<string, unknown>; exits: string[]; nodes: Record<string, { use: string; in: Record<string, unknown> }> }): string[]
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

interface Refused {
  why: string
  client: string
}
/** The boxes of one place a workspace has them in, and the ones there that could not be used. */
interface Place {
  own: Map<string, ComponentDef>
  refused: Map<string, Refused>
}
const place = (): Place => ({ own: new Map(), refused: new Map() })

export class ComponentRegistry {
  private map = new Map<string, ComponentDef>()
  private workspaces = new Map<string, { all: Place; folders: Map<string, Place> }>()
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
  private workspace(name: string) {
    let ws = this.workspaces.get(name)
    if (!ws) this.workspaces.set(name, (ws = { all: place(), folders: new Map() }))
    return ws
  }
  /**
   * What one workspace sees: the boxes of its own client folders first, then the shared library. With the `ref` of a
   * folder that was loaded, that folder's boxes come before those of the workspace's other folders, so two workflows of
   * a workspace can have different code under one name. A `ref` is only looked up inside the workspace.
   */
  scoped(workspace: string, ref?: string | null): ComponentRegistry {
    return ref && this.hasFolder(workspace, ref) ? this.folder(workspace, ref) : new OwnRegistry(this, [this.workspace(workspace).all])
  }
  /** Where the boxes of one client folder are put when it is loaded. The whole workspace sees them too. */
  folder(workspace: string, ref: string): ComponentRegistry {
    const ws = this.workspace(workspace)
    let own = ws.folders.get(ref)
    if (!own) ws.folders.set(ref, (own = place()))
    return new OwnRegistry(this, [own, ws.all])
  }
  /** Whether a client folder of this workspace has been loaded, with or without boxes of its own. */
  hasFolder(workspace: string, ref: string): boolean {
    return !!this.workspaces.get(workspace)?.folders.has(ref)
  }
  /** The library with boxes that nothing else sees: the ones a deployment carries. */
  with(defs: ComponentDef[]): ComponentRegistry {
    const r = new OwnRegistry(this, [place()])
    for (const d of defs) r.put(d)
    return r
  }
  /** Forgets every workspace's own boxes (the project they came from is closed). */
  clearWorkspaces(): void {
    for (const { all, folders } of this.workspaces.values()) {
      for (const p of [all, ...folders.values()]) {
        p.own.clear()
        p.refused.clear()
      }
      folders.clear()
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

/** The shared library seen from somewhere with boxes of its own. The nearest place wins, and what is added is added to all of them. */
class OwnRegistry extends ComponentRegistry {
  constructor(private shared: ComponentRegistry, private places: Place[]) {
    super()
  }
  /** The nearest place that says anything about this name: a box there, or that there is one which was refused. */
  private at(name: string): Place | undefined {
    return this.places.find((p) => p.own.has(name) || p.refused.has(name))
  }
  override register(def: ComponentDef): this {
    if (this.has(def.name)) throw new Error(`component already registered: ${def.name}`)
    this.put(def)
    return this
  }
  override put(def: ComponentDef): void {
    // a box of the library means the same thing in every workspace
    if (this.shared.has(def.name)) throw new Error(`"${def.name}" is a box of the platform's own library. Give the client's box another name.`)
    for (const p of this.places) p.own.set(def.name, def)
  }
  override unregister(name: string): boolean {
    let had = false
    for (const p of this.places) {
      p.refused.delete(name)
      had = p.own.delete(name) || had
    }
    return had
  }
  override get(name: string): ComponentDef | undefined {
    const p = this.at(name)
    return p ? p.own.get(name) : this.shared.get(name)
  }
  override refuse(name: string, why: string, client: string): void {
    for (const p of this.places) p.refused.set(name, { why, client })
  }
  override whyNot(name: string): string | undefined {
    const p = this.at(name)
    return p?.own.has(name) ? undefined : p?.refused.get(name)?.why
  }
  override forgetRefused(client?: string): void {
    for (const { refused } of this.places) for (const [name, r] of refused) if (!client || r.client === client) refused.delete(name)
  }
  override owns(name: string): boolean {
    return !!this.at(name)?.own.has(name)
  }
  override has(name: string): boolean {
    return !!this.get(name)
  }
  override list(): ComponentDef[] {
    const own = new Set(this.places.flatMap((p) => [...p.own.keys()]).filter((name) => this.owns(name)))
    return [...this.shared.list().filter((d) => !this.at(d.name)), ...[...own].map((name) => this.get(name)!)]
  }
  override scoped(workspace: string, ref?: string | null): ComponentRegistry {
    return this.shared.scoped(workspace, ref)
  }
  override folder(workspace: string, ref: string): ComponentRegistry {
    return this.shared.folder(workspace, ref)
  }
  override hasFolder(workspace: string, ref: string): boolean {
    return this.shared.hasFolder(workspace, ref)
  }
}

/** The exits a box can leave through. `default` for boxes with one exit. */
export function portsOf(def: ComponentDef, config: unknown, given: Record<string, unknown> = {}): string[] | undefined {
  const p = def.ports
  if (!p) return undefined
  return typeof p === 'function' ? p(config, given) : p
}
