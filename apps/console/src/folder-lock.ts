import { createHash } from 'node:crypto'
import { mkdirSync, realpathSync, rmSync } from 'node:fs'
import { connect, createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

/**
 * One server per data folder. The lock is a named pipe (a socket file elsewhere) made from the folder's path: the system
 * lets go of it when the process ends however it ends, so nothing left behind can block the next start.
 * Returns how to let go, or undefined when another process holds it.
 */
export async function lockFolder(folder: string): Promise<(() => void) | undefined> {
  mkdirSync(folder, { recursive: true })
  const real = realpathSync.native(folder)
  const windows = process.platform === 'win32'
  const id = createHash('sha256').update(windows ? real.toLowerCase() : real).digest('hex').slice(0, 24)
  const path = windows ? `\\\\.\\pipe\\codehands-${id}` : join(tmpdir(), `codehands-${id}.sock`)
  const listen = () =>
    new Promise<(() => void) | undefined>((done) => {
      const s = createServer((c) => c.destroy())
      s.once('error', () => done(undefined))
      s.listen(path, () => {
        s.unref()
        done(() => void s.close())
      })
    })
  const first = await listen()
  if (first || windows) return first
  // a socket file stays after a crash: it is stale when nothing answers on it
  const answered = await new Promise<boolean>((done) => {
    const c = connect(path, () => (c.destroy(), done(true)))
    c.once('error', () => done(false))
  })
  if (answered) return undefined
  rmSync(path, { force: true })
  return listen()
}
