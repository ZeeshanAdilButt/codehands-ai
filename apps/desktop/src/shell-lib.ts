import { spawn, type ChildProcess } from 'node:child_process'
import { EventEmitter } from 'node:events'
import { createWriteStream, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync, type WriteStream } from 'node:fs'
import { createServer } from 'node:net'
import { dirname } from 'node:path'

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
  readyTimeoutMs?: number
}

export const READY_MARK = 'JIFFY_READY '

/**
 * The console server as a child process: one process that holds the API, the workers, the schedules loop, the alert
 * check and the database. It says when it is ready and is stopped by a message, so it can close the database cleanly.
 */
export class ServerProcess extends EventEmitter {
  state: ServerState = 'stopped'
  port = 0
  lastError = ''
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
    if (this.o.logFile) {
      mkdirSync(dirname(this.o.logFile), { recursive: true })
      this.log = createWriteStream(this.o.logFile, { flags: 'a' })
      this.log.write(`\n--- start ${new Date().toISOString()} ---\n`)
    }
    const child = spawn(this.o.execPath, [...(this.o.execArgs ?? []), this.o.script], {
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
    const port = await new Promise<number>((resolve, reject) => {
      const t = setTimeout(() => reject(new Error('The server did not start in time.')), this.o.readyTimeoutMs ?? 90_000)
      let buf = ''
      child.stdout!.on('data', (d: Buffer) => {
        buf += d.toString()
        const i = buf.indexOf(READY_MARK)
        const nl = i >= 0 ? buf.indexOf('\n', i) : -1
        if (i >= 0 && nl > i) {
          clearTimeout(t)
          try {
            resolve((JSON.parse(buf.slice(i + READY_MARK.length, nl)) as { port: number }).port)
          } catch (e) {
            reject(e)
          }
        }
      })
      child.once('exit', (code) => {
        clearTimeout(t)
        reject(new Error(`The server stopped while starting (exit code ${code}). ${tail.trim().split('\n').slice(-6).join(' | ')}`))
      })
      child.once('error', (e) => {
        clearTimeout(t)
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
