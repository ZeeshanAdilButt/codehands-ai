import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { bundleCodeHash, type BundleCode, type ComponentRegistry, type WorkflowIR } from '@ap/core'
import { BoxFault, isolatedCode, limitsFrom, type CodeLoader } from '@ap/builder'
import { FatalError } from '@ap/runtime'

interface Deployment {
  ir: WorkflowIR
  codeRef?: string | null
  code?: BundleCode | null
  codeHash?: string | null
}

/** Loaded deployments kept in memory. Each box holds its whole bundle, so not every one a server ever ran stays. */
const KEPT = 100
const CLIENT_FOLDER = /(?:^|\/)(clients\/[^/]+\/[^/]+)$/

/**
 * The components a deployment runs with: the code stored in it, over the library, each box in a process of its own.
 * Never what a client folder holds now. The one exception is a server that mounts client folders (AP_CLIENTS_DIR): a
 * deployment made before code was stored runs from its folder there, as it did.
 */
export class DeployedComponents {
  private loaded = new Map<string, Promise<ComponentRegistry>>()
  private temp: string | undefined
  private folders = false
  private loader: CodeLoader | undefined
  constructor(private registry: ComponentRegistry, private env: NodeJS.ProcessEnv, loader?: CodeLoader) {
    this.loader = loader
  }

  /** Says that the folders in the registry are a server's mounted ones, which change only when the server is set up again. */
  useMountedFolders() {
    this.folders = true
  }

  /** What an older deployment, which holds no code, may use: its own folder, if that is mounted here. */
  private fromFolder(tenantId: string, b: Deployment): ComponentRegistry | undefined {
    // the console adds the project it was made in to the front, which a server does not know
    const folder = CLIENT_FOLDER.exec(b.codeRef ?? '')?.[1]
    if (!folder) return this.registry.scoped(tenantId)
    return this.folders && this.registry.hasFolder(tenantId, folder) ? this.registry.scoped(tenantId, folder) : undefined
  }

  /** Why a deployment made before code was stored cannot run, or undefined. */
  missingCode(tenantId: string, b: Deployment): string | undefined {
    if (b.code || this.fromFolder(tenantId, b)) return undefined
    const uses = [...new Set(Object.values(b.ir.nodes).map((n) => n.use))].filter((u) => !this.registry.has(u))
    return uses.length ? `This deployment does not hold the code of ${uses.join(', ')}. Deploy this workflow again.` : undefined
  }

  /** To run or check it. Code is loaded once per workspace and content, so a prompt change does not load it again. */
  async for(tenantId: string, b: Deployment): Promise<ComponentRegistry> {
    if (!b.code) {
      const missing = this.missingCode(tenantId, b)
      if (missing) throw new FatalError(missing, 'code_missing')
      return this.fromFolder(tenantId, b) ?? this.registry
    }
    this.checkHash(b)
    const key = `${tenantId}|${b.codeHash}`
    let r = this.loaded.get(key)
    if (r) this.loaded.delete(key) // the one used longest ago goes first
    else {
      r = this.load(tenantId, b.code)
      r.catch(() => this.loaded.delete(key))
    }
    this.loaded.set(key, r)
    if (this.loaded.size > KEPT) this.loaded.delete(this.loaded.keys().next().value!)
    return r
  }

  /** Whether stored code can be put together from its own files and the platform alone. Runs nothing of it. */
  async check(code: BundleCode): Promise<void> {
    this.mayUse(code)
    await this.codeLoader().check(code)
  }

  /** To draw it on a screen: an older deployment, or code that does not load, shows what its folder has now. */
  async show(tenantId: string, b: Deployment): Promise<ComponentRegistry> {
    if (b.code) {
      try {
        return await this.for(tenantId, b)
      } catch {
        /* the run says what is wrong; the picture is still useful */
      }
    }
    return this.fromFolder(tenantId, b) ?? this.registry.scoped(tenantId, b.codeRef)
  }

  close() {
    this.loaded.clear()
    if (this.temp) rmSync(this.temp, { recursive: true, force: true })
    this.temp = undefined
  }

  private checkHash(b: Deployment) {
    if (bundleCodeHash(b.code!) !== b.codeHash) throw new FatalError('The code stored in this deployment does not match its hash, so it was not run. Deploy this workflow again.', 'code_changed')
  }

  /** A box of the library means the same thing in every deployment, so stored code may not stand in for one. */
  private mayUse(code: BundleCode) {
    const taken = Object.keys(code.components).filter((u) => this.registry.has(u))
    if (taken.length) throw new Error(`${taken.join(', ')}: a box of the platform's own library has this name. Give the client's box another name.`)
  }

  private codeLoader(): CodeLoader {
    if (this.loader) return this.loader
    // in a process of its own unless the caller said otherwise; there is no setting that changes this here
    const repoRoot = fileURLToPath(new URL('../../../', import.meta.url))
    this.temp = mkdtempSync(join(tmpdir(), 'ap-code-'))
    return (this.loader = isolatedCode({ repoRoot, zodDir: join(repoRoot, 'node_modules', 'zod'), cacheDir: this.temp, limits: limitsFrom(this.env) }))
  }

  private async load(tenantId: string, code: BundleCode) {
    try {
      this.mayUse(code)
      return this.registry.with(await this.codeLoader().load(code, tenantId))
    } catch (e) {
      // about the process, not the code (a busy machine, a server that stops): the queue tries the run again
      if (e instanceof BoxFault) throw e
      throw new FatalError(`The custom code of this deployment does not load. ${(e as Error).message}`, 'code_invalid')
    }
  }
}
