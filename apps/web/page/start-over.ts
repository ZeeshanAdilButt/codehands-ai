import { FILES } from '../worker/keep-files.ts'

/** Asked for on one visit and done on the next, before anything is open: a database in use cannot be deleted. */
const FLAG = 'codehands-start-over'

export function askStartOver(): void {
  sessionStorage.setItem(FLAG, '1')
  location.reload()
}

const drop = (name: string) => new Promise<void>((ok, no) => {
  const r = indexedDB.deleteDatabase(name)
  r.onsuccess = () => ok()
  r.onerror = () => no(r.error)
  r.onblocked = () => no(new Error('The old data is still open in another tab. Close it and load this page again.'))
})

/** Clears what this version stored, if that was asked for. The caller holds the lock, so no other tab uses it. */
export async function startOverIfAsked(databases: string[]): Promise<boolean> {
  if (!sessionStorage.getItem(FLAG)) return false
  for (const name of [...databases, FILES]) await drop(name)
  for (const k of Object.keys(localStorage)) if (k.startsWith('jiffy-') || k.startsWith('codehands-')) localStorage.removeItem(k)
  sessionStorage.clear()
  return true
}
