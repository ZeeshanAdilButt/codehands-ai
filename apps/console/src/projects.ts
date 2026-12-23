import { createHash } from 'node:crypto'
import { appendFileSync, existsSync, mkdirSync, readFileSync, readdirSync, statSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { loadClientComponents, openProject, createProject, projectKey, readProject, type NewProjectOptions, type ProjectMeta, type ProjectRegistry, type SdkSources } from '@ap/builder'
import type { ComponentRegistry } from '@ap/core'

/** Raised when a route needs a project folder and none is open. The routes turn it into a plain 409. */
export class NoProjectError extends Error {
  constructor() {
    super('Open or create a project first. The Projects screen is the first one in the desktop app.')
    this.name = 'NoProjectError'
  }
}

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
  /** Environment for git and gh (tests point it at a clean config). */
  gitEnv?: NodeJS.ProcessEnv
  /** Names of the components the platform ships, which are never unloaded. */
  baseNames: Set<string>
}

/**
 * The single place that says which folder the console reads and writes. In `pnpm start` it is the repository's own
 * `clients/` folder, as before. In the desktop app it is `<project>/clients/` of the project the owner opened, and
 * everything the app keeps for that project (interviews, working copies of builds, run index) lives under
 * `<data>/projects/<key>/`, never inside the project folder.
 */
export class ProjectManager {
  private cur: ProjectView | undefined
  constructor(private o: ProjectManagerOptions) {}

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
    return this.cur
  }
  root(): string | undefined {
    return this.o.enabled ? this.cur?.root : undefined
  }
  /** `<project>/clients`, or the fixed clients folder when projects are off. */
  clientsDir(): string {
    if (!this.o.enabled) return this.o.fixedClientsDir
    if (!this.cur) throw new NoProjectError()
    return join(this.cur.root, 'clients')
  }
  /** The app's per project folder. Without projects it is the data folder itself, so nothing moves for `pnpm start`. */
  dataDir(): string {
    if (!this.o.enabled) return this.o.dataDir
    if (!this.cur) throw new NoProjectError()
    return join(this.o.dataDir, 'projects', this.cur.key)
  }
  /** A tag for runs, deployments and builds made from this project. */
  tag(): string | undefined {
    return this.cur?.key
  }
  /**
   * Names the project by what is committed in it, so it stays the same when the folder is moved, renamed or cloned
   * (`tag()` follows the path). A marker written by hand without a creation time falls back to the tag.
   */
  identity(): string | undefined {
    const made = this.cur?.meta.createdAt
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
    this.unloadComponents()
    this.cur = next
    if (next) mkdirSync(join(this.o.dataDir, 'projects', next.key), { recursive: true })
  }

  /** Components that belong to the open project: `clients/<ws>/<name>/components/<folder>/<box>`. */
  private projectComponentNames(): string[] {
    const out: string[] = []
    if (!this.cur) return out
    const clients = join(this.cur.root, 'clients')
    if (!existsSync(clients)) return out
    for (const ws of readdirSync(clients)) {
      const wsDir = join(clients, ws)
      if (!statSync(wsDir).isDirectory()) continue
      for (const name of readdirSync(wsDir)) {
        const base = join(wsDir, name, 'components')
        if (!existsSync(base)) continue
        for (const folder of readdirSync(base)) {
          const fd = join(base, folder)
          if (!statSync(fd).isDirectory()) continue
          for (const box of readdirSync(fd)) if (existsSync(join(fd, box, 'component.ts'))) out.push(`${folder}/${box}`)
        }
      }
    }
    return out
  }
  private unloadComponents() {
    for (const n of this.projectComponentNames()) if (!this.o.baseNames.has(n)) this.o.components.unregister(n)
  }
  /** Loads the project's own components of every workspace folder (`clients/<workspace>/<name>/components/...`). */
  async loadComponents() {
    const clients = this.clientsDir()
    if (!existsSync(clients)) return
    for (const ws of readdirSync(clients, { withFileTypes: true }).filter((d) => d.isDirectory())) await loadClientComponents(join(clients, ws.name), this.o.components)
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
    if (!this.o.enabled || !this.cur) return
    appendFileSync(this.runsFile(), JSON.stringify({ at: new Date().toISOString(), ...entry }) + String.fromCharCode(10))
  }
  runs(limit = 50) {
    if (!this.o.enabled || !this.cur || !existsSync(this.runsFile())) return []
    return readFileSync(this.runsFile(), 'utf8').split(String.fromCharCode(10)).filter(Boolean).map((l) => JSON.parse(l)).slice(-limit).reverse()
  }
}
