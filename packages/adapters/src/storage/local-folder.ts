import { mkdir, readFile, writeFile, readdir, access, rm } from 'node:fs/promises'
import { dirname, join, resolve, sep } from 'node:path'
import type { Documents } from '@ap/ports'

/** Object storage on a local folder. Same port as S3 or R2; keys look like `tenant/run/file.txt`. */
export class LocalFolderDocuments implements Documents {
  private root: string
  constructor(root: string) {
    this.root = resolve(root)
  }

  private path(key: string): string {
    const p = resolve(join(this.root, key))
    if (p !== this.root && !p.startsWith(this.root + sep)) throw new Error(`bad storage key: ${key}`)
    return p
  }

  async put(key: string, data: Uint8Array | string, meta?: { contentType?: string }): Promise<void> {
    const p = this.path(key)
    await mkdir(dirname(p), { recursive: true })
    await writeFile(p, data)
    if (meta?.contentType) await writeFile(p + '.type', meta.contentType)
  }

  async get(key: string) {
    try {
      const data = new Uint8Array(await readFile(this.path(key)))
      let contentType: string | undefined
      try {
        contentType = await readFile(this.path(key) + '.type', 'utf8')
      } catch {
        contentType = undefined
      }
      return { data, contentType }
    } catch (e: any) {
      if (e.code === 'ENOENT') return undefined
      throw e
    }
  }

  async delete(key: string): Promise<void> {
    await rm(this.path(key), { force: true })
    await rm(this.path(key) + '.type', { force: true })
  }

  async exists(key: string): Promise<boolean> {
    try {
      await access(this.path(key))
      return true
    } catch {
      return false
    }
  }

  async list(prefix: string): Promise<string[]> {
    const out: string[] = []
    const walk = async (dir: string) => {
      let entries
      try {
        entries = await readdir(dir, { withFileTypes: true })
      } catch {
        return
      }
      for (const e of entries) {
        const full = join(dir, e.name)
        if (e.isDirectory()) await walk(full)
        else if (!e.name.endsWith('.type')) out.push(full.slice(this.root.length + 1).split(sep).join('/'))
      }
    }
    await walk(this.root)
    return out.filter((k) => k.startsWith(prefix)).sort()
  }
}

/** Same port, in memory. For tests. */
export class MemoryDocuments implements Documents {
  private m = new Map<string, { data: Uint8Array; contentType?: string }>()
  async put(key: string, data: Uint8Array | string, meta?: { contentType?: string }) {
    this.m.set(key, { data: typeof data === 'string' ? new TextEncoder().encode(data) : data, contentType: meta?.contentType })
  }
  async get(key: string) {
    return this.m.get(key)
  }
  async exists(key: string) {
    return this.m.has(key)
  }
  async delete(key: string) {
    this.m.delete(key)
  }
  async list(prefix: string) {
    return [...this.m.keys()].filter((k) => k.startsWith(prefix)).sort()
  }
}
