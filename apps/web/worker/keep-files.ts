import { DATA, keepWith, load } from '../node/fs.ts'

/** The small files of the server (client folders, settings, sealed keys), kept in IndexedDB. */
export const FILES = 'codehands-files'
const STORE = 'files'

const asked = <T>(r: IDBRequest<T>) => new Promise<T>((ok, no) => {
  r.onsuccess = () => ok(r.result)
  r.onerror = () => no(r.error)
})

const open = () => new Promise<IDBDatabase>((ok, no) => {
  const r = indexedDB.open(FILES, 1)
  r.onupgradeneeded = () => void r.result.createObjectStore(STORE)
  r.onsuccess = () => ok(r.result)
  r.onerror = () => no(r.error)
})

type Kept = Uint8Array | 'folder'

/** Loads what was kept and keeps every change from now on. `flush` answers once everything written so far is stored. */
export async function keepFiles(onError: (e: unknown) => void): Promise<{ flush: () => Promise<void> }> {
  const db = await open()
  const read = db.transaction(STORE).objectStore(STORE)
  const [paths, files] = await Promise.all([asked(read.getAllKeys()), asked(read.getAll())])
  // a folder is written before what is in it, but the keys come back in order of name anyway
  load(paths.map((p, i) => [String(p), files[i] as Kept]))
  load([[DATA, 'folder'], ['/tmp', 'folder']])

  const waiting = new Map<string, Kept | undefined>()
  let writing: Promise<void> | undefined
  const write = async () => {
    while (waiting.size) {
      const batch = [...waiting]
      waiting.clear()
      // one transaction: a file that is renamed is never in both places or in neither
      const tx = db.transaction(STORE, 'readwrite')
      const store = tx.objectStore(STORE)
      for (const [path, data] of batch) data === undefined ? store.delete(path) : store.put(data === 'folder' ? data : new Uint8Array(data), path)
      await new Promise<void>((ok, no) => {
        tx.oncomplete = () => ok()
        tx.onabort = tx.onerror = () => no(tx.error)
      })
    }
  }
  const start = () => (writing ??= Promise.resolve().then(write).catch(onError).finally(() => {
    writing = undefined
    if (waiting.size) void start()
  }))
  keepWith({
    changed(path, data) {
      waiting.set(path, data)
      void start()
    },
  })
  return { flush: async () => { while (writing) await writing } }
}
