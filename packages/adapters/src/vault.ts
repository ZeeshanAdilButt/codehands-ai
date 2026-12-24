import { createCipheriv, createDecipheriv, randomBytes, scryptSync } from 'node:crypto'
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { dirname } from 'node:path'
import type { Vault, WritableVault } from '@ap/ports'

/** Secrets from environment variables. The seam for a real vault: implement `Vault.get`. */
export class EnvVault implements Vault {
  constructor(private env: Record<string, string | undefined> = process.env) {}
  async get(ref: string): Promise<string | undefined> {
    return this.env[ref]
  }
}

export class MemoryVault implements Vault {
  constructor(private m: Record<string, string> = {}) {}
  async get(ref: string) {
    return this.m[ref]
  }
}

/** How long a write waits for another process to finish its own, and how old a lock must be to be one left behind. */
const LOCK_WAIT_MS = 5_000
const STALE_LOCK_MS = 30_000

/** Windows refuses to open or replace a file for a moment while another process holds it. */
const busy = (e: unknown) => ['EPERM', 'EACCES', 'EBUSY'].includes((e as { code?: string }).code ?? '')

function retried<T>(f: () => T): T {
  for (let i = 0; ; i++) {
    try {
      return f()
    } catch (e) {
      if (!busy(e) || i >= 50) throw e
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10)
    }
  }
}

/**
 * An encrypted file of named secrets, for one machine. AES-256-GCM over the whole map; the file holds no plain text.
 * The key is 32 random bytes in a second file (mode 600) next to it, or comes from a passphrase in `JIFFY_VAULT_KEY`.
 * That keeps the secrets out of git, out of backups of the data folder alone, and out of any answer the server gives.
 * It is not a hardware vault: someone who can read both files on this machine can open it. For a shared server use a real
 * secret manager (implement `Vault.get`) and keep this for a laptop.
 */
export class FileVault implements WritableVault {
  /** Why the file could not be opened, when it could not. The console shows it; `get` answers "not set" meanwhile. */
  error?: string
  constructor(private o: { file: string; keyFile?: string; passphrase?: string }) {}

  /** Deriving a key from a passphrase is slow on purpose, so it is done once. */
  private derived?: Buffer

  /** One writer at a time, across processes: a read, change and write by two at once would lose one of the changes. */
  private async locked<T>(f: () => T): Promise<T> {
    const lock = this.o.file + '.lock'
    mkdirSync(dirname(lock), { recursive: true })
    const until = Date.now() + LOCK_WAIT_MS
    for (;;) {
      try {
        closeSync(openSync(lock, 'wx'))
        break
      } catch (e) {
        if ((e as { code?: string }).code !== 'EEXIST' && !busy(e)) throw e
        const age = statSync(lock, { throwIfNoEntry: false })
        if (age && Date.now() - age.mtimeMs > STALE_LOCK_MS) rmSync(lock, { force: true })
        else if (Date.now() > until) throw new Error('The vault file is being written by another process. Try again.')
        else await new Promise((r) => setTimeout(r, 10 + Math.random() * 20))
      }
    }
    try {
      return f()
    } finally {
      retried(() => rmSync(lock, { force: true }))
    }
  }

  private key(create: boolean): Buffer | undefined {
    if (this.o.passphrase) return (this.derived ??= scryptSync(this.o.passphrase, 'jiffy-ai-vault', 32))
    const kf = this.o.keyFile ?? this.o.file + '.key'
    if (existsSync(kf)) return Buffer.from(readFileSync(kf, 'utf8').trim(), 'base64')
    if (!create) return undefined
    const k = randomBytes(32)
    mkdirSync(dirname(kf), { recursive: true })
    writeFileSync(kf, k.toString('base64') + String.fromCharCode(10), { mode: 0o600 })
    return k
  }

  private read(create: boolean): Record<string, string> {
    if (!existsSync(this.o.file)) return {}
    const key = this.key(create)
    if (!key) throw new Error('The vault file exists but its key file is missing, so it cannot be opened.')
    try {
      const j = JSON.parse(retried(() => readFileSync(this.o.file, 'utf8')))
      const d = createDecipheriv('aes-256-gcm', key, Buffer.from(j.iv, 'base64'))
      d.setAuthTag(Buffer.from(j.tag, 'base64'))
      const plain = Buffer.concat([d.update(Buffer.from(j.data, 'base64')), d.final()]).toString('utf8')
      this.error = undefined
      return JSON.parse(plain)
    } catch {
      throw new Error('The vault file could not be opened: the key does not match or the file is damaged.')
    }
  }

  private write(map: Record<string, string>) {
    const key = this.key(true)!
    const iv = randomBytes(12)
    const c = createCipheriv('aes-256-gcm', key, iv)
    const data = Buffer.concat([c.update(JSON.stringify(map), 'utf8'), c.final()])
    mkdirSync(dirname(this.o.file), { recursive: true })
    const tmp = `${this.o.file}.${process.pid}-${randomBytes(4).toString('hex')}.tmp`
    writeFileSync(tmp, JSON.stringify({ v: 1, iv: iv.toString('base64'), tag: c.getAuthTag().toString('base64'), data: data.toString('base64') }) + String.fromCharCode(10), { mode: 0o600 })
    retried(() => renameSync(tmp, this.o.file))
  }

  async get(ref: string): Promise<string | undefined> {
    try {
      return this.read(false)[ref]
    } catch (e) {
      this.error = (e as Error).message
      return undefined
    }
  }
  /** Writing never replaces a vault that cannot be opened: that would destroy the secrets in it. */
  async set(ref: string, value: string): Promise<void> {
    await this.locked(() => {
      const m = this.read(true)
      m[ref] = value
      this.write(m)
    })
  }
  async delete(ref: string): Promise<boolean> {
    return this.locked(() => {
      const m = this.read(true)
      if (!(ref in m)) return false
      delete m[ref]
      this.write(m)
      return true
    })
  }
  async names(): Promise<string[]> {
    try {
      return Object.keys(this.read(false)).sort()
    } catch (e) {
      this.error = (e as Error).message
      return []
    }
  }
}

/** Looks in several vaults in order and answers with the first value found. Writing goes to the first writable one. */
export class LayeredVault implements WritableVault {
  constructor(private layers: Vault[]) {}
  /** Why one of the files could not be opened, when one could not. */
  get error(): string | undefined {
    return this.layers.map((l) => (l as { error?: string }).error).find(Boolean)
  }
  private writable(): WritableVault | undefined {
    return this.layers.find((l): l is WritableVault => typeof (l as WritableVault).set === 'function')
  }
  async get(ref: string): Promise<string | undefined> {
    for (const l of this.layers) {
      const v = await l.get(ref)
      if (v !== undefined && v !== '') return v
    }
    return undefined
  }
  async set(ref: string, value: string): Promise<void> {
    const w = this.writable()
    if (!w) throw new Error('LayeredVault has no writable layer')
    await w.set(ref, value)
  }
  async delete(ref: string): Promise<boolean> {
    const w = this.writable()
    if (!w) return false
    return w.delete(ref)
  }
  async names(): Promise<string[]> {
    const all = new Set<string>()
    for (const l of this.layers) {
      if (typeof (l as WritableVault).names === 'function') {
        for (const n of await (l as WritableVault).names()) all.add(n)
      }
    }
    return [...all].sort()
  }
}
