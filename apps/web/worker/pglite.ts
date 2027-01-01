import { IdbFs, PGlite as Real, type PGliteOptions } from '@electric-sql/pglite'
import emptyUrl from '../node_modules/.cache/empty-database.data?url'
import dataUrl from '../../../node_modules/@electric-sql/pglite/dist/pglite.data?url'
import initdbUrl from '../../../node_modules/@electric-sql/pglite/dist/initdb.wasm?url'
import wasmUrl from '../../../node_modules/@electric-sql/pglite/dist/pglite.wasm?url'

/** The name of the workspace database in the browser's storage. PGlite puts `/pglite/` in front of it. */
export const DATABASE = 'codehands-data'

/** Fetched and compiled once. The samples open small databases of their own, and each would do it again. */
let parts: Promise<Pick<PGliteOptions, 'pgliteWasmModule' | 'initdbWasmModule' | 'fsBundle'>> | undefined
const compile = (url: string) => WebAssembly.compileStreaming(fetch(url))
export const databaseParts = () =>
  (parts ??= Promise.all([compile(wasmUrl), compile(initdbUrl), fetch(dataUrl).then((r) => r.blob())]).then(([pgliteWasmModule, initdbWasmModule, fsBundle]) => ({ pgliteWasmModule, initdbWasmModule, fsBundle })))

/** Changes are stored together this long after the first of them. */
const STORE_AFTER_MS = 250

/**
 * The database's files, stored in IndexedDB. PGlite offers to store them after every query, which is slow, or beside the
 * queries, which can keep a file from before a change next to one from after it. Here they are stored a moment after a
 * change and with no query running, so what is kept is the database as it was at one instant, and Postgres can always open that.
 */
class StoredFiles extends IdbFs {
  onError: (e: unknown) => void = () => undefined
  private db: Real | undefined
  private changed = false
  private timer: ReturnType<typeof setTimeout> | undefined
  private last: Promise<void> = Promise.resolve()

  override async syncToFs(): Promise<void> {
    this.changed = true
    if (this.db) this.timer ??= setTimeout(() => void this.store().catch(this.onError), STORE_AFTER_MS)
  }

  opened(db: Real): void {
    this.db = db
  }

  /** Answers once everything written so far is stored. */
  store(): Promise<void> {
    const next = this.last.catch(() => undefined).then(async () => {
      if (!this.changed || !this.db) return
      clearTimeout(this.timer)
      this.timer = undefined
      this.changed = false
      try {
        await this.db.runExclusive(() => super.syncToFs())
      } catch (e) {
        this.changed = true
        throw e
      }
    })
    this.last = next
    return next
  }
}

let stored: StoredFiles | undefined
/** Waits until the workspace database is in the browser's storage. Throws when it does not fit. */
export const storeDatabase = () => stored?.store() ?? Promise.resolve()
export const onStoreError = (f: (e: unknown) => void) => void (stored && (stored.onError = f))

/** An empty database, made once in the build (vite.config.ts): making one from nothing takes seconds in a browser. */
let empty: Promise<Blob> | undefined
const emptyDatabase = () => (empty ??= fetch(emptyUrl).then(async (r) => new Blob([await r.arrayBuffer()], { type: 'application/x-gzip' })))

/** What `createPgliteDatabase` opens. A folder means the workspace database; none means one in memory. */
export const PGlite = {
  async create(dataDir?: string): Promise<Real> {
    const shared = await databaseParts()
    if (!dataDir) return Real.create({ ...shared, loadDataDir: await emptyDatabase() })
    const isNew = !(await indexedDB.databases()).some((d) => d.name === `/pglite/${DATABASE}`)
    stored = new StoredFiles(DATABASE)
    const db = await Real.create({ ...shared, fs: stored, ...(isNew ? { loadDataDir: await emptyDatabase() } : {}) })
    stored.opened(db)
    return db
  },
}
