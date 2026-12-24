import { spawn, type ChildProcess } from 'node:child_process'
import { EventEmitter } from 'node:events'
import { createHash } from 'node:crypto'
import { cpSync, createWriteStream, existsSync, mkdirSync, readFileSync, realpathSync, renameSync, rmSync, statSync, writeFileSync, type WriteStream } from 'node:fs'
import { connect, createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { dirname, isAbsolute, join, relative, resolve } from 'node:path'

/**
 * The parts of the desktop shell that do not need Electron, so they run (and are tested) under plain Node:
 * finding a free port, the shell's own small settings file, running the console server as a child process
 * that can be started, stopped and checked, and trading the per-launch secret for a session.
 */

/** Tries the preferred ports first, then the range, on 127.0.0.1 only. Returns the first free one. */
export async function findFreePort(preferred: number[] = [], range: [number, number] = [8850, 8949]): Promise<number> {
  const free = (port: number) =>
    new Promise<boolean>((resolve) => {
      const s = createServer()
      s.once('error', () => resolve(false))
      s.once('listening', () => s.close(() => resolve(true)))
      s.listen(port, '127.0.0.1')
    })
  for (const p of preferred) if (p > 1023 && (await free(p))) return p
  for (let p = range[0]; p <= range[1]; p++) if (await free(p)) return p
  // nothing in the range: let the system choose
  return new Promise<number>((resolve, reject) => {
    const s = createServer()
    s.once('error', reject)
    s.listen(0, '127.0.0.1', () => {
      const port = (s.address() as { port: number }).port
      s.close(() => resolve(port))
    })
  })
}

export interface ShellSettings {
  /** Asked for and confirmed by the owner. Off until then. The app never changes the machine's startup list by itself. */
  startOnLogin: boolean
  /** The port used last time, tried first so the window keeps its address (and the page its saved choices). */
  lastPort?: number
}

export class SettingsFile {
  constructor(private file: string) {}
  get(): ShellSettings {
    try {
      const s = JSON.parse(readFileSync(this.file, 'utf8')) as Partial<ShellSettings>
      return { startOnLogin: s.startOnLogin === true, lastPort: typeof s.lastPort === 'number' ? s.lastPort : undefined }
    } catch {
      return { startOnLogin: false }
    }
  }
  set(patch: Partial<ShellSettings>): ShellSettings {
    const next = { ...this.get(), ...patch }
    mkdirSync(dirname(this.file), { recursive: true })
    writeFileSync(this.file + '.tmp', JSON.stringify(next, null, 2) + '\n')
    renameSync(this.file + '.tmp', this.file)
    return next
  }
}

export type ServerState = 'stopped' | 'starting' | 'running' | 'stopping'

export interface ServerOptions {
  /** The program that runs the server script: the app itself with ELECTRON_RUN_AS_NODE, or node in tests. */
  execPath: string
  /** Arguments before the script (`--import tsx` in tests). */
  execArgs?: string[]
  script: string
  cwd?: string
  env: NodeJS.ProcessEnv
  /** Where the server's own output goes. */
  logFile?: string
  /** How long a start may say nothing. Each step the server names starts this again. */
  readyTimeoutMs?: number
  /** How long a start may take in all. */
  readyCapMs?: number
}

export const READY_MARK = 'JIFFY_READY '
/** A line naming the step of the start under way. */
export const STEP_MARK = 'JIFFY_STEP '
/** The answer to "busy?": how many pieces of work are running. */
export const BUSY_MARK = 'JIFFY_BUSY '

const LOG_LIMIT = 10_000_000

/** A log over the limit becomes `.1`, replacing the one before. Never stops the app. */
export function rotate(file: string, limit = LOG_LIMIT): void {
  try {
    if (statSync(file).size > limit) renameSync(file, file + '.1')
  } catch {
    /* no log yet, or it cannot be moved: go on with what is there */
  }
}

/**
 * The console server as a child process: one process that holds the API, the workers, the schedules loop, the alert
 * check and the database. It says when it is ready and is stopped by a message, so it can close the database cleanly.
 */
export class ServerProcess extends EventEmitter {
  state: ServerState = 'stopped'
  port = 0
  lastError = ''
  /** The code the last server ended with. */
  exitCode: number | null = null
  private lines?: EventEmitter
  private child?: ChildProcess
  private log?: WriteStream
  private exited?: Promise<number | null>

  constructor(private o: ServerOptions) {
    super()
  }

  private set(s: ServerState) {
    this.state = s
    this.emit('state', s)
  }

  async start(): Promise<number> {
    if (this.state === 'running') return this.port
    if (this.state !== 'stopped') throw new Error(`The server is ${this.state}.`)
    this.set('starting')
    this.lastError = ''
    this.exitCode = null
    if (this.o.logFile) this.openLog(this.o.logFile)
    const child = spawn(this.o.execPath, [...(this.o.execArgs ?? []), '--disable-sigusr1', this.o.script], {
      cwd: this.o.cwd,
      env: { ...this.o.env, ELECTRON_RUN_AS_NODE: '1' },
      stdio: ['pipe', 'pipe', 'pipe'], // stdin is how the server is told to stop (and how it notices the shell is gone)
      windowsHide: true,
    })
    this.child = child
    this.exited = new Promise((resolve) => child.once('exit', (code) => resolve(code)))
    let tail = ''
    const take = (d: Buffer) => {
      const text = d.toString()
      this.log?.write(text)
      tail = (tail + text).slice(-4000)
    }
    child.stdout!.on('data', take)
    child.stderr!.on('data', take)
    // the marks come on stdout, one a line
    const lines = (this.lines = new EventEmitter())
    let buf = ''
    child.stdout!.on('data', (d: Buffer) => {
      const parts = (buf + d.toString()).split('\n')
      buf = parts.pop() ?? ''
      for (const line of parts) lines.emit('line', line.trimEnd())
    })
    child.once('exit', (code) => (this.exitCode = code))
    const port = await new Promise<number>((resolve, reject) => {
      const late = () => reject(new Error('The server did not start in time.'))
      let idle = setTimeout(late, this.o.readyTimeoutMs ?? 180_000)
      const cap = setTimeout(late, this.o.readyCapMs ?? 600_000)
      const done = () => {
        clearTimeout(idle)
        clearTimeout(cap)
      }
      lines.on('line', (line: string) => {
        if (line.startsWith(STEP_MARK)) {
          clearTimeout(idle)
          idle = setTimeout(late, this.o.readyTimeoutMs ?? 180_000)
          this.emit('step', line.slice(STEP_MARK.length))
        } else if (line.startsWith(READY_MARK)) {
          done()
          try {
            resolve((JSON.parse(line.slice(READY_MARK.length)) as { port: number }).port)
          } catch (e) {
            reject(e)
          }
        }
      })
      // 'close', not 'exit': by then everything the server said has arrived
      child.once('close', (code) => {
        done()
        // 4, 5 and 6 are reasons the server explains itself in one line: show that line alone
        const said = tail.trim().split('\n').slice(code === 4 || code === 5 || code === 6 ? -1 : -6)
        reject(new Error(`The server stopped while starting (exit code ${code}). ${said.join(' | ')}`))
      })
      child.once('error', (e) => {
        done()
        reject(e)
      })
    }).catch(async (e) => {
      this.lastError = (e as Error).message
      child.kill()
      await this.exited
      this.cleanup()
      this.set('stopped')
      throw e
    })
    this.port = port
    this.set('running')
    child.once('exit', (code) => {
      const was = this.state
      this.cleanup()
      this.set('stopped')
      if (was === 'running') {
        this.lastError = `The server stopped unexpectedly (exit code ${code}).`
        this.emit('crashed', this.lastError)
      }
    })
    return port
  }

  /** Asks the server (by a line on its stdin) to close everything (workers, schedules, database) and waits. Kills it only when it does not answer. */
  async stop(graceMs = 20_000): Promise<number | null> {
    const child = this.child
    if (!child || this.state === 'stopped') return 0
    this.set('stopping')
    try {
      child.stdin!.write('stop' + String.fromCharCode(10))
      child.stdin!.end()
    } catch {
      child.kill()
    }
    const timer = setTimeout(() => child.kill(), graceMs)
    const code = await this.exited!
    clearTimeout(timer)
    return code
  }

  private openLog(file: string) {
    const lost = (e: Error) => {
      this.log = undefined
      this.emit('warning', `The log ${file} could not be written (${e.message}), so this run keeps no log.`)
    }
    try {
      mkdirSync(dirname(file), { recursive: true })
      rotate(file)
      this.log = createWriteStream(file, { flags: 'a' })
      // without a listener a full disk or a read-only file would end the shell
      this.log.on('error', lost)
      this.log.write(`\n--- start ${new Date().toISOString()} ---\n`)
    } catch (e) {
      lost(e as Error)
    }
  }

  /** How much work the server is doing right now. 0 when it does not say. */
  async busy(waitMs = 3000): Promise<number> {
    const { child, lines } = this
    if (this.state !== 'running' || !child || !lines) return 0
    return new Promise<number>((resolve) => {
      const answer = (line: string) => {
        if (!line.startsWith(BUSY_MARK)) return
        clearTimeout(t)
        lines.off('line', answer)
        resolve(Number(line.slice(BUSY_MARK.length)) || 0)
      }
      const t = setTimeout(() => (lines.off('line', answer), resolve(0)), waitMs)
      lines.on('line', answer)
      child.stdin!.write('busy?\n')
    })
  }

  private cleanup() {
    this.log?.end()
    this.log = undefined
    this.child = undefined
  }
}

/** The shell, not the page, shows the launch secret and gets the owner's session. The secret never reaches a web page. */
export async function mintSession(port: number, secret: string): Promise<{ token: string; expiresAt: string }> {
  const res = await fetch(`http://127.0.0.1:${port}/desktop/session`, { method: 'POST', headers: { 'x-jiffy-desktop-secret': secret } })
  if (!res.ok) throw new Error(`The server refused the sign-in (${res.status}).`)
  return (await res.json()) as { token: string; expiresAt: string }
}

export async function healthy(port: number): Promise<boolean> {
  try {
    const res = await fetch(`http://127.0.0.1:${port}/healthz`, { signal: AbortSignal.timeout(3000) })
    return res.ok
  } catch {
    return false
  }
}

export const fileExists = existsSync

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

/** The name of the startup entry, and the app's user model id: Windows finds the entry again by the id. */
export const LOGIN_ITEM = 'Code Hands AI'
/** What older versions called the entry. */
const OLD_LOGIN_ITEM = 'electron.app.Code Hands AI'
const LOGIN_ARGS = ['--hidden']

/** The part of Electron's `app` used for Start with Windows. */
export interface LoginApp {
  getLoginItemSettings(o?: { args?: string[] }): { openAtLogin: boolean; launchItems?: { name: string }[] }
  setLoginItemSettings(s: { openAtLogin: boolean; name?: string; args?: string[] }): void
}

/** Windows only says yes when it is asked with the same arguments the entry was made with. */
export function loginItemOn(app: LoginApp): boolean {
  const s = app.getLoginItemSettings({ args: LOGIN_ARGS })
  return s.openAtLogin || !!s.launchItems?.some((i) => i.name === OLD_LOGIN_ITEM)
}

export function setLoginItem(app: LoginApp, on: boolean): void {
  app.setLoginItemSettings({ openAtLogin: false, name: OLD_LOGIN_ITEM })
  app.setLoginItemSettings({ openAtLogin: on, name: LOGIN_ITEM, args: LOGIN_ARGS })
}

/** Leaves a database that cannot be reached: the saved choice is renamed, not deleted, and DATABASE_URL is dropped for this run. */
export function useBuiltInDatabase(dataDir: string, env: NodeJS.ProcessEnv): void {
  delete env.DATABASE_URL
  const saved = join(dataDir, 'database.enc.json')
  if (existsSync(saved)) renameSync(saved, saved + '.set-aside')
}

/**
 * Copies the whole data folder (database, files, vaults and their keys, settings) into a new dated folder under `parent`.
 * The server must be stopped. The copy gets its name only when it is complete.
 */
export function backupData(dataDir: string, parent: string, now = new Date()): string {
  const inside = relative(resolve(dataDir), resolve(parent))
  if (!inside || (!inside.startsWith('..') && !isAbsolute(inside))) throw new Error('Choose a folder outside the data folder.')
  const stamp = now.toISOString().slice(0, 19).replace('T', ' ').replace(/:/g, '-')
  const to = join(parent, `Code Hands AI backup ${stamp}`)
  if (existsSync(to)) throw new Error(`${to} already exists.`)
  try {
    // the filter also keeps Node 22 on Windows from writing a non-English path under a garbled name
    cpSync(dataDir, to + '.partial', { recursive: true, filter: (from) => !from.endsWith('server.pid') })
    renameSync(to + '.partial', to)
  } catch (e) {
    rmSync(to + '.partial', { recursive: true, force: true })
    throw e
  }
  return to
}
