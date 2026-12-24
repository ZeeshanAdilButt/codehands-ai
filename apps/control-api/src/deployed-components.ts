import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import * as zodNs from 'zod'
import * as coreNs from '@ap/core'
import * as portsNs from '@ap/ports'
import * as componentsNs from '@ap/components'
import { bundleCodeHash, ComponentRegistry, type BundleCode, type WorkflowIR, type WorkspaceComponents } from '@ap/core'
import { loadCode, registerHostModules } from '@ap/builder'
import { FatalError } from '@ap/runtime'

interface Deployment {
  ir: WorkflowIR
  codeRef?: string | null
  code?: BundleCode | null
  codeHash?: string | null
}

/** The components a deployment runs with: the code stored in it, over the library. Never what a client folder holds now. */
export class DeployedComponents {
  private loaded = new Map<string, Promise<ComponentRegistry>>()
  private temp: string | undefined
  constructor(private library: ComponentRegistry, private workspaces: WorkspaceComponents, private cacheDir?: string) {
    // custom code uses this process's own zod and platform (one copy of each)
    registerHostModules({ zod: zodNs, '@ap/core': coreNs, '@ap/ports': portsNs, '@ap/components': componentsNs })
  }

  /** Why a deployment made before code was stored cannot run, or undefined. */
  missingCode(b: Deployment): string | undefined {
    if (b.code || !/(^|\/)clients\//.test(b.codeRef ?? '')) return undefined
    const uses = [...new Set(Object.values(b.ir.nodes).map((n) => n.use))].filter((u) => !this.library.has(u))
    return uses.length ? `This deployment does not hold the code of ${uses.join(', ')}. Deploy this workflow again.` : undefined
  }

  /** To run or check it. Code is compiled once per workspace and content, so a prompt change does not compile it again. */
  async for(tenantId: string, b: Deployment): Promise<ComponentRegistry> {
    const missing = this.missingCode(b)
    if (missing) throw new FatalError(missing, 'code_missing')
    if (!b.code) return this.library
    if (bundleCodeHash(b.code) !== b.codeHash) throw new FatalError('The code stored in this deployment does not match its hash, so it was not run. Deploy this workflow again.', 'code_changed')
    const key = `${tenantId}|${b.codeHash}`
    let r = this.loaded.get(key)
    if (!r) {
      r = this.load(tenantId, b.code)
      this.loaded.set(key, r)
      r.catch(() => this.loaded.delete(key))
    }
    return r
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
    return this.workspaces.for(tenantId, b.codeRef)
  }

  close() {
    if (this.temp) rmSync(this.temp, { recursive: true, force: true })
    this.temp = undefined
  }

  private async load(tenantId: string, code: BundleCode) {
    const own = new ComponentRegistry(this.library)
    try {
      for (const def of await loadCode(code, { cacheDir: this.cacheDir ?? (this.temp ??= mkdtempSync(join(tmpdir(), 'ap-code-'))), scope: tenantId })) own.replace(def)
    } catch (e) {
      throw new FatalError(`The custom code of this deployment does not load. ${(e as Error).message}`, 'code_invalid')
    }
    return own
  }
}
