import { AsyncLocalStorage } from 'node:async_hooks'
import { createHash } from 'node:crypto'
import { appendFileSync, existsSync, mkdirSync, readFileSync, readdirSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { loadClientComponents, type LoadReport, openProject, createProject, projectKey, projectSlug, readProject, type NewProjectOptions, type ProjectMeta, type ProjectRegistry, type SdkSources } from '@ap/builder'
import type { ComponentRegistry } from '@ap/core'

/** Raised when a route needs a project folder and none is open. The routes turn it into a plain 409. */
export class NoProjectError extends Error {
  constructor() {
    super('Open or create a project first. The Projects screen is the first one in the desktop app.')
    this.name = 'NoProjectError'
  }
}

const FIRST_PROJECT = 'My workspace'

export interface ProjectView {
  root: string
  name: string
  key: string
  meta: ProjectMeta
}

export interface ProjectManagerOptions {
  /** Desktop projects mode. When false, the project root is fixed (the repository, for `pnpm start`) and cannot be changed. */
  enabled: boolean
  /** The fixed clients folder when not enabled. */
  fixedClientsDir: string
  /** The app's data folder. Per project state goes under `projects/<key>/`. */
  dataDir: string
  registry: ProjectRegistry
  sdk: SdkSources
  components: ComponentRegistry
  /** Told what each load of client boxes gave, so a box that did not load is not silently missing. */
  onLoaded?: (report: LoadReport) => void
  /** Environment for git and gh (tests point it at a clean config). */
  gitEnv?: NodeJS.ProcessEnv
}

/**
 * The single place that says which folder the console reads and writes. In `pnpm start` it is the repository's own
 * `clients/` folder, as before. In the desktop app it is `<project>/clients/` of the project the owner opened, and
 * everything the app keeps for that project (interviews, working copies of builds, run index) lives under
 * `<data>/projects/<key>/`, never inside the project folder.
 */
export class ProjectManager {
  /** The project that is open now. Everything that serves a request reads `view` instead. */
  private cur: ProjectView | undefined
  private request = new AsyncLocalStorage<{ view: ProjectView | undefined }>()
  constructor(private o: ProjectManagerOptions) {}

  /**
   * Runs one request with the project that is open when it starts. An AI can answer for minutes, and the owner may open
   * another project meanwhile: what the request reads and saves stays in its own project. A request that opens or closes
   * a project goes on with that one.
   */
  during<R>(work: () => R): R {
    return this.request.run({ view: this.cur }, work)
  }
  private get view(): ProjectView | undefined {
    const r = this.request.getStore()
    return r ? r.view : this.cur
  }

  get enabled() {
    return this.o.enabled
  }
  get registry() {
    return this.o.registry
  }
  get gitEnv() {
    return this.o.gitEnv
  }
  get sdk() {
    return this.o.sdk
  }
  get current(): ProjectView | undefined {
    return this.view
  }
  root(): string | undefined {
    return this.o.enabled ? this.view?.root : undefined
  }
  /** `<project>/clients`, or the fixed clients folder when projects are off. */
  clientsDir(): string {
    if (!this.o.enabled) return this.o.fixedClientsDir
    if (!this.view) throw new NoProjectError()
    return join(this.view.root, 'clients')
  }
  /** The app's per project folder. Without projects it is the data folder itself, so nothing moves for `pnpm start`. */
  dataDir(): string {
    if (!this.o.enabled) return this.o.dataDir
    if (!this.view) throw new NoProjectError()
    return join(this.o.dataDir, 'projects', this.view.key)
  }
  /** A tag for runs, deployments and builds made from this project. */
  tag(): string | undefined {
    return this.view?.key
  }
  /**
   * Names the project by what is committed in it, so it stays the same when the folder is moved, renamed or cloned
   * (`tag()` follows the path). A marker written by hand without a creation time falls back to the tag.
   */
  identity(): string | undefined {
    const made = this.view?.meta.createdAt
    return made ? createHash('sha256').update(made).digest('hex').slice(0, 16) : this.tag()
  }

  /** Brings the remembered project back at start, if its folder is still there. */
  async restore() {
    if (!this.o.enabled) return
    const root = this.o.registry.current()
    if (!root) return
    try {
      await this.open(root)
    } catch {
      this.o.registry.clearCurrent()
    }
  }

  /**
   * The desktop app starts with a project open, so every screen works at once: the last one used, else a first one called
   * "My workspace". Without git, or before git knows who the owner is, it stays closed and Projects asks for what is missing.
   */
  async openAny(location: string) {
    if (!this.o.enabled || this.cur) return
    for (const p of this.o.registry.recent()) {
      try {
        return void (await this.open(p.root))
      } catch {
        /* the next one */
      }
    }
    const root = join(location, projectSlug(FIRST_PROJECT))
    try {
      if (readProject(root)) await this.open(root)
      else await this.create({ name: FIRST_PROJECT, location, identity: {} })
    } catch {
      /* Projects says what is missing */
    }
  }

  async open(root: string): Promise<ProjectView> {
    if (!this.o.enabled) throw new Error('Projects are only available in the desktop app.')
    const o = await openProject(root, { sdk: this.o.sdk, env: this.o.gitEnv })
    this.switchTo({ root: o.root, name: o.meta.name, key: projectKey(o.root), meta: o.meta })
    this.o.registry.remember(o.root, o.meta.name)
    await this.loadComponents()
    return this.cur!
  }

  async create(opts: Omit<NewProjectOptions, 'sdk' | 'env'>): Promise<ProjectView> {
    if (!this.o.enabled) throw new Error('Projects are only available in the desktop app.')
    const made = await createProject({ ...opts, sdk: this.o.sdk, env: this.o.gitEnv })
    return this.open(made.root)
  }

  close() {
    this.switchTo(undefined)
    this.o.registry.clearCurrent()
  }

  private switchTo(next: ProjectView | undefined) {
    this.o.components.clearWorkspaces() // the ones of the project that was open; the library stays
    this.cur = next
    const request = this.request.getStore()
    if (request) request.view = next
    if (next) mkdirSync(join(this.o.dataDir, 'projects', next.key), { recursive: true })
  }

  /** What a deployment of this client folder keeps to find its own components again. */
  codeRef(workspace: string, client: string): string {
    return `${this.tag() ? `projects/${this.tag()}/` : ''}clients/${workspace}/${client}`
  }
  /** The components a client folder may use: its own, then its workspace's, then the library. */
  componentsOf(workspace: string, client: string): ComponentRegistry {
    return this.o.components.scoped(workspace, this.codeRef(workspace, client))
  }
  /** Loads the components built in a workspace's client folders, or in `only` one of them. */
  async loadWorkspace(workspace: string, only?: string): Promise<LoadReport> {
    // the owner opened another project: the boxes of this one are loaded again when it is opened again
    if (this.view?.key !== this.cur?.key) return { loaded: [], failed: [] }
    const report = await loadClientComponents(join(this.clientsDir(), workspace), this.o.components.scoped(workspace), only, (client) => this.o.components.folder(workspace, this.codeRef(workspace, client)))
    this.o.onLoaded?.(report)
    return report
  }
  /** Loads the components of every workspace folder (`clients/<workspace>/<name>/components/...`). */
  async loadComponents() {
    const clients = this.clientsDir()
    if (!existsSync(clients)) return
    for (const ws of readdirSync(clients, { withFileTypes: true }).filter((d) => d.isDirectory())) await this.loadWorkspace(ws.name)
  }

  /** Reads the project marker of a folder without opening it (the picker shows the name). */
  inspect(root: string): { isProject: boolean; name?: string } {
    const m = readProject(resolve(root))
    return m ? { isProject: true, name: m.name } : { isProject: false }
  }

  // ---- the run index: which deployments and runs came from this project ----

  private runsFile() {
    return join(this.dataDir(), 'runs.jsonl')
  }
  recordRun(entry: { kind: 'deploy' | 'run'; client: string; workspace: string; workflow: string; bundleId?: string; runId?: string }) {
    if (!this.o.enabled || !this.view) return
    appendFileSync(this.runsFile(), JSON.stringify({ at: new Date().toISOString(), ...entry }) + String.fromCharCode(10))
  }
  runs(limit = 50) {
    if (!this.o.enabled || !this.view || !existsSync(this.runsFile())) return []
    return readFileSync(this.runsFile(), 'utf8').split(String.fromCharCode(10)).filter(Boolean).map((l) => JSON.parse(l)).slice(-limit).reverse()
  }
}
